/**
 * calculations/replayWorkspace.ts
 *
 * B2d Phase 1 — pure Replay workspace calculations.
 *
 * No React, no DOM, no chart, no persistence. This module owns only the
 * workspace logic that would otherwise be duplicated across the toolbar, the
 * quick-trade controls and the context menu. Every value here is transient:
 * nothing in this file is written anywhere.
 *
 * It deliberately does NOT own Step Backward target selection. That algorithm
 * lives once, in `replayStepBack.ts`, and is consumed by the runtime (Phase 2).
 * What lives here is only the coarse toolbar enablement BOUND — see
 * `isStepBackEnabled`.
 */
import { REPLAY_TIMEFRAME_MS } from './htfDerivation.js';
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type { ReplaySnapshot, ReplayTimeframe } from '@apptypes/replay.js';

// ─── Workspace navigation history (Undo / Redo) ───────────────

/**
 * The complete undoable workspace state. Deliberately just two scalars: no
 * action, no session, no repository revision, and no execution can be
 * represented here, so Undo can never rewrite simulated trading history.
 */
export interface WorkspaceNavState {
  cursorUtcMs: number;
  displayTimeframe: ReplayTimeframe;
}

export interface NavHistory {
  undo: readonly WorkspaceNavState[];
  redo: readonly WorkspaceNavState[];
}

/** Bounded so a long session cannot grow the stack without limit. */
export const NAV_HISTORY_DEPTH = 50;

export const EMPTY_NAV_HISTORY: NavHistory = Object.freeze({
  undo: Object.freeze([]) as readonly WorkspaceNavState[],
  redo: Object.freeze([]) as readonly WorkspaceNavState[],
});

/**
 * Records the state being navigated AWAY FROM, before a discrete navigation
 * command is applied. Any new push invalidates the redo branch.
 */
export function pushNavState(history: NavHistory, previous: WorkspaceNavState): NavHistory {
  const undo = [...history.undo, { ...previous }];
  return {
    undo: undo.length > NAV_HISTORY_DEPTH ? undo.slice(undo.length - NAV_HISTORY_DEPTH) : undo,
    redo: EMPTY_NAV_HISTORY.redo,
  };
}

export interface NavTransition {
  history: NavHistory;
  /** The state the caller should apply. This module never applies it itself. */
  state: WorkspaceNavState;
}

export function canUndoNav(history: NavHistory): boolean {
  return history.undo.length > 0;
}

export function canRedoNav(history: NavHistory): boolean {
  return history.redo.length > 0;
}

/** Returns null — a deterministic no-op — when the undo stack is empty. */
export function undoNav(history: NavHistory, current: WorkspaceNavState): NavTransition | null {
  if (history.undo.length === 0) return null;
  const state = history.undo[history.undo.length - 1];
  return {
    history: { undo: history.undo.slice(0, -1), redo: [...history.redo, { ...current }] },
    state: { ...state },
  };
}

/** Returns null — a deterministic no-op — when the redo stack is empty. */
export function redoNav(history: NavHistory, current: WorkspaceNavState): NavTransition | null {
  if (history.redo.length === 0) return null;
  const state = history.redo[history.redo.length - 1];
  return {
    history: { undo: [...history.undo, { ...current }], redo: history.redo.slice(0, -1) },
    state: { ...state },
  };
}

// ─── Floating toolbar safe top ────────────────────────────────

/**
 * B2d Phase 9B — minimum top inset, in CSS px, for the FLOATING toolbar.
 *
 * The released app Header is sticky at z-index 100 and owns the top 54px while
 * the floating toolbar sits at z-index 15, so a toolbar placed above this line
 * is painted UNDER the Header outside Focus — which left its drag handle out of
 * reach. Inside Focus the Header is covered, but that same high position put the
 * toolbar over the Quick Trade strip instead. One inset below both bands fixes
 * both, and costs a negligible amount of workspace.
 *
 * SINGLE AUTHORITY: the initial float position and the drag clamp's minimum Y
 * both derive from this one value, so the two cannot drift apart. Deliberately a
 * plain constant — this module measures nothing and never touches the DOM.
 */
export const REPLAY_FLOATING_SAFE_TOP_PX = 72;

// ─── Automatic responsive transport (UX-2A-ii-b2) ─────────────

/**
 * UX-2A-ii-b2 — the ONE floating-eligibility threshold, in CSS px.
 *
 * It moved here from `ReplayToolbar` because it stopped being a toolbar detail:
 * it is now the whole rule. There is no Dock/Float action any more, so at or
 * above this width the transport IS floating and below it the transport IS
 * docked — the user never chooses, and nothing can disagree about where the
 * boundary is, because this is the only place the number exists. The media
 * query string that observes that boundary in a real browser is BUILT from this
 * constant rather than written out, so the observed boundary and the compared
 * boundary cannot drift apart.
 */
export const FLOATING_MIN_VIEWPORT_WIDTH = 768;

