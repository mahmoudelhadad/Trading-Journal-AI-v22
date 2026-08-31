import { useEffect, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import {
  CandlestickSeries, createChart, createSeriesMarkers, LineStyle,
  type ChartOptions, type DeepPartial,
  type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type LineWidth,
  type MouseEventParams, type PriceFormatCustom, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts';
import { formatReplayChartTime } from '@calculations/displayTime.js';
import { roundPriceToTick } from '@calculations/replayWorkspace.js';
import type {
  MarkerClass, OverlayLine, PendingOrderLine, ProtectiveOrderLine, ReplayOverlay,
} from '@calculations/replayOverlay.js';
import {
  resolveReplayCandleAppearance, type ReplayCandleAppearance,
} from '@calculations/replayAppearance.js';
import {
  resolveReplayScaleDisplay, type ReplayScaleDisplay,
} from '@calculations/replayScaleDisplay.js';
import {
  resolveReplayVisibleExtremes, type ReplayLogicalRange,
} from '@calculations/replayVisibleExtremes.js';
import { resolveReplayCanvas, type ReplayCanvas } from '@calculations/replayCanvas.js';
import type { HistoricalBar } from '@apptypes/marketData.js';

/**
 * B2d Phase 3 — the Replay chart renders bars plus a DERIVED overlay.
 *
 * This component is a renderer, not a decision maker. It receives an already
 * derived `ReplayOverlay` and never sees a session, a projection, the runtime or
 * the repository: it cannot classify an execution, cannot compute a basis or a
 * stop, and cannot decide whether the overlay is eligible. Every one of those
 * lives in `@calculations/replayOverlay.js` behind the composition boundary in
 * `pages/Replay.tsx`, so there is exactly one authority for each.
 *
 * `overlay` is therefore reconciled declaratively: an empty overlay is not a
 * special teardown path, it is simply the state in which no primitive is wanted.
 *
 * ── UX-4 — WHAT BECAME CONFIGURABLE, AND WHAT DID NOT ──────────
 * Exactly six CANDLESTICK SERIES OPTIONS arrive as `appearance`. `PALETTE` below
 * is untouched and stays hardcoded, because `PALETTE.long` and `PALETTE.short`
 * each serve three semantic roles at once — the candles, the execution markers,
 * and (for `short`) the STOP line. Routing a user colour through `PALETTE` would
 * mean recolouring a bullish candle silently recolours every entry marker. So the
 * user's colours reach `addSeries` / `applyOptions` and NOTHING ELSE: markers,
 * AVG, STOP, grid, background, chart text and the scissors cursor all keep
 * reading the released constants.
 *
 * ── UX-5B — WHAT ELSE BECAME CONFIGURABLE ──────────────────────
 * Five PRICE-SCALE DISPLAY options arrive as `scaleDisplay`, and one command
 * channel (`autoScaleRef`) lets the Quick Menu ask the scale to re-fit. Both are
 * rendering only: no bar, fill, execution price or calculation is touched, and
 * the library keeps returning ABSOLUTE canonical prices from `coordinateToPrice`
 * in every mode, so the context menu, Copy Price, the clicked-price initial stop
 * and Go To This Bar are unaffected by the axis the user chose to read.
 *
 * ── UX-5C-a — WHAT ELSE BECAME CONFIGURABLE ────────────────────
 * Four CHART-LEVEL options arrive as `canvas`: the plot background, the axis
 * text colour and the two grids' colour and visibility. They reach
 * `chart.applyOptions` under `layout` and `grid` and nowhere else, so they are
 * disjoint from the series options above AND from the price-scale options above
 * that — three effects, three APIs, no shared key.
 *
 * They cannot recolour anything with a MEANING. Execution markers, AVG, STOP and
 * the H/L reference lines all paint from `PALETTE`, which no longer holds a
 * canvas colour at all; the scissors cursor keeps its own fixed stroke. So a
 * user changing the background changes the surface the data is drawn on, and
 * nothing about what the data says.
 */
const PALETTE = {
  /*
   * UX-5C-a — `background` and `grid` ARE NO LONGER HERE.
   *
   * They were the only two entries in this object that described the PLOT
   * SURFACE rather than a trading meaning, and they are now user-configurable.
   * Their released values moved — not copied — to `REPLAY_CANVAS_DEFAULTS`, so
   * this object holds exactly the colours that carry semantics and that UX-5C-a
   * therefore must not be able to change.
   */
  /** Released candle colours, reused as the long / short-and-risk semantics. */
  long: '#22C55E', short: '#EF4444',
  /** Released chart foreground, reused as the neutral exit / basis tone. */
  neutral: '#C8D6E8',
  /**
   * UX-5B — the REFERENCE tone, and the reason it is its own entry.
   *
   * The visible-range high and low describe the chart, not the trade. Borrowing
   * `long` / `short` would paint a market observation in the colours this app
   * reserves for direction and risk, and borrowing `neutral` would make a
   * reference level indistinguishable from AVG. It is the muted axis tone —
   * present, clearly subordinate to every semantic overlay, and deliberately not
   * user-configurable in this phase.
   */
  reference: '#6B82A0',
} as const;

interface MarkerPresentation {
  shape: SeriesMarker<Time>['shape'];
  position: 'aboveBar' | 'belowBar';
  color: string;
  label: (quantity: number) => string;
}

/** Frozen minimal presentation. Side lives in the class, never re-derived here. */
const MARKER_PRESENTATION: Record<MarkerClass, MarkerPresentation> = {
  entry_long:    { shape: 'arrowUp',   position: 'belowBar', color: PALETTE.long,    label: (q) => `B ${q}` },
  entry_short:   { shape: 'arrowDown', position: 'aboveBar', color: PALETTE.short,   label: (q) => `S ${q}` },
  scale_long:    { shape: 'arrowUp',   position: 'belowBar', color: PALETTE.long,    label: (q) => `+${q}` },
  scale_short:   { shape: 'arrowDown', position: 'aboveBar', color: PALETTE.short,   label: (q) => `+${q}` },
  partial_long:  { shape: 'circle',    position: 'aboveBar', color: PALETTE.neutral, label: (q) => `-${q}` },
  partial_short: { shape: 'circle',    position: 'belowBar', color: PALETTE.neutral, label: (q) => `-${q}` },
  final_long:    { shape: 'square',    position: 'aboveBar', color: PALETTE.neutral, label: (q) => `X ${q}` },
  final_short:   { shape: 'square',    position: 'belowBar', color: PALETTE.neutral, label: (q) => `X ${q}` },
};

interface PriceLineStyle {
  title: string;
  color: string;
  lineWidth: LineWidth;
  lineStyle: LineStyle;
  lineVisible: boolean;
  axisLabelVisible: boolean;
}

const BASIS_STYLE: PriceLineStyle = {
  title: 'AVG', color: PALETTE.neutral, lineWidth: 1,
  lineStyle: LineStyle.Solid, lineVisible: true, axisLabelVisible: true,
};

const STOP_STYLE: PriceLineStyle = {
  title: 'RISK ANCHOR', color: PALETTE.short, lineWidth: 1,
  lineStyle: LineStyle.Dashed, lineVisible: true, axisLabelVisible: true,
};

/**
 * B2e-d — the WORKING PENDING-ORDER level.
 *
 * `title` is a placeholder here and is overwritten on every reconcile, because
 * unlike AVG and STOP the title carries the order's TYPE and its ABSOLUTE price
 * rather than a fixed word. Colour is decided per reconcile too, from the
 * order's side, using the released buy/sell language: a resting buy order reads
 * in the same green a long entry does.
 *
 * Dashed and one pixel wide, so it is legible as an ORDER — something that has
 * not happened yet — beside the solid AVG line of a position that has.
 */
const PENDING_STYLE: PriceLineStyle = {
  title: '', color: PALETTE.neutral, lineWidth: 1,
  lineStyle: LineStyle.Dashed, lineVisible: true, axisLabelVisible: true,
};

/**
 * B2e-e — the TRANSIENT drag preview, and why it is a separate primitive.
 *
 * The durable pending line keeps representing the order that is actually
 * working, for the whole drag, unchanged. Moving it imperatively would make the
 * chart state a candidate nothing has committed — and a drag abandoned by
 * Escape, a pointercancel or a remote fill would then have silently rewritten
 * what the user is looking at. So the candidate gets its own dotted line, which
 * is created on the first move and removed on every end path.
 */
const PENDING_PREVIEW_STYLE: PriceLineStyle = {
  title: '', color: PALETTE.neutral, lineWidth: 1,
  lineStyle: LineStyle.Dotted, lineVisible: true, axisLabelVisible: true,
};

/**
 * B2e-e — how close, in CSS px, a pointerdown must be to the pending line to
 * grab it.
 *
 * HIT-TESTING ONLY. It never widens, snaps or biases the committed price: the
 * candidate always comes from `coordinateToPrice` at the pointer's own position
 * and then from the tick lattice. A miss simply is not a drag, and the chart's
 * own gestures are left completely alone.
 */
const PENDING_DRAG_TOLERANCE_PX = 4;

/** One in-flight pending-line drag. Purely transient; nothing here is stored. */
interface PendingDrag {
  kind: 'pending' | 'protective';
  /**
   * FROZEN for the drag's lifetime — the OWNER of the order being dragged, not
   * the order alone.
   *
   * An order id is unique only WITHIN one session, so a drag started on order X
   * in session S1 would otherwise still look like "the same drag" after a switch
   * to a session S2 that happens to hold an order also called X, and the
   * pointerup could commit into S2. This is the session, and through it the
   * series, the drag was born under: any change to it ends the drag through the
   * one cleanup, and a commit is refused if it no longer matches.
   */
  ownerKey: string | null;
  /** FROZEN for the drag's lifetime. A different order ends it, never retargets it. */
  orderId: string;
  /**
   * THE ONE pointer that owns this drag. A second touch, stylus or mouse
   * publishes its own pointermove / pointerup / pointercancel on the same window
   * listeners; none of them may move the candidate, commit, cancel, or release
   * this drag's captured pointer.
   */
  pointerId: number;
  preview: IPriceLine | null;
  /**
   * The chart's ACTUAL scroll/scale options as they stood at drag start — never
   * assumed defaults — restored verbatim on every end path.
   */
  restore: DeepPartial<ChartOptions>;
  captured: boolean;
}

/**
 * UX-5B — the two visible-range reference levels.
 *
 * `lineVisible` and `axisLabelVisible` are placeholders here: unlike AVG and
 * STOP, whose visibility is fixed, these two are the user's settings and are
 * overwritten on every reconcile. They stay in the style object so one shape
 * describes a price line everywhere in this file.
 */
const HIGH_STYLE: PriceLineStyle = {
  title: 'H', color: PALETTE.reference, lineWidth: 1,
  lineStyle: LineStyle.Dotted, lineVisible: true, axisLabelVisible: true,
};

const LOW_STYLE: PriceLineStyle = {
  title: 'L', color: PALETTE.reference, lineWidth: 1,
  lineStyle: LineStyle.Dotted, lineVisible: true, axisLabelVisible: true,
};

/*
 * UX-2B — the armed Select Bar plot cursor.
 *
 * The same scissors the toolbar button wears, re-expressed at cursor size. The
 * toolbar icon is JSX drawn in `currentColor` at 14 px; a CSS cursor cannot
 * inherit a colour and is too small to read at 14 px, so this is a deliberate
 * second expression of one shape rather than a shared abstraction — the two
 * consumers agree on the drawing and on nothing else.
 *
 * Geometry is the accepted `REPLAY_ICONS.selectBar` path scaled 16 -> 24. The
 * blades cross at (12, 11.6), which is the hotspot: the point that "cuts" is the
 * point the user is aiming with.
 *
 * UX-5C-a — THE STROKE IS A FIXED LITERAL, AND STAYS ONE. It was chosen against
 * the released dark plot, which a user may now recolour. Coupling it to
 * `replayCanvasTextColor` was considered and deliberately rejected: a CSS cursor
 * is a static encoded data URI, so tracking a live setting would mean rebuilding
 * and re-encoding an SVG on every colour change, and the chart text colour is
 * not a cursor colour in any case. Poor contrast against an unusual background
 * is an accepted limitation of this minimal checkpoint; no contrast management
 * exists anywhere in this component and none is introduced here.
 */
const SCISSORS_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"'
  + ' fill="none" stroke="#C8D6E8" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">'
  + '<circle cx="6.45" cy="18.15" r="2.85"/><circle cx="17.55" cy="18.15" r="2.85"/>'
  + '<path d="M15.9 16.2 5.1 3.45"/><path d="M8.1 16.2 18.9 3.45"/></svg>';

/** Encoded at module scope, once. `crosshair` is the mandatory CSS fallback. */
const SCISSORS_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(SCISSORS_SVG)}") 12 12, crosshair`;

/**
 * The element currently wearing the scissors, plus the inline cursor it wore
 * BEFORE we touched it. Restoring to `''` would be a guess; restoring to the
 * captured value is the only way to leave a host exactly as it was found.
 */
interface CursorHost {
  element: HTMLElement;
  previousCursor: string;
}

/** Puts the current host back the way it was found. Safe to call repeatedly. */
function restoreCursorHost(ref: MutableRefObject<CursorHost | null>): void {
  const host = ref.current;
  if (host === null) return;
  host.element.style.cursor = host.previousCursor;
  ref.current = null;
}

/**
 * Moves the scissors onto `element`, releasing whatever host held it before.
 *
 * The identity guard matters: without it, a second pointer event over the same
 * element would capture the scissors as that element's "previous" cursor and
 * make the value permanent.
 */
function applyCursorHost(ref: MutableRefObject<CursorHost | null>, element: HTMLElement): void {
  if (ref.current?.element === element) return;
  restoreCursorHost(ref);
  ref.current = { element, previousCursor: element.style.cursor };
  element.style.cursor = SCISSORS_CURSOR;
}

/** Coordinates of one right-click, resolved by the chart's own scales. */
export interface ReplayChartContextRequest {
  clientX: number;
  clientY: number;
  /** `null` outside the plot area or when the price scale cannot answer. */
  price: number | null;
  /** `null` outside the plot area or when the time scale cannot answer. */
  barStartUtcMs: number | null;
}

export interface ReplayChartProps {
  bars: readonly HistoricalBar[];
  overlay: ReplayOverlay;
  /**
   * Optional consumer for a right-click. While absent the chart leaves the
   * browser's own context menu completely alone — Phase 3 installs plumbing, not
   * behaviour, so it must not swallow a right-click that nothing consumes.
   */
  onContextRequest?: (request: ReplayChartContextRequest) => void;
  /**
   * B2d Phase 6A — Select Bar mode. While true a LEFT click on a rendered bar
   * reports that bar's start; right-click continues to open the context menu, so
   * the two gestures never collide.
   */
  selectBarActive?: boolean;
  onSelectBar?: (barStartUtcMs: number) => void;
  /**
   * B2d Phase 6A — Focus Mode sizing. Normal keeps the released fixed 520 px
   * chart; fill lets the chart follow its container's measured height. This is
   * presentation only: it never participates in price or time conversion.
   */
  fillHeight?: boolean;
  /**
   * Replay UX Refresh UX-3 fix — the RIGHT PRICE-SCALE WIDTH, in CSS px.
   *
   * PRESENTATION GEOMETRY OUT, nothing else. This component owns the chart
   * instance, so it is the only place that can ask the library where the plot
   * actually ends; anything outside it would have to guess, measure text or walk
   * private DOM. What crosses this boundary is one number — never the price
   * scale API, never the chart, never an element.
   *
   * A hidden right scale reports 0 truthfully, and 0 is a real answer rather
   * than a missing one. Nothing here consumes the value; it exists so the chart
   * status overlay can sit inside the plot instead of over the axis labels.
   */
  onRightScaleWidthChange?: (widthPx: number) => void;
  /**
   * Replay UX Refresh UX-4 — the six user-configurable candle colours, already
   * resolved and validated by `@calculations/replayAppearance.js`.
   *
   * PRESENTATION IN, nothing else. This component never reads settings, never
   * touches storage and never validates a colour: the page owns application
   * state and hands down one already-decided object, exactly as it does for
   * `bars` and `overlay`.
   *
   * Optional, defaulting to the RELEASED appearance. That default is not a
   * fallback for a missing decision — it is the same object the resolver
   * produces from an empty record, so a caller that supplies nothing gets
   * precisely the released chart.
   */
  appearance?: ReplayCandleAppearance;
  /**
   * Replay UX Refresh UX-5B — the price-scale DISPLAY options, already resolved
   * and validated by `@calculations/replayScaleDisplay.js`.
   *
   * PRESENTATION IN, exactly like `appearance`, and split by the API that
   * applies each half. The series half's keys are disjoint from the candle
   * colours', so the two live effects below can never overwrite one another.
   *
   * Optional, defaulting to the RELEASED display. As with `appearance`, that
   * default is not a fallback for a missing decision — it is the same object the
   * resolver produces from an empty record, so a caller that supplies nothing
   * gets precisely the released chart.
   */
  scaleDisplay?: ReplayScaleDisplay;
  /**
   * UX-5B — the AUTO action channel, and the whole of the chart API this
   * component lends out.
   *
   * `setAutoScale` is a COMMAND, not a setting: the library turns auto-scaling
   * off by itself when the user drags the axis and publishes no event saying so,
   * so a stored boolean would go stale and an "Auto" click would become a no-op
   * patch. The Quick Menu therefore needs to invoke it, and this ref is the
   * smallest thing that lets it: one closure over one price-scale method. The
   * chart, the series and the scale API itself never cross the boundary.
   */
  autoScaleRef?: MutableRefObject<(() => void) | null>;
  /**
   * UX-5B targeted completion — the SERIES TITLE, already resolved.
   *
   * A string, not a boolean, because only the page knows which contract is
   * loaded: it turns `replaySymbolNameLabelVisible` into either the formatted
   * symbol or the empty string, and the library's own rule — a title renders iff
   * it is non-empty — is what makes "off" mean off. This component neither reads
   * a setting nor formats a symbol.
   *
   * It is applied on its own, never merged into the candle or display option
   * objects, so `title` stays disjoint from both.
   */
  seriesTitle?: string;
  /**
   * Replay UX Refresh UX-5C-a — the CANVAS options, already resolved and
   * validated by `@calculations/replayCanvas.js`.
   *
   * PRESENTATION IN, exactly like `appearance` and `scaleDisplay`. This
   * component never reads a setting, never touches storage and never validates a
   * colour: the page owns application state and hands down one already-decided
   * object.
   *
   * Optional, defaulting to the RELEASED canvas. As with its two siblings, that
   * default is not a fallback for a missing decision — it is the same object the
   * resolver produces from an empty record, so a caller that supplies nothing
   * gets precisely the released chart surface.
   */
  canvas?: ReplayCanvas;
  /**
   * Price-axis tick-format correctness — the instrument's PRICE FORMAT, already
   * resolved by the page from the released futures instrument metadata.
   *
   * PRESENTATION IN, exactly like `appearance`, `scaleDisplay` and `canvas`, and
   * for the same reason: this component owns no instrument table, parses no
   * contract symbol and knows no tick size. What crosses the boundary is one
   * already-decided library option object.
   *
   * It is a CORRECTNESS default, not a preference: the library's built-in
   * `minMove` of 0.01 lets a tight visible range compute axis marks such as
   * 4194.60, which is not a price a quarter-tick instrument can trade at. The
   * resolved format carries the instrument's real `minMove` so the axis lattice
   * is the instrument's own.
   *
   * STRING REPRESENTATION ONLY. The formatter writes a price with the decimals
   * the tick size implies; it never snaps a value onto the lattice, so a weighted
   * average entry that legitimately sits between ticks still reads as itself.
   *
   * Optional, defaulting to undefined — omitting it leaves the library's own
   * default format exactly as released.
   */
  priceFormat?: PriceFormatCustom;
  /**
   * B2e-d — the ONE working pending-order line, already derived, or null.
   *
   * PRESENTATION IN, exactly like `overlay`. This component never sees a
   * session, an order event, a cursor or the durable frontier, so it cannot
   * decide whether an order is working, whether it is visible at the cursor, or
   * whether it may be cancelled. A null is not a teardown instruction — it is
   * simply the state in which no line is wanted.
   *
   * The title arrives pre-built and carries the ABSOLUTE price, which is what
   * keeps the line readable under a relative price scale whose axis labels no
   * longer state prices at all.
   */
  pendingLine?: PendingOrderLine | null;
  /** Cursor-gated working protective levels. */
  protectiveLines?: readonly ProtectiveOrderLine[];
  /** Exact durable-current protective identities that may start a drag. */
  protectiveDragEnabledIds?: readonly string[];
  protectiveTickSize?: number;
  protectiveOwnerKey?: string | null;
  onProtectivePriceCommit?: (protectiveOrderId: string, price: number) => void;
  protectiveCandidateValid?: (protectiveOrderId: string, price: number) => boolean;
  /**
   * B2e-e — whether the drawn pending line may be DRAGGED to a new price.
   *
   * PRESENTATION IN again: this component cannot decide edit eligibility, which
   * depends on the durable session, the certification frontier and the runtime
   * barrier. It receives the already-derived answer and does exactly one thing
   * with it — refuse to start a drag, and end one already in progress.
   */
  pendingDragEnabled?: boolean;
  /**
   * The instrument's tick size, used to normalize a dragged coordinate onto the
   * lattice a canonical order price must sit on. Absent (or non-positive) means
   * no committable candidate can be produced at all, which is the honest answer
   * when no tick authority has been supplied.
   */
  pendingTickSize?: number;
  /**
   * The COMMIT boundary. Called at most once per drag, on pointerup, with the
   * order the drag STARTED on and an already-tick-normalized candidate that
   * differs from the drawn price. It is never called for a miss, a cancelled
   * drag, an unresolvable coordinate or an unchanged price.
   */
  onPendingPriceCommit?: (orderId: string, price: number) => void;
  /**
   * B2e-e — the SMALLEST STABLE IDENTITY of whatever owns the pending line: the
   * active session together with its series contract.
   *
   * PRESENTATION IN like everything else here. This component cannot see a
   * session or a series, and it may NOT infer either from an order id — order
   * ids are unique only within a session, so two sessions can legitimately hold
   * the same one. The page supplies the identity; the chart only compares it,
   * ends any drag it no longer matches, and refuses to commit across it.
   *
   * Optional and defaulting to null, which is simply "no owner stated" — a
   * consumer with one unchanging owner behaves exactly as it did before.
   */
  pendingOwnerKey?: string | null;
}

const NORMAL_CHART_HEIGHT = 520;

/**
 * The released candle appearance, resolved ONCE at module scope.
 *
 * Module scope matters: a default written inline in the destructuring below
 * would mint a new object every render, and the `appearance` effect keys on
 * identity — it would then call `applyOptions` on every unrelated re-render.
 */
const RELEASED_APPEARANCE = resolveReplayCandleAppearance({});

/** The released scale display, resolved ONCE at module scope — see above. */
const RELEASED_SCALE_DISPLAY = resolveReplayScaleDisplay({});

/** The released canvas, resolved ONCE at module scope — see above. */
const RELEASED_CANVAS = resolveReplayCanvas({});

/** The price scale UX-5B controls. UX-5C3 owns making this side configurable. */
const PRICE_SCALE_ID = 'right';

/**
 * One deterministic reconcile step for one price line. Four cases, no other
 * path, so the primitive count can never drift above one line per kind.
 */
function reconcilePriceLine(
  series: ISeriesApi<'Candlestick'>,
  existing: IPriceLine | null,
  desired: OverlayLine | undefined,
  style: PriceLineStyle,
): IPriceLine | null {
  if (desired === undefined) {
    if (existing !== null) series.removePriceLine(existing);
    return null;
  }
  if (existing === null) return series.createPriceLine({ ...style, price: desired.price });
  existing.applyOptions({ price: desired.price });   // never recreated on a price change
  return existing;
}

/**
 * One deterministic reconcile step for one REFERENCE line.
 *
 * A sibling of `reconcilePriceLine` rather than a widening of it: that helper
 * serves the derived trading overlay and only ever changes a price, while this
 * one also carries two visibility booleans the user can change at any moment. An
 * absent price and a hidden-by-settings line are the same case here — nothing is
 * drawn — so a single `undefined` covers both and the primitive count can never
 * drift above one line per level.
 */
function reconcileReferenceLine(
  series: ISeriesApi<'Candlestick'>,
  existing: IPriceLine | null,
  price: number | undefined,
  style: PriceLineStyle,
  lineVisible: boolean,
  axisLabelVisible: boolean,
): IPriceLine | null {
  if (price === undefined || (!lineVisible && !axisLabelVisible)) {
    if (existing !== null) series.removePriceLine(existing);
    return null;
  }
  if (existing === null) {
    return series.createPriceLine({ ...style, price, lineVisible, axisLabelVisible });
  }
  existing.applyOptions({ price, lineVisible, axisLabelVisible });   // never recreated
  return existing;
}

/**
 * One deterministic reconcile step for the SINGLE working pending-order line.
 *
 * A third sibling rather than a widening of either helper above, because this
 * line's TITLE and COLOUR both change with the order while AVG/STOP keep fixed
 * ones and the reference levels change only visibility. Four cases and no other
 * path, so exactly zero or one pending line can ever exist.
 *
 * An order whose IDENTITY changed is torn down and recreated rather than
 * re-titled in place: a different order at the same price is a different thing,
 * and recreating keeps the primitive's identity honest for the lifecycle tests.
 */
function reconcilePendingLine(
  series: ISeriesApi<'Candlestick'>,
  existing: { line: IPriceLine; orderId: string } | null,
  desired: PendingOrderLine | null,
): { line: IPriceLine; orderId: string } | null {
  if (desired === null) {
    if (existing !== null) series.removePriceLine(existing.line);
    return null;
  }
  const style = {
    ...PENDING_STYLE,
    title: desired.title,
    color: desired.side === 'buy' ? PALETTE.long : PALETTE.short,
  };
  if (existing === null || existing.orderId !== desired.orderId) {
    if (existing !== null) series.removePriceLine(existing.line);
    return { line: series.createPriceLine({ ...style, price: desired.price }), orderId: desired.orderId };
  }
  existing.line.applyOptions({ price: desired.price, title: style.title, color: style.color });
  return existing;
}

function reconcileProtectiveLines(
  series: ISeriesApi<'Candlestick'>,
  existing: Map<string, IPriceLine>,
  desired: readonly ProtectiveOrderLine[],
): void {
  const wanted = new Set(desired.map((line) => line.protectiveOrderId));
  for (const [id, line] of existing) {
    if (!wanted.has(id)) { series.removePriceLine(line); existing.delete(id); }
  }
  for (const item of desired) {
    const color = item.type === 'stop_loss' ? PALETTE.short : PALETTE.long;
    const line = existing.get(item.protectiveOrderId);
    if (line === undefined) {
      existing.set(item.protectiveOrderId, series.createPriceLine({
        ...PENDING_STYLE, title: item.title, color, price: item.price,
      }));
    } else line.applyOptions({ price: item.price, title: item.title, color });
  }
}

export function ReplayChart({
  bars, overlay, pendingLine = null, protectiveLines = [], onContextRequest, selectBarActive = false, onSelectBar, fillHeight = false,
  onRightScaleWidthChange, appearance = RELEASED_APPEARANCE,
  scaleDisplay = RELEASED_SCALE_DISPLAY, autoScaleRef, seriesTitle = '',
  canvas = RELEASED_CANVAS, priceFormat,
  pendingDragEnabled = false, pendingTickSize, onPendingPriceCommit, pendingOwnerKey = null,
  protectiveDragEnabledIds = [], protectiveTickSize, protectiveOwnerKey = null,
  onProtectivePriceCommit, protectiveCandidateValid,
}: ReplayChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const basisLineRef = useRef<IPriceLine | null>(null);
  const stopLineRef = useRef<IPriceLine | null>(null);
  /*
   * UX-5B — the visible-range high/low primitives and their three inputs.
   *
   * All refs, because the reconcile runs from a PAN/ZOOM handler: the library
   * publishes a new logical range on every frame of a drag, and turning that into
   * React state would re-render the page at pointer speed for a value only this
   * component consumes. The bars and the settings are held the same way so the
   * handler always reads the current three without re-subscribing.
   */
  const pendingLineRef = useRef<{ line: IPriceLine; orderId: string } | null>(null);
  const protectiveLinesRef = useRef<Map<string, IPriceLine>>(new Map());
  /*
   * B2e-e — the drag's transient state and its four LATEST-CONSUMER inputs.
   *
   * Refs, for the same reason every other consumer here is one: the mount effect
   * owns the chart for its whole lifetime and must never re-run, so a new
   * callback identity, a changed eligibility or a new order may not rebuild it.
   * None of these is, or may become, a cached crosshair or a pointer-position
   * cache — the native event, `series.priceToCoordinate` and
   * `series.coordinateToPrice` remain the only coordinate authorities.
   */
  const dragRef = useRef<PendingDrag | null>(null);
  /** Installed by the mount effect; the ONE idempotent cleanup, reachable from React. */
  const endDragRef = useRef<(() => void) | null>(null);
  const pendingLineDataRef = useRef<PendingOrderLine | null>(pendingLine);
  const pendingDragEnabledRef = useRef(pendingDragEnabled);
  const pendingTickSizeRef = useRef(pendingTickSize);
  const pendingCommitRef = useRef(onPendingPriceCommit);
  const protectiveLineDataRef = useRef<readonly ProtectiveOrderLine[]>(protectiveLines);
  const protectiveEnabledIdsRef = useRef<readonly string[]>(protectiveDragEnabledIds);
  const protectiveTickSizeRef = useRef(protectiveTickSize);
  const protectiveOwnerKeyRef = useRef(protectiveOwnerKey);
  const protectiveCommitRef = useRef(onProtectivePriceCommit);
  const protectiveCandidateValidRef = useRef(protectiveCandidateValid);
  useEffect(() => { pendingCommitRef.current = onPendingPriceCommit; }, [onPendingPriceCommit]);
  useEffect(() => { protectiveCommitRef.current = onProtectivePriceCommit; }, [onProtectivePriceCommit]);
  useEffect(() => { protectiveCandidateValidRef.current = protectiveCandidateValid; }, [protectiveCandidateValid]);
  useEffect(() => { protectiveTickSizeRef.current = protectiveTickSize; }, [protectiveTickSize]);
  useEffect(() => {
    protectiveEnabledIdsRef.current = protectiveDragEnabledIds;
    const drag = dragRef.current;
    if (drag?.kind === 'protective' && !protectiveDragEnabledIds.includes(drag.orderId)) endDragRef.current?.();
  }, [protectiveDragEnabledIds]);
  useLayoutEffect(() => {
    protectiveOwnerKeyRef.current = protectiveOwnerKey;
    const drag = dragRef.current;
    if (drag?.kind === 'protective' && drag.ownerKey !== protectiveOwnerKey) endDragRef.current?.();
  }, [protectiveOwnerKey]);
  useEffect(() => { pendingTickSizeRef.current = pendingTickSize; }, [pendingTickSize]);
  useEffect(() => {
    pendingDragEnabledRef.current = pendingDragEnabled;
    // Losing eligibility mid-drag ends it through the SAME cleanup every other
    // reason uses; there is no per-reason teardown path to rot.
    if (!pendingDragEnabled && dragRef.current?.kind === 'pending') endDragRef.current?.();
  }, [pendingDragEnabled]);
  const pendingOwnerKeyRef = useRef(pendingOwnerKey);
  useLayoutEffect(() => {
    pendingOwnerKeyRef.current = pendingOwnerKey;
    /*
     * A CHANGED OWNER ENDS THE DRAG — always, and through the same cleanup.
     *
     * This is LAYOUT-SYNCHRONOUS because native pointer correctness starts at
     * commit, not when passive effects happen to flush. Once S2 is committed,
     * the old S1 drag is gone before the browser can deliver another event.
     * Deliberately NOT folded into the pending-line synchronization below: that
     * compares ORDER IDS, and a switch onto a session holding an order with the
     * same id is exactly the case it cannot see.
     */
    const drag = dragRef.current;
    if (drag?.kind === 'pending' && drag.ownerKey !== pendingOwnerKey) endDragRef.current?.();
  }, [pendingOwnerKey]);
  const highLineRef = useRef<IPriceLine | null>(null);
  const lowLineRef = useRef<IPriceLine | null>(null);
  const visibleRangeRef = useRef<ReplayLogicalRange | null>(null);
  const displayedBarsRef = useRef<readonly HistoricalBar[]>(bars);
  const referenceRef = useRef(scaleDisplay.reference);
  /** Installed by the mount effect; the only way anything here redraws the pair. */
  const reconcileExtremesRef = useRef<(() => void) | null>(null);
  // Refs, so a new callback identity or a mode toggle never rebuilds the chart
  // or re-subscribes. These are LATEST-CONSUMER refs; none of them is, or may
  // become, a cached crosshair or mouse-position cache — the native event and
  // the chart's own scales remain the only coordinate authorities.
  const contextRef = useRef(onContextRequest);
  useEffect(() => { contextRef.current = onContextRequest; }, [onContextRequest]);
  const selectActiveRef = useRef(selectBarActive);
  // UX-2B — the scissors host. A ref, not state: the cursor is written from a
  // pointermove handler, and a render per mouse move would be absurd.
  const cursorHostRef = useRef<CursorHost | null>(null);
  useEffect(() => {
    selectActiveRef.current = selectBarActive;
    // Disarming publishes no pointer event, and the chart-mount effect does not
    // re-run on a mode toggle, so an imperatively written cursor would otherwise
    // survive on its host until the mouse next moved. This is what makes the
    // scissors vanish the instant a valid selection auto-disarms the mode.
    if (!selectBarActive) restoreCursorHost(cursorHostRef);
  }, [selectBarActive]);
  const selectBarRef = useRef(onSelectBar);
  useEffect(() => { selectBarRef.current = onSelectBar; }, [onSelectBar]);
  const fillHeightRef = useRef(fillHeight);
  // Held in a ref for the same reason every other consumer here is: the mount
  // effect owns the chart for its whole lifetime and must never re-run, so a
  // changed callback identity can never recreate the chart.
  const rightScaleWidthRef = useRef(onRightScaleWidthChange);
  useEffect(() => { rightScaleWidthRef.current = onRightScaleWidthChange; }, [onRightScaleWidthChange]);
  const applySizeRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    fillHeightRef.current = fillHeight;
    applySizeRef.current?.();     // resize in place; the chart is never recreated
  }, [fillHeight]);
  /*
   * UX-4 — LIVE CANDLE APPEARANCE, and why it is shaped like the line above.
   *
   * `applyOptions` on the EXISTING series is the library's own public way to
   * change these six values, and it repaints the bars already on screen. So this
   * is the same "hold it in a ref, then apply it in place" pattern the fill-height
   * effect uses, for the same reason: the mount effect owns the chart for its
   * whole lifetime and must never re-run. `appearance` is therefore deliberately
   * ABSENT from that effect's dependencies — adding it would destroy and rebuild
   * the chart, the series, the marker plugin, both price lines and every
   * subscription on a colour change.
   *
   * The `?.` is not a defensive guard against an unexpected state; it is the
   * MOUNT case, stated once. On first render the series does not exist yet and
   * `addSeries` below carries these same options, so there is nothing to apply
   * and nothing is applied — which is also why a colour never reaches the chart
   * twice.
   */
  const appearanceRef = useRef(appearance);
  useEffect(() => {
    appearanceRef.current = appearance;
    seriesRef.current?.applyOptions(appearance);
  }, [appearance]);
  /*
   * UX-5B — LIVE SCALE DISPLAY, built exactly like the appearance effect above
   * and for the same reasons: hold it in a ref so the mount effect can read it
   * at creation time, then apply it in place on every later change. It is
   * deliberately ABSENT from that effect's dependencies — adding it would
   * destroy and rebuild the chart, the series, the marker plugin, both price
   * lines and every subscription because a user picked Logarithmic.
   *
   * TWO APPLIES, TWO APIS, ONE DECISION. The price-scale half is the library's
   * own way to change a scale's mode, inversion and label alignment; the series
   * half carries only `lastValueVisible` and `priceLineVisible`, which are not
   * candle-colour keys, so this call and the appearance call above are free to
   * both target the series without either erasing the other's fields.
   *
   * The `?.` is the MOUNT case, stated once, exactly as above: on first render
   * neither primitive exists yet and `createChart` / `addSeries` below carry
   * these same values, so nothing is applied twice.
   */
  const scaleDisplayRef = useRef(scaleDisplay);
  useEffect(() => {
    scaleDisplayRef.current = scaleDisplay;
    chartRef.current?.priceScale(PRICE_SCALE_ID).applyOptions(scaleDisplay.priceScale);
    seriesRef.current?.applyOptions(scaleDisplay.series);
  }, [scaleDisplay]);
  /*
   * UX-5B — the SERIES TITLE, applied alone.
   *
   * Its own effect and its own `applyOptions` call because `title` belongs to
   * neither the candle appearance nor the resolved display object: it is the one
   * series option whose value the page derives rather than the resolver. One key,
   * disjoint from both, so no ordering between the three effects can matter.
   */
  const seriesTitleRef = useRef(seriesTitle);
  useEffect(() => {
    seriesTitleRef.current = seriesTitle;
    seriesRef.current?.applyOptions({ title: seriesTitle });
  }, [seriesTitle]);
  /*
   * UX-5C-a — LIVE CANVAS, built exactly like the two effects above and for the
   * same reasons: hold it in a ref so the mount effect can read it at creation
   * time, then apply it in place on every later change. It is deliberately
   * ABSENT from that effect's dependencies — adding it would destroy and rebuild
   * the chart, the series, the marker plugin, AVG, STOP, both H/L reference
   * lines and every subscription because a user picked a grid colour.
   *
   * ONE APPLY, ONE API, AND A KEY SET NOBODY ELSE OWNS. `layout` and `grid` are
   * CHART options, so this is `chart.applyOptions` — not the series call the
   * candle colours and the title use, and not the price-scale call the UX-5B
   * display uses. No ordering between the four effects can matter because no two
   * of them write the same key.
   *
   * The `?.` is the MOUNT case, stated once, exactly as above: on first render
   * the chart does not exist yet and `createChart` below carries these same
   * values, so nothing is applied twice.
   */
  const canvasRef = useRef(canvas);
  useEffect(() => {
    canvasRef.current = canvas;
    chartRef.current?.applyOptions({ layout: canvas.layout, grid: canvas.grid });
  }, [canvas]);
  /*
   * PRICE-AXIS TICK FORMAT — LIVE, built exactly like the effects above.
   *
   * BOTH paths are required, and neither is redundant. The mount effect must
   * carry the format into `addSeries` itself, because a format supplied only
   * afterwards does not necessarily make the library recompute a price range it
   * has already derived from the loaded data — first paint would then keep the
   * default lattice. And this effect is required because the series OUTLIVES a
   * contract change: the chart is built once, so a root whose tick size differs
   * would otherwise keep the previous instrument's format forever.
   *
   * `priceFormat` is deliberately ABSENT from the mount effect's dependencies —
   * adding it would destroy and rebuild the chart, the series, the marker plugin,
   * AVG, STOP, both H/L lines and every subscription. `applyOptions` on the
   * EXISTING series is the library's own way to change this option, and it
   * repaints the axis already on screen.
   *
   * One key, owned by nobody else: not a candle colour, not a display option,
   * not `title`, not a chart option. No ordering between these effects matters.
   *
   * The `?.` is the MOUNT case, stated once, exactly as above.
   */
  const priceFormatRef = useRef(priceFormat);
  useEffect(() => {
    priceFormatRef.current = priceFormat;
    if (priceFormat === undefined) return;   // nothing decided; leave the released format alone
    seriesRef.current?.applyOptions({ priceFormat });
  }, [priceFormat]);
  /*
   * UX-5B — the high/low VISIBILITY settings. The values themselves come from the
   * range subscription; this effect only republishes the two booleans and asks
   * for a redraw, so toggling a setting never touches the chart's lifetime.
   */
  useEffect(() => {
    referenceRef.current = scaleDisplay.reference;
    reconcileExtremesRef.current?.();
  }, [scaleDisplay.reference]);
  /*
   * UX-5B — the Auto command channel. Installed in its own effect rather than in
   * the mount effect so it can key on the ref prop's identity without that
   * identity ever being able to rebuild the chart; the chart is read from
   * `chartRef` at INVOCATION time, so the order the two effects run in is
   * irrelevant and a click before the chart exists is a no-op rather than a
   * crash.
   */
  useEffect(() => {
    if (autoScaleRef === undefined) return;
    autoScaleRef.current = () => { chartRef.current?.priceScale(PRICE_SCALE_ID).setAutoScale(true); };
    return () => { autoScaleRef.current = null; };
  }, [autoScaleRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const protectiveLineInstances = protectiveLinesRef.current;
    const chart: IChartApi = createChart(container, {
      height: NORMAL_CHART_HEIGHT,
      // UX-5C-a — the SAME resolved object the update effect applies, so first
      // paint and every later change come from one source and cannot drift.
      // Read from the ref because this effect must stay `[]`-dependent.
      layout: canvasRef.current.layout,
      grid: canvasRef.current.grid,
      // UX-5B — the SAME resolved object the update effect applies, so first
      // paint and every later change come from one source and cannot drift.
      // Read from the ref because this effect must stay `[]`-dependent.
      rightPriceScale: { ...scaleDisplayRef.current.priceScale },
      localization: { timeFormatter: (time: Time) => typeof time === 'number' ? formatReplayChartTime(time) : '' },
      timeScale: { timeVisible: true, secondsVisible: false, tickMarkFormatter: (time: Time) => typeof time === 'number' ? formatReplayChartTime(time) : '' },
    });
    // UX-4 — the SAME resolved object the update effect applies, so first paint
    // and every later change come from one source and cannot drift. Read from the
    // ref because this effect must stay `[]`-dependent; the ref already holds the
    // current value at mount.
    chartRef.current = chart;
    // The price format is carried HERE, at creation, and not only by its update
    // effect: the library derives a price range from the data as it arrives, and
    // a `minMove` supplied afterwards does not necessarily make it recompute one
    // it already has. Read from the ref because this effect must stay
    // `[]`-dependent; spread conditionally so an absent decision stays absent
    // rather than becoming an explicit `undefined` option.
    const series = chart.addSeries(CandlestickSeries, {
      ...appearanceRef.current, ...scaleDisplayRef.current.series, title: seriesTitleRef.current,
      ...(priceFormatRef.current === undefined ? {} : { priceFormat: priceFormatRef.current }),
    });
    seriesRef.current = series;

    /*
     * UX-5B — THE VISIBLE-RANGE HIGH/LOW RECONCILE.
     *
     * Installed here because it needs the series, and exposed through a ref so
     * the three effects above can ask for a redraw without this effect ever
     * depending on their values — the chart is built once and must stay built.
     *
     * The decision is not made here: `resolveReplayVisibleExtremes` is a pure
     * function of (displayed bars, logical range), and both are exactly what the
     * chart is currently showing. A range that selects no revealed bar returns
     * null, which removes both primitives — never a zero, a NaN or a stale level.
     */
    const reconcileExtremes = (): void => {
      const { highLowLinesVisible, highLowLabelsVisible } = referenceRef.current;
      const extremes = highLowLinesVisible || highLowLabelsVisible
        ? resolveReplayVisibleExtremes(displayedBarsRef.current, visibleRangeRef.current)
        : null;
      highLineRef.current = reconcileReferenceLine(series, highLineRef.current,
        extremes?.high, HIGH_STYLE, highLowLinesVisible, highLowLabelsVisible);
      lowLineRef.current = reconcileReferenceLine(series, lowLineRef.current,
        extremes?.low, LOW_STYLE, highLowLinesVisible, highLowLabelsVisible);
    };
    reconcileExtremesRef.current = reconcileExtremes;
    /*
     * The library's own published range, never a derived one. Subscribed ONCE
     * for the chart's lifetime and gated by refs, so a settings change or a new
     * bar array can never add a second listener.
     */
    const onVisibleLogicalRangeChange = (range: ReplayLogicalRange | null) => {
      visibleRangeRef.current = range;
      reconcileExtremes();
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(onVisibleLogicalRangeChange);
    // Created ONCE for the chart's lifetime; overlay updates go through setMarkers.
    markersRef.current = createSeriesMarkers(series, [], { zOrder: 'aboveSeries' });
    // Width is reconciled exactly as released. Height joins it ONLY in fill mode,
    // where the chart follows its container instead of the fixed 520 px.
    /*
     * UX-3 fix — the PUBLIC plot-right authority.
     *
     * `priceScale('right').width()` is the library's own answer and the only one
     * that stays correct as the axis re-measures its labels: the width is
     * derived from the rendered tick text, so it moves with the instrument, the
     * price magnitude and the font. Deriving it from DOM cells, canvas rects or
     * a measured string would be re-deriving something the chart already knows,
     * and a fixed reserve would simply be wrong for the next contract.
     *
     * `lastPublished` starts null rather than 0 so the FIRST answer is always
     * published, including a truthful 0 from a hidden scale. After that only
     * real changes cross the boundary, which keeps a resize storm from churning
     * parent state.
     */
    let lastPublished: number | null = null;
    const publishRightScaleWidth = () => {
      const raw = chart.priceScale('right').width();
      const width = Number.isFinite(raw) && raw > 0 ? raw : 0;
      if (width === lastPublished) return;
      lastPublished = width;
      rightScaleWidthRef.current?.(width);
    };
    const applySize = () => {
      const measuredHeight = container.clientHeight;
      chart.applyOptions(fillHeightRef.current && measuredHeight > 0
        ? { width: container.clientWidth, height: measuredHeight }
        : { width: container.clientWidth });
      // AFTER the size is applied, so the width read is the one the chart just
      // laid out rather than the previous frame's.
      publishRightScaleWidth();
    };
    applySizeRef.current = applySize;
    const observer = new ResizeObserver(applySize);
    observer.observe(container);
    /*
     * The second publication source, and the one that catches what a resize
     * cannot: the axis re-measuring its own labels. A wider price label steals
     * width from the plot, which IS a time-scale size change, so the library's
     * public notification covers it with no new observer, no polling and no
     * MutationObserver.
     */
    const onTimeScaleSizeChange = () => { publishRightScaleWidth(); };
    chart.timeScale().subscribeSizeChange(onTimeScaleSizeChange);
    // The first range exists before any pan: seeding it here means the very
    // first reconcile has the real window rather than waiting for the user to
    // touch the chart.
    visibleRangeRef.current = chart.timeScale().getVisibleLogicalRange();

    const chartElement = chart.chartElement();
    /*
     * UX-2B — THE plot-boundary authority, extracted verbatim from the released
     * right-click test so the menu and the scissors cursor can never disagree
     * about where the plot ends. Extraction only: the arithmetic is unchanged.
     *
     * DOM geometry converts viewport CSS coordinates to chart-local CSS
     * coordinates and nothing else. `timeScale().width()` is the plot width (the
     * price scale is outside it) and `timeScale().height()` is the time-axis
     * strip, so the plot area ends that far above the element's bottom edge.
     */
    const withinPlot = (clientX: number, clientY: number): boolean => {
      const rect = chartElement.getBoundingClientRect();
      const timeScale = chart.timeScale();
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      return localX >= 0 && localX <= timeScale.width()
        && localY >= 0 && localY <= rect.height - timeScale.height();
    };

    const onContextMenu = (event: MouseEvent) => {
      const consumer = contextRef.current;
      if (consumer === undefined) return;            // browser default left intact
      event.preventDefault();
      const rect = chartElement.getBoundingClientRect();
      const localX = event.clientX - rect.left;
      const localY = event.clientY - rect.top;
      if (!withinPlot(event.clientX, event.clientY)) {
        consumer({ clientX: event.clientX, clientY: event.clientY, price: null, barStartUtcMs: null });
        return;
      }
      const price = series.coordinateToPrice(localY);
      const time = chart.timeScale().coordinateToTime(localX);
      consumer({
        clientX: event.clientX, clientY: event.clientY,
        price: price === null ? null : price,
        // Chart time is seconds; the canonical domain is milliseconds. A
        // non-numeric or absent chart time yields null rather than a guess.
        barStartUtcMs: typeof time === 'number' ? time * 1000 : null,
      });
    };
    chartElement.addEventListener('contextmenu', onContextMenu);

    /*
     * UX-2B — the armed scissors cursor. PRESENTATION ONLY: it observes the
     * pointer and writes one style. It never preventDefaults, never stops
     * propagation, never captures the pointer, and never selects a bar — the
     * chart's own click remains the sole selection authority.
     *
     * The style goes on the ACTUAL EVENT TARGET rather than on a container.
     * Lightweight Charts sets `cursor` directly on its own canvases, so a cursor
     * inherited from an ancestor would lose to whatever the canvas specifies;
     * the element under the pointer is the one element guaranteed to win. This
     * also keeps us off the library's private DOM shape entirely — no rows, no
     * cells, no child indexes, no internal class names, and notably not
     * `panes()[0].getHTMLElement()`, which is the pane ROW and would leak the
     * scissors onto the price scale it contains.
     */
    const onPointerMove = (event: PointerEvent) => {
      const target = event.target;
      // A non-HTMLElement target cannot carry an inline style; treat it exactly
      // like leaving the plot rather than hunting for a stylable ancestor.
      if (!selectActiveRef.current || !(target instanceof HTMLElement)
        || !withinPlot(event.clientX, event.clientY)) {
        restoreCursorHost(cursorHostRef);
        return;
      }
      applyCursorHost(cursorHostRef, target);
    };
    const onPointerLeave = () => { restoreCursorHost(cursorHostRef); };
    chartElement.addEventListener('pointermove', onPointerMove);
    chartElement.addEventListener('pointerleave', onPointerLeave);

    /*
     * Select Bar. Subscribed exactly ONCE for the chart's lifetime and gated by
     * refs, so toggling the mode or swapping the callback never re-subscribes.
     * The chart's own click event carries the bar time; there is no coordinate
     * interpolation, no DOM x→time conversion and no display-string parsing. A
     * click that resolves no numeric time selects nothing and leaves the mode on.
     */
    const onChartClick = (params: MouseEventParams<Time>) => {
      if (!selectActiveRef.current) return;
      const consumer = selectBarRef.current;
      const time = params.time;
      if (consumer === undefined || typeof time !== 'number') return;
      consumer(time * 1000);       // chart seconds -> canonical milliseconds
    };
    chart.subscribeClick(onChartClick);

    /*
     * B2e-e — DRAGGING THE PENDING-ORDER LINE TO A NEW PRICE.
     *
     * ── COORDINATE AUTHORITY ───────────────────────────────────────
     * `series.priceToCoordinate` decides where the line IS; the native pointer
     * event and `series.coordinateToPrice` decide where the pointer is and what
     * price that means. No crosshair cache, no device-pixel-ratio interpolation
     * and no advisory market price is consulted, so a relative, logarithmic,
     * percentage or indexed price scale changes nothing here — the library keeps
     * returning ABSOLUTE canonical prices in every mode.
     *
     * ── WHY POINTERDOWN IS CAPTURE-PHASE ───────────────────────────
     * Lightweight Charts starts its own pan gesture from a bubble-phase
     * pointerdown on its canvas. Claiming the drag in the CAPTURE phase is what
     * lets this handler decide first, and only then suppress the chart's scroll
     * and scale for the duration.
     *
     * ── WHAT A DRAG IS NOT ─────────────────────────────────────────
     * It is NOT a canonical command. No barrier is acquired on pointerdown,
     * Replay may keep playing, and the durable line is never mutated. Only a
     * pointerup that produces a real, changed, tick-aligned candidate reaches
     * the commit boundary — and the controller re-reads durable truth there, so
     * a drag that went stale mid-gesture simply resolves safely.
     */
    const candidateFrom = (clientY: number, tickSize: number | undefined): number | null => {
      const rect = chartElement.getBoundingClientRect();
      const raw = series.coordinateToPrice(clientY - rect.top);
      if (raw === null || !Number.isFinite(raw)) return null;
      // The released tick authority. A missing or non-positive tick size, an
      // out-of-range tick count and a non-positive result all yield null, which
      // simply means there is no committable candidate.
      return roundPriceToTick(raw, tickSize ?? 0);
    };

    /**
     * THE ONE cleanup path, for every end reason: pointerup, pointercancel,
     * Escape, the line becoming null, the order id changing, eligibility loss,
     * a session or series switch, and unmount. Idempotent by construction — the
     * ref is cleared first, so a second call returns immediately and no preview
     * primitive can ever be removed twice or orphaned.
     */
    function endDrag(): void {
      const drag = dragRef.current;
      if (drag === null) return;
      dragRef.current = null;
      if (drag.preview !== null) series.removePriceLine(drag.preview);
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerCancel);
      window.removeEventListener('keydown', onWindowKeyDown);
      // The EXACT values captured at drag start, never assumed defaults.
      chart.applyOptions(drag.restore);
      if (drag.captured && typeof chartElement.releasePointerCapture === 'function') {
        try { chartElement.releasePointerCapture(drag.pointerId); } catch { /* already released */ }
      }
    }
    endDragRef.current = endDrag;

    function onWindowPointerMove(event: PointerEvent): void {
      const drag = dragRef.current;
      // Only the pointer that STARTED this drag may move its candidate.
      if (drag === null || event.pointerId !== drag.pointerId) return;
      const tickSize = drag.kind === 'pending' ? pendingTickSizeRef.current : protectiveTickSizeRef.current;
      const candidate = candidateFrom(event.clientY, tickSize);
      if (candidate === null) {
        // No committable candidate, so nothing is previewed either.
        if (drag.preview !== null) { series.removePriceLine(drag.preview); drag.preview = null; }
        return;
      }
      // The TRANSIENT preview only. `pendingLineRef` — the durable line — is
      // deliberately untouched for the whole drag.
      const valid = drag.kind === 'pending'
        || (protectiveCandidateValidRef.current?.(drag.orderId, candidate) ?? false);
      const title = valid ? String(candidate) : `INVALID ${String(candidate)}`;
      if (drag.preview === null) {
        drag.preview = series.createPriceLine({ ...PENDING_PREVIEW_STYLE,
          color: valid ? PENDING_PREVIEW_STYLE.color : PALETTE.short, title, price: candidate });
      } else {
        drag.preview.applyOptions(drag.kind === 'pending' ? { price: candidate, title } : {
          price: candidate, title, color: valid ? PENDING_PREVIEW_STYLE.color : PALETTE.short,
        });
      }
    }

    function onWindowPointerUp(event: PointerEvent): void {
      const drag = dragRef.current;
      // A SECOND pointer lifting is not this drag ending: it may neither commit
      // nor tear down state the owning pointer still holds.
      if (drag === null || event.pointerId !== drag.pointerId) return;
      const orderId = drag.orderId;
      const ownerKey = drag.ownerKey;
      const tickSize = drag.kind === 'pending' ? pendingTickSizeRef.current : protectiveTickSizeRef.current;
      const candidate = candidateFrom(event.clientY, tickSize);
      // The visual drag ends and chart interaction is restored BEFORE any
      // command is considered, so no end path can be skipped by an early return.
      endDrag();
      if (candidate === null) return;
      if (drag.kind === 'protective') {
        const line = protectiveLineDataRef.current.find(
          (candidateLine) => candidateLine.protectiveOrderId === orderId,
        );
        if (line === undefined || protectiveOwnerKeyRef.current !== ownerKey
          || !protectiveEnabledIdsRef.current.includes(orderId)
          || candidate === line.price
          || !(protectiveCandidateValidRef.current?.(orderId, candidate) ?? false)) return;
        protectiveCommitRef.current?.(orderId, candidate);
        return;
      }
      const line = pendingLineDataRef.current;
      // The drag committed to ONE order when it started. If the drawn order has
      // since changed or disappeared, nothing is committed and nothing is
      // retargeted onto whatever is drawn now.
      if (line === null || line.orderId !== orderId) return;
      // The drag also committed to ONE owner. An order id alone is not identity
      // across sessions, so a commit is refused unless the owner still matches
      // the one the drag was born under.
      if (pendingOwnerKeyRef.current !== ownerKey) return;
      // Dropped back onto the price it was picked up from: no command at all.
      if (candidate === line.price) return;
      pendingCommitRef.current?.(orderId, candidate);
    }

    function onWindowPointerCancel(event: PointerEvent): void {
      // Another pointer being cancelled says nothing about this drag.
      const drag = dragRef.current;
      if (drag === null || event.pointerId !== drag.pointerId) return;
      endDrag();
    }
    function onWindowKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') endDrag();
    }

    const onPendingPointerDown = (event: PointerEvent) => {
      if (dragRef.current !== null || event.button !== 0) return;
      if (!pendingDragEnabledRef.current) return;
      const line = pendingLineDataRef.current;
      if (line === null) return;
      if (!withinPlot(event.clientX, event.clientY)) return;
      const coordinate = series.priceToCoordinate(line.price);
      if (coordinate === null || !Number.isFinite(coordinate)) return;
      const rect = chartElement.getBoundingClientRect();
      // A miss is simply not a drag: the event is left entirely alone, so the
      // chart's own pan/zoom keeps working exactly as released.
      if (Math.abs((event.clientY - rect.top) - coordinate) > PENDING_DRAG_TOLERANCE_PX) return;
      const options = chart.options();
      const drag: PendingDrag = {
        kind: 'pending',
        ownerKey: pendingOwnerKeyRef.current,
        orderId: line.orderId, pointerId: event.pointerId, preview: null,
        restore: { handleScroll: options.handleScroll, handleScale: options.handleScale },
        captured: false,
      };
      dragRef.current = drag;
      chart.applyOptions({ handleScroll: false, handleScale: false });
      event.preventDefault();
      event.stopPropagation();
      // Defensive only. Window-level pointerup / pointercancel remain the
      // correctness fallback, so a browser or environment without pointer
      // capture loses nothing.
      if (typeof chartElement.setPointerCapture === 'function') {
        try { chartElement.setPointerCapture(event.pointerId); drag.captured = true; }
        catch { /* capture is an optimization, never a precondition */ }
      }
      window.addEventListener('pointermove', onWindowPointerMove);
      window.addEventListener('pointerup', onWindowPointerUp);
      window.addEventListener('pointercancel', onWindowPointerCancel);
      window.addEventListener('keydown', onWindowKeyDown);
    };
    const onProtectivePointerDown = (event: PointerEvent) => {
      if (dragRef.current !== null || event.button !== 0) return;
      if (event.pointerType !== '' && !event.isPrimary) return;
      if (!withinPlot(event.clientX, event.clientY)) return;
      const enabled = new Set(protectiveEnabledIdsRef.current);
      const rect = chartElement.getBoundingClientRect();
      const localY = event.clientY - rect.top;
      const hits = protectiveLineDataRef.current
        .filter((line) => enabled.has(line.protectiveOrderId))
        .map((line) => ({ line, coordinate: series.priceToCoordinate(line.price) }))
        .filter((hit) => hit.coordinate !== null && Number.isFinite(hit.coordinate))
        .map((hit) => ({ ...hit, distance: Math.abs(localY - Number(hit.coordinate)) }))
        .filter((hit) => hit.distance <= PENDING_DRAG_TOLERANCE_PX)
        .sort((left, right) => left.distance - right.distance);
      if (hits.length === 0 || (hits[1] !== undefined && hits[1].distance === hits[0].distance)) return;
      const options = chart.options();
      const drag: PendingDrag = {
        kind: 'protective', ownerKey: protectiveOwnerKeyRef.current,
        orderId: hits[0].line.protectiveOrderId, pointerId: event.pointerId, preview: null,
        restore: { handleScroll: options.handleScroll, handleScale: options.handleScale }, captured: false,
      };
      dragRef.current = drag;
      chart.applyOptions({ handleScroll: false, handleScale: false });
      event.preventDefault(); event.stopPropagation();
      if (typeof chartElement.setPointerCapture === 'function') {
        try { chartElement.setPointerCapture(event.pointerId); drag.captured = true; }
        catch { /* window listeners remain authoritative */ }
      }
      window.addEventListener('pointermove', onWindowPointerMove);
      window.addEventListener('pointerup', onWindowPointerUp);
      window.addEventListener('pointercancel', onWindowPointerCancel);
      window.addEventListener('keydown', onWindowKeyDown);
    };
    const onPriceLinePointerDown = (event: PointerEvent) => {
      onPendingPointerDown(event);
      if (dragRef.current === null) onProtectivePointerDown(event);
    };
    chartElement.addEventListener('pointerdown', onPriceLinePointerDown, true);

    return () => {
      // Before anything is torn down, so the preview primitive is released on
      // the live series and the captured gesture options are put back.
      endDrag();
      endDragRef.current = null;
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onVisibleLogicalRangeChange);
      chart.timeScale().unsubscribeSizeChange(onTimeScaleSizeChange);
      chart.unsubscribeClick(onChartClick);
      chartElement.removeEventListener('contextmenu', onContextMenu);
      chartElement.removeEventListener('pointerdown', onPriceLinePointerDown, true);
      chartElement.removeEventListener('pointermove', onPointerMove);
      chartElement.removeEventListener('pointerleave', onPointerLeave);
      // The host may outlive this chart, so it is put back before teardown.
      restoreCursorHost(cursorHostRef);
      applySizeRef.current = null;
      // Primitives are released before the chart itself, and each ref is cleared
      // so a later reconcile can never remove an already-removed line.
      if (basisLineRef.current !== null) { series.removePriceLine(basisLineRef.current); basisLineRef.current = null; }
      if (stopLineRef.current !== null) { series.removePriceLine(stopLineRef.current); stopLineRef.current = null; }
      if (pendingLineRef.current !== null) { series.removePriceLine(pendingLineRef.current.line); pendingLineRef.current = null; }
      for (const line of protectiveLineInstances.values()) series.removePriceLine(line);
      protectiveLineInstances.clear();
      if (highLineRef.current !== null) { series.removePriceLine(highLineRef.current); highLineRef.current = null; }
      if (lowLineRef.current !== null) { series.removePriceLine(lowLineRef.current); lowLineRef.current = null; }
      reconcileExtremesRef.current = null;
      markersRef.current?.detach();
      markersRef.current = null;
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    // UX-5B — the extremes are computed from EXACTLY the array the series is
    // drawn from, which the runtime already revealed and folded to the display
    // timeframe. Capturing it here is what makes "revealed only" structural
    // rather than a rule this component has to remember.
    displayedBarsRef.current = bars;
    seriesRef.current?.setData(bars.map((bar) => ({
      time: (bar.t / 1000) as UTCTimestamp, open: bar.o, high: bar.h, low: bar.l, close: bar.c,
    })));
    reconcileExtremesRef.current?.();
  }, [bars]);

  useEffect(() => {
    // The overlay order (anchor ascending, then canonical sequence) is already
    // frozen upstream and is passed through untouched — no second ordering.
    markersRef.current?.setMarkers(overlay.markers.map((marker): SeriesMarker<Time> => {
      const presentation = MARKER_PRESENTATION[marker.klass];
      return {
        time: (marker.anchorUtcMs / 1000) as UTCTimestamp,
        position: presentation.position,
        shape: presentation.shape,
        color: presentation.color,
        id: marker.actionId,
        text: presentation.label(marker.quantity),
      };
    }));
  }, [overlay.markers]);

  useEffect(() => {
    const series = seriesRef.current;
    if (series === null) return;
    basisLineRef.current = reconcilePriceLine(series, basisLineRef.current,
      overlay.lines.find((line) => line.kind === 'basis'), BASIS_STYLE);
    stopLineRef.current = reconcilePriceLine(series, stopLineRef.current,
      overlay.lines.find((line) => line.kind === 'stop'), STOP_STYLE);
  }, [overlay.lines]);

  useLayoutEffect(() => {
    pendingLineDataRef.current = pendingLine;
    // The drag's target is FROZEN. A null line and a different order id are the
    // same case here — the thing being dragged is gone — and both end the drag
    // through the one cleanup path rather than retargeting it. Like owner
    // identity above, this ref must be current at commit so a native handler can
    // never consume the prior render's line data.
    const drag = dragRef.current;
    if (drag !== null && (pendingLine === null || pendingLine.orderId !== drag.orderId)) endDragRef.current?.();
  }, [pendingLine]);

  useEffect(() => {
    const series = seriesRef.current;
    if (series === null) return;
    pendingLineRef.current = reconcilePendingLine(series, pendingLineRef.current, pendingLine);
  }, [pendingLine]);

  useLayoutEffect(() => {
    protectiveLineDataRef.current = protectiveLines;
    const drag = dragRef.current;
    if (drag?.kind === 'protective' && !protectiveLines.some(
      (line) => line.protectiveOrderId === drag.orderId,
    )) endDragRef.current?.();
  }, [protectiveLines]);

  useEffect(() => {
    const series = seriesRef.current;
    if (series === null) return;
    reconcileProtectiveLines(series, protectiveLinesRef.current, protectiveLines);
  }, [protectiveLines]);

  return <div ref={containerRef}
    style={fillHeight ? { width: '100%', height: '100%' } : { width: '100%', minHeight: NORMAL_CHART_HEIGHT }}
    aria-label="Historical replay candlestick chart" />;
}
