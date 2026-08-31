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
import { projectBacktestSession, sameSessionSeries, workingPendingOrders } from './backtestSession.js';
import { workingPendingOrdersAt } from './pendingOrder.js';
import { projectProtectiveOrdersAt, workingProtectiveOrders } from './protectiveOrder.js';
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type { BacktestSession } from '@apptypes/backtestSession.js';
import type { ProjectedPendingOrder } from '@apptypes/pendingOrder.js';
import type { ProjectedProtectiveOrder, ProtectiveOrderType } from '@apptypes/protectiveOrder.js';
import type { ReplaySnapshot, ReplayTimeframe } from '@apptypes/replay.js';

/**
 * The cursor that means "the whole canonical history", matching the convention
 * `workingPendingOrders` and the command boundary already use. A plain literal
 * rather than a shared export, so this pure module keeps depending on
 * `backtestSession` for behaviour only and adds nothing to its public surface.
 */
const FULL_HISTORY_CURSOR_UTC_MS = Number.MAX_SAFE_INTEGER;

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

export function parseAutoBracketTicks(
  stopLossTicksText: string, takeProfitTicksText: string,
): { stopLossTicks: number; takeProfitTicks: number } | null {
  const parse = (text: string): number | null => {
    if (!/^[0-9]+$/.test(text)) return null;
    const value = Number(text);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const stopLossTicks = parse(stopLossTicksText);
  const takeProfitTicks = parse(takeProfitTicksText);
  return stopLossTicks === null || takeProfitTicks === null
    ? null : { stopLossTicks, takeProfitTicks };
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

// ─── Pending-order eligibility (B2e-d) ────────────────────────
//
// Kept DELIBERATELY APART from `resolveOverlayEligibility` and
// `isTradingMutationDisabled`. Those two answer "is the chart overlay derivable"
// and "is a MARKET mutation allowed"; neither can answer a pending-order
// question, because a pending order adds two authorities they know nothing
// about — the durable certification frontier and the full-history working set —
// and widening either would silently change what a released surface disables.
//
// Nothing here is stored. Every value is derived per render from the durable
// session plus the runtime snapshot, so no second pending-order state exists.

/**
 * The NO-LOOKAHEAD SPLIT, and the reason there are two helpers below.
 *
 * `workingPendingOrders` reads the FULL canonical history, so it sees an order
 * created ahead of the cursor. That is the correct authority for whether a
 * MUTATION is legal — the repository will reject a second create or a market
 * entry against an order it cannot see — and the wrong authority for DISPLAY,
 * because rendering an order the cursor has not reached yet would leak future
 * simulated history onto the chart.
 *
 * So: commands branch on the full history, and the line, the chip and the price
 * all come from the cursor-gated projection. An order that exists only in the
 * cursor's future therefore blocks mutations while showing nothing at all — a
 * state the released `rewound` UX already covers, and the reason no
 * future-order copy is introduced anywhere.
 */
export function hasDurableWorkingPendingOrder(session: Pick<BacktestSession, 'orderEvents'> | null): boolean {
  return session !== null && workingPendingOrders(session).length > 0;
}

/** The single full-history working order, or null. At most one can ever exist. */
export function durableWorkingPendingOrder(
  session: Pick<BacktestSession, 'orderEvents'> | null,
): ProjectedPendingOrder | null {
  if (session === null) return null;
  const working = workingPendingOrders(session);
  return working.length === 1 ? working[0] : null;
}

/**
 * The order working AT THE CURSOR — the only pending state any pixel may show.
 *
 * This is a HISTORICAL view, not a live one: after a rewind to `R` with
 * `C <= R < T`, the order was genuinely working at `R`, so the line is drawn
 * even though the durable order is already terminal. Cancel is not offered
 * there, and that separation is enforced by `canCancelPendingOrder` below
 * rather than by hiding the truth about the cursor's own instant.
 */
export function visibleWorkingPendingOrder(
  session: Pick<BacktestSession, 'orderEvents'> | null,
  cursorUtcMs: number,
): ProjectedPendingOrder | null {
  if (session === null) return null;
  const working = workingPendingOrdersAt(session.orderEvents, cursorUtcMs);
  return working.length === 1 ? working[0] : null;
}

/**
 * The DETAILED chip's gate: a cursor-visible order that IS the durable one.
 *
 * Both halves are required. Cursor-visible alone would show a chip for a
 * historical order that has since filled; durable alone would show one for an
 * order created in the cursor's future, which is exactly the lookahead the
 * split above exists to prevent.
 */
export function chipPendingOrder(
  session: Pick<BacktestSession, 'orderEvents'> | null,
  cursorUtcMs: number,
): ProjectedPendingOrder | null {
  const visible = visibleWorkingPendingOrder(session, cursorUtcMs);
  const durable = durableWorkingPendingOrder(session);
  return visible !== null && durable !== null && visible.orderId === durable.orderId ? visible : null;
}

/**
 * The state every pending-order gate reads. Structurally typed so the real
 * `ReplaySessionsState` satisfies it without this pure module importing hooks.
 */
export interface PendingOrderGateState {
  pending: boolean;
  safetyBlocked: boolean;
  activeSession: BacktestSession | null;
  projection: { rewound: boolean } | null;
}

/**
 * Everything BOTH pending-order commands require, and nothing either one owns
 * alone: a current active session on the snapshot's own series, a settled
 * runtime, no in-flight command, and a cursor that is not rewound.
 */
function pendingCommandReady(state: PendingOrderGateState, snapshot: ReplaySnapshot): boolean {
  const session = state.activeSession;
  return !state.pending
    && !state.safetyBlocked
    && session !== null
    && session.status === 'active'
    && sameSessionSeries(session.series, snapshot.series)
    && state.projection?.rewound !== true
    && snapshot.canonicalBarrier === null
    && !snapshot.loading
    && !snapshot.importing
    && snapshot.error === null;
}

/**
 * Whether a NEW pending order may be placed at the current cursor.
 *
 * The two conditions the released trading gates cannot express are the last
 * two: the cursor must be at or beyond the durable certification frontier —
 * placing behind it would backdate a working condition into history already
 * resolved without it — and the FULL history must hold neither an open position
 * nor another working order. Both mirror `appendPendingOrderCreated` exactly;
 * the repository stays the authority and simply is not asked a question already
 * known to fail.
 */
export function canPlacePendingOrder(
  state: PendingOrderGateState, snapshot: ReplaySnapshot,
): boolean {
  if (!pendingCommandReady(state, snapshot)) return false;
  const session = state.activeSession!;
  if (snapshot.nowUtcMs < session.conditionalOrderFrontierUtcMs) return false;
  if (projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate !== null) return false;
  return !hasDurableWorkingPendingOrder(session);
}

/**
 * Whether the CURRENT working order may be cancelled.
 *
 * The order must exist in the durable full history AND be visible at the
 * cursor, so a user can never cancel something the chart is not showing them —
 * including an order created in the cursor's future, and including a historical
 * line left over after a rewind past a terminal event.
 */
export function canCancelPendingOrder(
  state: PendingOrderGateState, snapshot: ReplaySnapshot,
): boolean {
  if (!pendingCommandReady(state, snapshot)) return false;
  return chipPendingOrder(state.activeSession, snapshot.nowUtcMs) !== null;
}

/**
 * B2e-e — whether the CURRENT working order's PRICE may be edited by dragging.
 *
 * ── THE THREE HALVES, AND WHY EACH IS REQUIRED ─────────────────
 * `pendingCommandReady`      the same readiness both released pending commands
 *                            demand: active session, this contract, settled
 *                            runtime, no in-flight command, not rewound.
 * `chipPendingOrder`         the durable working order must ALSO be visible at
 *                            the cursor. A historical line left standing after a
 *                            rewind past a terminal event is a truthful drawing
 *                            of the past and is never editable; an order created
 *                            in the cursor's FUTURE draws nothing at all, so
 *                            there is no line to grab and no edit target.
 * `E >= F`                   see below.
 *
 * ── WHY THE FRONTIER TEST IS `>=` AND NOT `===` ────────────────
 * The atomic transform accepts only `E === F`, which makes it tempting to
 * require equality here too. That would be WRONG. `E > F` is exactly the state
 * the controller CERTIFIES — it scans `(F, E]`, raises the frontier, then
 * re-decides — and it is the ordinary state during and after playback, so
 * demanding equality would make the common case silently undraggable. The one
 * state no certification can rescue is `E < F`: the edit instant sits behind
 * history already resolved without it, and the frontier only ever moves
 * forward. That, and only that, is blocked here.
 */
export function canEditPendingOrderPrice(
  state: PendingOrderGateState, snapshot: ReplaySnapshot,
): boolean {
  if (!pendingCommandReady(state, snapshot)) return false;
  if (chipPendingOrder(state.activeSession, snapshot.nowUtcMs) === null) return false;
  return snapshot.nowUtcMs >= state.activeSession!.conditionalOrderFrontierUtcMs;
}

/**
 * Whether a MARKET mutation must be withheld because a pending order works.
 *
 * FULL-HISTORY authority on purpose: `appendBacktestAction` rejects any Entry
 * while an order works anywhere in the history, and `completeSession` rejects
 * completion the same way — both as `invalid_*`, which the controller treats as
 * a hard failure and which would therefore SAFETY-BLOCK the session for what is
 * an ordinary, recoverable user mistake. Exit is deliberately absent: reducing
 * an existing position is legal with an order working.
 */
export function isPendingOrderBlockingMarketAction(session: BacktestSession | null): boolean {
  return hasDurableWorkingPendingOrder(session);
}

// ─── Protective-order product gates ────────────────────────────────────

export function visibleWorkingProtectiveOrders(
  session: Pick<BacktestSession, 'protectionEvents'> | null,
  cursorUtcMs: number,
): readonly ProjectedProtectiveOrder[] {
  if (session === null) return [];
  const projected = projectProtectiveOrdersAt(session.protectionEvents, cursorUtcMs);
  return projected.ok ? projected.working : [];
}

/** Cursor-visible protection intersected with full-history mutation authority. */
export function chipProtectiveOrders(
  session: Pick<BacktestSession, 'protectionEvents'> | null,
  cursorUtcMs: number,
): readonly ProjectedProtectiveOrder[] {
  if (session === null) return [];
  const durableIds = new Set(workingProtectiveOrders(session.protectionEvents)
    .map((order) => order.protectiveOrderId));
  return visibleWorkingProtectiveOrders(session, cursorUtcMs)
    .filter((order) => durableIds.has(order.protectiveOrderId));
}

function protectiveCommandReady(state: PendingOrderGateState, snapshot: ReplaySnapshot): boolean {
  if (!pendingCommandReady(state, snapshot) || snapshot.bars.length === 0) return false;
  const session = state.activeSession!;
  if (snapshot.nowUtcMs < session.conditionalOrderFrontierUtcMs) return false;
  return projectBacktestSession(session, snapshot.nowUtcMs).openAggregate !== null;
}

/** Frozen Long/Short, strict-reference and sibling-ordering placement rule. */
export function canPlaceProtectiveOrder(
  state: PendingOrderGateState,
  snapshot: ReplaySnapshot,
  type: ProtectiveOrderType,
  price: number,
  capturedReferencePrice: number | null,
): boolean {
  if (!protectiveCommandReady(state, snapshot)
    || !Number.isFinite(price) || price <= 0
    || capturedReferencePrice === null || !Number.isFinite(capturedReferencePrice)
    || capturedReferencePrice <= 0) return false;
  const session = state.activeSession!;
  const open = projectBacktestSession(session, snapshot.nowUtcMs).openAggregate;
  if (open === null) return false;
  const working = workingProtectiveOrders(session.protectionEvents);
  if (working.some((order) => order.type === type)) return false;
  const referenceValid = open.side === 'long'
    ? (type === 'stop_loss' ? price < capturedReferencePrice : price > capturedReferencePrice)
    : (type === 'stop_loss' ? price > capturedReferencePrice : price < capturedReferencePrice);
  if (!referenceValid) return false;
  const sibling = working.find((order) => order.type !== type);
  if (sibling === undefined) return true;
  return open.side === 'long'
    ? (type === 'stop_loss' ? price < sibling.price : sibling.price < price)
    : (type === 'stop_loss' ? sibling.price < price : price < sibling.price);
}

export function canCancelProtectiveOrder(
  state: PendingOrderGateState,
  snapshot: ReplaySnapshot,
  intendedProtectiveOrderId: string,
): boolean {
  return snapshot.bars.length > 0 && pendingCommandReady(state, snapshot)
    && chipProtectiveOrders(state.activeSession, snapshot.nowUtcMs)
      .some((order) => order.protectiveOrderId === intendedProtectiveOrderId);
}

/** Exact durable-current and cursor-visible authority for protective dragging. */
export function canEditProtectiveOrderPrice(
  state: PendingOrderGateState,
  snapshot: ReplaySnapshot,
  intendedProtectiveOrderId: string,
): boolean {
  if (snapshot.bars.length === 0 || !pendingCommandReady(state, snapshot)) return false;
  const session = state.activeSession!;
  if (snapshot.nowUtcMs < session.conditionalOrderFrontierUtcMs) return false;
  if (projectBacktestSession(session, snapshot.nowUtcMs).openAggregate === null) return false;
  return chipProtectiveOrders(session, snapshot.nowUtcMs)
      .some((order) => order.protectiveOrderId === intendedProtectiveOrderId);
}

/** Advisory drag-preview validation; the domain transform remains authoritative. */
export function isValidProtectiveReplacementPrice(
  state: PendingOrderGateState,
  snapshot: ReplaySnapshot,
  intendedProtectiveOrderId: string,
  price: number,
  capturedReferencePrice: number | null,
): boolean {
  if (!canEditProtectiveOrderPrice(state, snapshot, intendedProtectiveOrderId)
    || !Number.isFinite(price) || price <= 0
    || capturedReferencePrice === null || !Number.isFinite(capturedReferencePrice)
    || capturedReferencePrice <= 0) return false;
  const session = state.activeSession!;
  const open = projectBacktestSession(session, FULL_HISTORY_CURSOR_UTC_MS).openAggregate;
  const working = workingProtectiveOrders(session.protectionEvents);
  const target = working.find((order) => order.protectiveOrderId === intendedProtectiveOrderId);
  if (open === null || target === undefined || target.tradeId !== open.tradeId) return false;
  const referenceValid = open.side === 'long'
    ? (target.type === 'stop_loss' ? price < capturedReferencePrice : price > capturedReferencePrice)
    : (target.type === 'stop_loss' ? price > capturedReferencePrice : price < capturedReferencePrice);
  if (!referenceValid) return false;
  const siblings = working.filter((order) => order.protectiveOrderId !== intendedProtectiveOrderId);
  if (siblings.length > 1) return false;
  const sibling = siblings[0];
  if (sibling === undefined) return true;
  return open.side === 'long'
    ? (target.type === 'stop_loss' ? price < sibling.price : sibling.price < price)
    : (target.type === 'stop_loss' ? sibling.price < price : price < sibling.price);
}

/** Full-history Scale-In fence; protection is never auto-cancelled by Entry. */
export function isProtectiveOrderBlockingScaleIn(session: BacktestSession | null): boolean {
  return session !== null && workingProtectiveOrders(session.protectionEvents).length > 0;
}