/**
 * Vertical space, in CSS px, that the chart's own TIME-SCALE row occupies along
 * the bottom edge of the chart region. The floating strip is placed above it, so
 * the initial position never covers the axis a user reads while stepping.
 *
 * A measured released value, deliberately NOT a chart-library query: asking
 * lightweight-charts for its internal pane geometry would couple toolbar
 * placement to a third-party layout this repository does not own. A plain
 * reserve is both sufficient and inspectable.
 */
export const REPLAY_TIME_SCALE_RESERVE_PX = 28;

/** Breathing room between the strip's bottom edge and the reserved time scale. */
export const REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX = 8;

/** Minimum gap between a floating strip and the left/right/bottom viewport edges. */
export const REPLAY_FLOATING_VIEWPORT_MARGIN_PX = 4;

/** Plain geometry — deliberately NOT a DOMRect, so this module stays DOM-free. */
export interface ReplayRegionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ReplaySize { width: number; height: number }

/** Absolute viewport coordinates of the floating transport strip. */
export interface ReplayToolbarPosition { x: number; y: number }

/**
 * `Math.min(Math.max(...))` with the released asymmetry preserved exactly: when
 * the available span is smaller than the minimum — a viewport narrower than the
 * strip — the MINIMUM wins, so the strip stays reachable rather than being
 * pushed off the top or the left.
 */
