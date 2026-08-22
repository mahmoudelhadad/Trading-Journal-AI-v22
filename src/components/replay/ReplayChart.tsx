import { useEffect, useRef, type MutableRefObject } from 'react';
import {
  CandlestickSeries, ColorType, createChart, createSeriesMarkers, LineStyle,
  type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type LineWidth,
  type MouseEventParams, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts';
import { formatReplayChartTime } from '@calculations/displayTime.js';
import type { MarkerClass, OverlayLine, ReplayOverlay } from '@calculations/replayOverlay.js';
import {
  resolveReplayCandleAppearance, type ReplayCandleAppearance,
} from '@calculations/replayAppearance.js';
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
 */
const PALETTE = {
  background: '#0D1421', grid: '#1A2535',
  /** Released candle colours, reused as the long / short-and-risk semantics. */
  long: '#22C55E', short: '#EF4444',
  /** Released chart foreground, reused as the neutral exit / basis tone. */
  neutral: '#C8D6E8',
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
  title: 'STOP', color: PALETTE.short, lineWidth: 1,
  lineStyle: LineStyle.Dashed, lineVisible: true, axisLabelVisible: true,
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
 * point the user is aiming with. The stroke is the released chart foreground
 * spelled literally, because the plot behind it is always PALETTE.background.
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

export function ReplayChart({
  bars, overlay, onContextRequest, selectBarActive = false, onSelectBar, fillHeight = false,
  onRightScaleWidthChange, appearance = RELEASED_APPEARANCE,
}: ReplayChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const basisLineRef = useRef<IPriceLine | null>(null);
  const stopLineRef = useRef<IPriceLine | null>(null);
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

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const chart: IChartApi = createChart(container, {
      height: NORMAL_CHART_HEIGHT,
      layout: { background: { type: ColorType.Solid, color: PALETTE.background }, textColor: PALETTE.neutral },
      grid: { vertLines: { color: PALETTE.grid }, horzLines: { color: PALETTE.grid } },
      localization: { timeFormatter: (time: Time) => typeof time === 'number' ? formatReplayChartTime(time) : '' },
      timeScale: { timeVisible: true, secondsVisible: false, tickMarkFormatter: (time: Time) => typeof time === 'number' ? formatReplayChartTime(time) : '' },
    });
    // UX-4 — the SAME resolved object the update effect applies, so first paint
    // and every later change come from one source and cannot drift. Read from the
    // ref because this effect must stay `[]`-dependent; the ref already holds the
    // current value at mount.
    const series = chart.addSeries(CandlestickSeries, { ...appearanceRef.current });
    seriesRef.current = series;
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

    return () => {
      chart.timeScale().unsubscribeSizeChange(onTimeScaleSizeChange);
      chart.unsubscribeClick(onChartClick);
      chartElement.removeEventListener('contextmenu', onContextMenu);
      chartElement.removeEventListener('pointermove', onPointerMove);
      chartElement.removeEventListener('pointerleave', onPointerLeave);
      // The host may outlive this chart, so it is put back before teardown.
      restoreCursorHost(cursorHostRef);
      applySizeRef.current = null;
      // Primitives are released before the chart itself, and each ref is cleared
      // so a later reconcile can never remove an already-removed line.
      if (basisLineRef.current !== null) { series.removePriceLine(basisLineRef.current); basisLineRef.current = null; }
      if (stopLineRef.current !== null) { series.removePriceLine(stopLineRef.current); stopLineRef.current = null; }
      markersRef.current?.detach();
      markersRef.current = null;
      observer.disconnect();
      chart.remove();
      seriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    seriesRef.current?.setData(bars.map((bar) => ({
      time: (bar.t / 1000) as UTCTimestamp, open: bar.o, high: bar.h, low: bar.l, close: bar.c,
    })));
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

  return <div ref={containerRef}
    style={fillHeight ? { width: '100%', height: '100%' } : { width: '100%', minHeight: NORMAL_CHART_HEIGHT }}
    aria-label="Historical replay candlestick chart" />;
}