function clampAxis(value: number, max: number, min: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * The ONE floating clamp. The derived initial position and every dragged
 * position both pass through here, so a first placement and a drag can never
 * obey different edges.
 *
 * The Y floor is `REPLAY_FLOATING_SAFE_TOP_PX`, never the plain margin, so no
 * placement and no drag can park the strip's grip under the sticky Header.
 */
export function clampReplayToolbarPosition(
  position: ReplayToolbarPosition,
  strip: ReplaySize,
  viewport: ReplaySize,
): ReplayToolbarPosition {
  const margin = REPLAY_FLOATING_VIEWPORT_MARGIN_PX;
  return {
    x: clampAxis(position.x, viewport.width - strip.width - margin, margin),
    y: clampAxis(position.y, viewport.height - strip.height - margin, REPLAY_FLOATING_SAFE_TOP_PX),
  };
}

/**
 * UX-2A-ii-b2 — where a floating transport strip goes the FIRST time a desktop
 * viewport presents it, and only then.
 *
 * The anchor is the CHART REGION, not the viewport: the strip is a chart tool,
 * so it belongs centred on the thing it drives rather than on a page whose width
 * includes panels the transport has nothing to do with.
 *
 *   x   centre of the chart region
 *   y   the chart's bottom edge, minus the reserved time-scale row, minus the
 *       bottom clearance, minus the strip's own height
 *
 * The result is then clamped by the single clamp above, which is what keeps a
 * short chart, a tall strip or a small viewport from producing a position under
 * the Header or off an edge. Rounding happens before clamping, so the published
 * position is a whole pixel and a later drag starts from an exact value.
 *
 * This is DERIVATION ONLY. It is never re-run to "re-centre" a strip the user
 * has already dragged; that decision belongs to the caller, which derives at
 * most once — while no position is stored at all.
 */
export function deriveBottomCentreToolbarPosition(
  chart: ReplayRegionRect,
  strip: ReplaySize,
  viewport: ReplaySize,
): ReplayToolbarPosition {
  const x = Math.round(chart.left + (chart.width - strip.width) / 2);
  const y = Math.round(chart.top + chart.height
    - REPLAY_TIME_SCALE_RESERVE_PX - REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX - strip.height);
  return clampReplayToolbarPosition({ x, y }, strip, viewport);
}

// ─── Select Bar ───────────────────────────────────────────────

/**
 * Cursor that makes the clicked bar the newest revealed one: its close, which
 * is the bucket start plus one bucket at the current display timeframe.
 *
 * Only revealed bars are ever rendered, so a click can never resolve later than
 * the current cursor. The clamp is defence in depth against look-ahead, not a
 * behaviour anyone can reach.
 */
export function selectBarTargetCursor(
  barStartUtcMs: number,
  timeframe: ReplayTimeframe,
  currentCursorUtcMs: number,
): number {
  return Math.min(barStartUtcMs + REPLAY_TIMEFRAME_MS[timeframe], currentCursorUtcMs);
}

// ─── Advisory price ───────────────────────────────────────────

/**
 * The `Last revealed close` readout: the close of the newest rendered bar.
 *
 * ADVISORY ONLY. It states a historical fact about a bar that has already
 * closed. It never decides whether trading is possible, never rejects a stale
 * quote, never computes a fill, and is never consulted by any command path —
 * `beginExecutionCommand` remains the sole execution authority.
 */
export function lastRevealedClose(bars: readonly HistoricalBar[]): number | null {
  return bars.length === 0 ? null : bars[bars.length - 1].c;
}

// ─── Shared trading-mutation predicate ────────────────────────

/**
 * Structural view of the released controller state. Structural typing lets the
 * real `ReplaySessionsState` satisfy it without this pure module importing the
 * hooks layer.
 */
export interface TradingMutationState {
  pending: boolean;
  safetyBlocked: boolean;
  activeSession: { status: 'active' | 'completed' } | null;
  projection: { rewound: boolean } | null;
}

/**
 * The single trading-disabled authority, mirroring the released panel expression
 * exactly so the chart quick controls and the context menu cannot drift from it.
 *
 * Overlay eligibility is deliberately NOT part of this: chart-data validity and
 * trading validity are separate contracts, and conflating them would let a
 * transient chart reload disable trading (or vice versa).
 */
export function isTradingMutationDisabled(state: TradingMutationState): boolean {
  return state.pending
    || state.safetyBlocked
    || state.activeSession === null
    || state.activeSession.status !== 'active'
    || state.projection?.rewound === true;
}

// ─── Shared order-input parsing (B2d Phase 5) ─────────────────
//
// ONE parsing authority for every trading surface. The detailed Trading Panel,
// the chart Quick Trade controls and the chart context menu all call these, so
// the set of accepted and rejected inputs cannot fork between them. The released
// panel semantics are reproduced exactly; nothing here executes, formats or
// persists anything.

/** Whole positive contract count, or null. Released `wholeContracts` semantics. */
export function parseOrderQuantity(text: string): number | null {
  if (text.trim() === '') return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export type ParsedInitialStop = { ok: true; price: number | null } | { ok: false };

/**
 * Blank means "no stop" and is VALID — the released panel submits `null`.
 * Any other text must parse to a finite positive price.
 */
export function parseInitialStop(text: string): ParsedInitialStop {
  if (text.trim() === '') return { ok: true, price: null };
  const price = Number(text);
  return Number.isFinite(price) && price > 0 ? { ok: true, price } : { ok: false };
}

export interface ParsedEntryIntent {
  quantity: number;
  /** null means the entry carries no stop, which the released path accepts. */
  initialStopPrice: number | null;
}

/**
 * The complete FLAT-entry gate: null is exactly the released `!validEntry`
 * condition, and a non-null result carries the exact arguments to submit.
 *
 * Scale In deliberately does NOT use this: an open episode's stop is immutable
 * and inherited from `openAggregate`, never from workspace text.
 */
export function parseEntryIntent(quantityText: string, initialStopText: string): ParsedEntryIntent | null {
  const quantity = parseOrderQuantity(quantityText);
  const stop = parseInitialStop(initialStopText);
  if (quantity === null || !stop.ok) return null;
  return { quantity, initialStopPrice: stop.price };
}

// ─── Tick normalization ───────────────────────────────────────

/**
 * Decimal places implied by a tick size.
 *
 * Used by `roundPriceToTick` below to erase binary FP residue, and EXPORTED for
 * the Replay page's price-axis format, which needs the same count to decide how
 * many decimals a price of this instrument is written with. One algorithm, two
 * consumers — a second decimal-count rule elsewhere could disagree with this one.
 *
 * Sharing the decimal count is NOT sharing tick snapping: display precision and
 * the tick lattice are related but distinct concerns, and only `roundPriceToTick`
 * moves a price onto the lattice.
 */
export function tickDecimals(tickSize: number): number {
  const text = String(tickSize);
  if (text.includes('e') || text.includes('E')) return 12;
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : Math.min(text.length - dot - 1, 12);
}

/**
 * Nearest valid tick for an arbitrary clicked chart price.
 *
 * The released canonical convention is `backtestSession.isTickAligned`:
 * `price / tickSize` must be a safe integer. This helper produces exactly such a
 * price, and rounds away binary residue so a clicked 19999.999999999996 becomes
 * 20000 rather than a value whose text no longer parses back to itself.
 *
 * Returns null for a non-finite price, a non-positive or non-finite tick size,
 * an out-of-range tick count, or a non-positive result — a price must be > 0.
 * The tick size itself comes from the released futures instrument authority at
 * the composition boundary; no instrument table is duplicated here.
 */
export function roundPriceToTick(price: number, tickSize: number): number | null {
  if (!Number.isFinite(price) || !Number.isFinite(tickSize) || tickSize <= 0) return null;
  const ticks = Math.round(price / tickSize);
  if (!Number.isSafeInteger(ticks)) return null;
  const rounded = Number((ticks * tickSize).toFixed(tickDecimals(tickSize)));
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}

// ─── Step Backward coarse enablement bound ────────────────────

/**
 * COARSE BOUND ONLY — not target selection.
 *
 * This deliberately performs no previous-bar search; doing so here would create
 * a second step-back algorithm alongside `replayStepBack.ts`. It answers only
 * "could a previous bar plausibly exist, and is the runtime in a state that
 * accepts navigation at all?".
 *
 * A press that passes this bound may still receive a deterministic runtime
 * no-op at the true boundary. That is the frozen, accepted behaviour.
 */
export function isStepBackEnabled(snapshot: ReplaySnapshot, safetyBlocked: boolean): boolean {
  if (safetyBlocked || snapshot.loading || snapshot.importing || snapshot.canonicalBarrier !== null) return false;
  if (!snapshot.availability.available) return false;
  const observedFirstUtcMs = snapshot.availability.observedFirstUtcMs;
  if (observedFirstUtcMs === undefined) return false;
  // At or below the first available bar's close the current bar can only be the
  // first one, which has no predecessor.
  return snapshot.nowUtcMs > observedFirstUtcMs + MINUTE_MS;
}
