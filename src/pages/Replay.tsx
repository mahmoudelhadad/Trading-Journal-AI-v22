import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Card } from '@components/ui/Card.js';
import { HistoricalImportPanel, ReplayChart, ReplayTimeReadout, ReplayTradingPanel } from '@components/replay/index.js';
import { ReplayWorkspace } from '@components/replay/ReplayWorkspace.js';
import { ReplayQuickTrade } from '@components/replay/ReplayQuickTrade.js';
import { focusChartSettingsGear, ReplaySettings } from '@components/replay/ReplaySettings.js';
import { ReplayChartSettingsModal } from '@components/replay/ReplayChartSettingsModal.js';
import { ReplayContextMenu } from '@components/replay/ReplayContextMenu.js';
import { ReplayToolbar } from '@components/replay/ReplayToolbar.js';
import { ReplaySecondaryControls } from '@components/replay/ReplaySecondaryControls.js';
import {
  deriveReplayOverlay, derivePendingOrderLine, deriveProtectiveOrderLines, resolveOverlayEligibility,
} from '@calculations/replayOverlay.js';
import { resolveReplayCandleAppearance } from '@calculations/replayAppearance.js';
import {
  formatReplaySeriesTitle, resolveReplayScaleDisplay,
} from '@calculations/replayScaleDisplay.js';
import { resolveReplayCanvas } from '@calculations/replayCanvas.js';
import {
  resolveReplayStatusOhlc, resolveReplayStatusOhlcVisible,
} from '@calculations/replayStatusLine.js';
import {
  canCancelPendingOrder, canEditPendingOrderPrice, canEditProtectiveOrderPrice,
  canPlacePendingOrder, canPlaceProtectiveOrder,
  chipPendingOrder, chipProtectiveOrders,
  isStepBackEnabled, isValidProtectiveReplacementPrice, lastRevealedClose,
  roundPriceToTick, selectBarTargetCursor, tickDecimals,
} from '@calculations/replayWorkspace.js';
import { useReplayWorkspace, type ResolvedNavTransition } from '@hooks/useReplayWorkspace.js';
import type { PriceFormatCustom } from 'lightweight-charts';
import { getFuturesInstrument } from '@constants/futuresInstruments.js';
import { normalizeExpiry } from '@services/ninjaTraderHistoricalAdapter.js';
import { COLORS as C } from '@constants/lists.js';
import type { HistoricalRoot } from '@apptypes/marketData.js';
import type { ReplayImportRequest, ReplayImportResult, ReplaySnapshot, ReplaySpeed, ReplayTimeframe } from '@apptypes/replay.js';
import type { ReplaySessionsState } from '@hooks/useReplaySessions.js';
import type { AppSettings } from '@hooks/useSettings.js';

export interface ReplayPageProps {
  snapshot: ReplaySnapshot;
  actions: {
    selectSeries(series: { root: HistoricalRoot; expiryYear: number; expiryMonth: number; timeframe: '1m' }): void;
    setTimeframe(timeframe: ReplayTimeframe): boolean; setSpeed(speed: ReplaySpeed): void;
    play(): void; pause(): void;
    /**
     * B2d Phase 7A — the runtime's navigation OUTCOME contract. Each of these
     * reports whether the requested navigation was applied and published, which
     * is what lets this page record history on success instead of on intent. It
     * never means storage is healthy, execution is allowed or a session is
     * mutable; those authorities are unchanged and live elsewhere.
     */
    goTo(utcMs: number): Promise<boolean>;
    stepForward(): Promise<boolean>;
    /** Released Phase-2 navigation authority; the page never computes its target. */
    stepBackward(): Promise<boolean>;
    importNinjaTrader(request: ReplayImportRequest): Promise<ReplayImportResult>;
  };
  sessions: ReplaySessionsState;
  /**
   * Replay UX Refresh UX-4 — the application settings, and their updater.
   *
   * The page resolves the candle appearance and (UX-5B) the scale display out of
   * this, and passes the whole updater down to both settings surfaces. It does
   * NOT call
   * `useSettings()`: `App.jsx` already owns that hook, and a second instance
   * would be a second copy of one singleton's state.
   */
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

/**
 * Application-level Focus layer. Never the browser Fullscreen API.
 *
 * B2d Phase 9A — STACKING OWNERSHIP. The released app header is
 * `position: sticky; z-index: 100`, so the previous value of 10 let the header
 * paint over the focused layer: it covered the top of the chart and the entire
 * Quick Trade bar, making those controls unclickable while focused.
 *
 * 110 is the smallest value that clears the header while staying BELOW every
 * released overlay that must remain reachable from Focus — the account menu
 * (200), Modal (300) and ConfirmDialog (400). Focus owns its stacking locally;
 * no global stacking value is changed.
 */
export const FOCUS_LAYER_Z_INDEX = 110;

const FOCUS_LAYER = {
  position: 'fixed', inset: 0, zIndex: FOCUS_LAYER_Z_INDEX, background: C.bg,
  overflow: 'hidden', padding: 12, display: 'flex', flexDirection: 'column', gap: 8,
} as const;

/**
 * UX-4R — the chart card becomes a COLUMN: the chart region, then the status row.
 *
 * Only Focus needs this spelled out. In normal flow the two stack by themselves
 * and the card grows to fit; in Focus the card is height-constrained, so the
 * region has to be the part that flexes and the status row the part that keeps
 * its intrinsic height. `minHeight: 0` is what lets the region actually shrink
 * inside that column instead of overflowing it.
 */
const FOCUS_CHART_CARD = {
  height: '100%', marginBottom: 0, display: 'flex', flexDirection: 'column' as const,
};
const FOCUS_CHART_REGION = { position: 'relative' as const, flex: '1 1 auto', minHeight: 0 };
const NORMAL_CHART_REGION = { position: 'relative' as const };

/**
 * UX-4R — THE CHART STATUS ROW.
 *
 * A compact line under the chart surface, below the time scale, carrying values
 * that describe the chart without sitting on it. Today it holds exactly one
 * thing, the Replay time; it is a row rather than a wrapper around that one
 * label because status is what this strip is FOR, and the next chart-level value
 * belongs here rather than back on top of the candles.
 *
 * Right-aligned, so the label sits under the chart's right edge — visually
 * beneath the scale corner the gear now occupies, with the price scale between
 * them. That alignment needs no measurement: the row spans the card, and the
 * chart's right edge is the card's right edge.
 */
const CHART_STATUS_ROW = {
  display: 'flex', justifyContent: 'flex-end', alignItems: 'center',
  padding: '3px 8px 5px', flexShrink: 0,
  // UX-5C-b — the row now carries two groups, so it wraps rather than crushing
  // either. A gap and `wrap` only; no breakpoint, no `matchMedia` and no
  // viewport listener, exactly as the settings dialog's rail does it.
  flexWrap: 'wrap', gap: '2px 12px',
} as const;

/**
 * UX-5C-b — the OHLC group, pushed to the row's left edge.
 *
 * `marginRight: auto` rather than switching the row to `space-between`, and the
 * difference matters: with the group hidden the row has ONE child again, and
 * `space-between` would left-align the Replay time — silently relocating a
 * released element on a toggle. An auto margin on the group moves only the
 * group, so turning OHLC off restores exactly the released right-aligned row.
 */
const CHART_STATUS_OHLC = {
  display: 'flex', alignItems: 'center', gap: 10, marginRight: 'auto',
  minWidth: 0, flexWrap: 'wrap',
} as const;

/** One `O 4194.25` pair: a dim key against the readable value it names. */
const CHART_STATUS_PAIR = { display: 'inline-flex', gap: 4, whiteSpace: 'nowrap' } as const;
const CHART_STATUS_KEY = { color: C.dim, fontSize: 10 } as const;
const CHART_STATUS_VALUE = { color: C.text, fontSize: 10, fontVariantNumeric: 'tabular-nums' } as const;

export function ReplayPage({ snapshot, actions, sessions, settings, onUpdateSettings }: ReplayPageProps) {
  const selectSeries = (root: HistoricalRoot, expiryText: string) => {
    const expiry = normalizeExpiry(expiryText);
    if (expiry !== null) actions.selectSeries({ root, ...expiry, timeframe: '1m' });
  };
  /*
   * B2d Phase 3 — the chart overlay composition boundary.
   *
   * The page supplies the two real inputs (the active session and the runtime
   * snapshot) and nothing else: eligibility, marker classification, anchors and
   * the basis/stop values are all derived by `@calculations/replayOverlay.js`, so
   * no overlay rule is restated in React and markers can never disagree with
   * lines about readiness.
   */
  const renderedBarTimes = useMemo(() => new Set(snapshot.bars.map((bar) => bar.t)), [snapshot.bars]);
  const eligibility = useMemo(
    () => resolveOverlayEligibility(sessions.activeSession, snapshot), [sessions.activeSession, snapshot]);
  const overlay = useMemo(
    () => deriveReplayOverlay(eligibility, sessions.projection, snapshot.timeframe, renderedBarTimes),
    [eligibility, sessions.projection, snapshot.timeframe, renderedBarTimes]);
  /*
   * B2e-d — the pending-order composition boundary, and the NO-LOOKAHEAD SPLIT.
   *
   * Three derived values, three different authorities, none of them stored:
   *
   *   pendingLine     CURSOR-GATED. The one thing the chart may draw. It shares
   *                   the overlay's eligibility, so a series mismatch, a load, an
   *                   import barrier or a session switch removes it for free.
   *   pendingChip     CURSOR-GATED *and* durable. The detailed read-out, which
   *                   must never describe an order the cursor has not reached.
   *   placement /     FULL-HISTORY command authority, including the durable
   *   cancellation    certification frontier. An order created ahead of the
   *                   cursor blocks placement while showing nothing at all.
   *
   * Every one is recomputed per render from the durable session plus the runtime
   * snapshot; there is no second pending-order state anywhere.
   */
  const pendingLine = useMemo(
    () => derivePendingOrderLine(eligibility, sessions.activeSession, snapshot.nowUtcMs),
    [eligibility, sessions.activeSession, snapshot.nowUtcMs]);
  const pendingChip = useMemo(
    () => chipPendingOrder(sessions.activeSession, snapshot.nowUtcMs),
    [sessions.activeSession, snapshot.nowUtcMs]);
  const pendingPlacementEnabled = canPlacePendingOrder(sessions, snapshot);
  const pendingCancelEnabled = canCancelPendingOrder(sessions, snapshot);
  const protectiveLines = useMemo(
    () => deriveProtectiveOrderLines(eligibility, sessions.activeSession, snapshot.nowUtcMs),
    [eligibility, sessions.activeSession, snapshot.nowUtcMs]);
  const protectiveChips = useMemo(
    () => eligibility.eligible ? chipProtectiveOrders(sessions.activeSession, snapshot.nowUtcMs) : [],
    [eligibility.eligible, sessions.activeSession, snapshot.nowUtcMs]);
  const protectiveDragEnabledIds = useMemo(() => protectiveChips
    .filter((order) => canEditProtectiveOrderPrice(sessions, snapshot, order.protectiveOrderId))
    .map((order) => order.protectiveOrderId), [protectiveChips, sessions, snapshot]);
  /*
   * B2e-e — the PRICE-EDIT authority, and the fourth distinct question.
   *
   * It is deliberately not `pendingCancelEnabled`: cancel and edit share the
   * cursor-visible-AND-durable requirement, but an edit is also a PLACEMENT, so
   * it additionally refuses a cursor behind the durable certification frontier.
   * It is equally not the placement gate, which requires that NO order works.
   * Recomputed per render like the other three; nothing is stored.
   */
  const pendingEditEnabled = canEditPendingOrderPrice(sessions, snapshot);
  /*
   * The COMMIT boundary for a completed drag.
   *
   * The chart hands back the order it started the drag on and an already
   * tick-normalized candidate; the page contributes nothing but the call. Every
   * durable decision — the semantic edit cursor, the revision, the replacement
   * order's identity, forward certification and every retry — belongs to the
   * controller, which re-reads durable truth before deciding anything.
   */
  const commitPendingPrice = useCallback((orderId: string, price: number) => {
    void sessions.replacePendingOrderPrice(orderId, price);
  }, [sessions]);
  const commitProtectivePrice = useCallback((protectiveOrderId: string, price: number) => {
    void sessions.replaceProtectiveOrderPrice?.(protectiveOrderId, price);
  }, [sessions]);
  // B2d Phase 4 — one shared Order Quantity / Initial Stop for the whole
  // workspace. Transient UI text: nothing here is parsed, executed or persisted.
  const workspace = useReplayWorkspace();
  /*
   * B2d Phase 6B — NAVIGATION Undo / Redo.
   *
   * Two action surfaces exist, and the distinction is load-bearing:
   *   `actions`     RAW released runtime actions.
   *   `navActions`  the same interface, wrapped so a USER navigation records the
   *                 state being left behind — see the Phase-7A note below for
   *                 exactly when.
   * Undo and Redo apply their resolved target through the RAW actions, so
   * replaying history can never append to it. Only a cursor and a display
   * timeframe are ever recorded, so no execution, action, trade or session state
   * can structurally enter the stack.
   *
   * B2d Phase 7A — RECORD ON SUCCESS, CONSUME ON SUCCESS.
   *
   * The pre-command state is still what gets recorded; what changed is WHEN.
   * Every wrapper captures the state being left behind, issues the raw command,
   * and records that captured value only once the runtime reports the
   * navigation actually applied. A Step Forward at the end of the data, a Go To
   * onto unavailable history and a rejected timeframe change therefore leave no
   * frame behind, and no bar or boundary rule is restated here to know that.
   */
  const recordNavState = workspace.recordNavState;
  const readNavGeneration = workspace.readNavGeneration;
  const commitNavTransition = workspace.commitNavTransition;
  const clearNavHistory = workspace.clearNavHistory;
  const [applyingHistory, setApplyingHistory] = useState(false);
  const applyingRef = useRef(false);          // serializes history application
  const prePlayCaptured = useRef(false);
  const currentNavState = useCallback(
    () => ({ cursorUtcMs: snapshot.nowUtcMs, displayTimeframe: snapshot.timeframe }),
    [snapshot.nowUtcMs, snapshot.timeframe]);

  // One pre-play checkpoint per explicit playback run; frames are never history.
  useEffect(() => { if (snapshot.playState !== 'playing') prePlayCaptured.current = false; },
    [snapshot.playState]);

  /**
   * Runs one asynchronous navigation command and records the state it moved
   * away from, but only if it moved. The generation captured up front is what
   * stops a slow success from re-seeding history into a navigation context that
   * was legitimately cleared while the command was in flight.
   */
  const recordOnSuccess = async (command: () => Promise<boolean>): Promise<boolean> => {
    const previous = currentNavState();       // PRE-command: never the state it lands on
    const generation = readNavGeneration();
    const applied = await command();
    if (applied) recordNavState(previous, generation);
    return applied;
  };

  const navActions: ReplayPageProps['actions'] = {
    ...actions,                               // pause, speed and the rest stay raw
    goTo: (utcMs: number) => utcMs === snapshot.nowUtcMs
      ? actions.goTo(utcMs)                   // known no-op adds nothing
      : recordOnSuccess(() => actions.goTo(utcMs)),
    stepForward: () => recordOnSuccess(() => actions.stepForward()),
    stepBackward: () => recordOnSuccess(() => actions.stepBackward()),
    setTimeframe: (timeframe: ReplayTimeframe) => {
      if (timeframe === snapshot.timeframe) return actions.setTimeframe(timeframe);
      const previous = currentNavState();
      const applied = actions.setTimeframe(timeframe);
      if (applied) recordNavState(previous);  // synchronous: no in-flight window to guard
      return applied;
    },
    play: () => {
      if (snapshot.playState !== 'playing' && !prePlayCaptured.current) {
        recordNavState(currentNavState());
        prePlayCaptured.current = true;       // a duplicate Play in the same run adds nothing
      }
      actions.play();
    },
  };

  /*
   * B2d Phase 7A — the history TRANSACTION.
   *
   * A resolved transition is applied through the RAW actions first and consumed
   * only if the whole target actually landed. A failed application therefore
   * leaves that Undo (or Redo) exactly where it was, instead of spending a frame
   * on navigation that never happened.
   *
   * Atomicity across the two-command cross-timeframe case is explicit: the
   * display timeframe is restored when the cursor half fails, so the workspace
   * navigation state that history still describes is the one the user is
   * actually left in. The restore is skipped when the navigation context has
   * since changed — the history it belonged to has already been cleared, and
   * re-imposing a previous context's timeframe would be the stale write this
   * phase exists to prevent.
   */
  const applyNavTransition = async (resolved: ResolvedNavTransition) => {
    setApplyingHistory(true);
    try {
      const target = resolved.transition.state;
      const generation = readNavGeneration();
      const previousTimeframe = snapshot.timeframe;
      // Timeframe first, and only when it actually differs, so the smallest
      // truthful command sequence reaches the released runtime.
      if (target.displayTimeframe !== previousTimeframe
        && !actions.setTimeframe(target.displayTimeframe)) return;   // nothing applied, nothing consumed
      if (!await actions.goTo(target.cursorUtcMs)) {
        if (target.displayTimeframe !== previousTimeframe && readNavGeneration() === generation) {
          actions.setTimeframe(previousTimeframe);   // raw: a restore is not a navigation
        }
        return;
      }
      commitNavTransition(resolved);          // stale descriptors are a no-op
    } finally {
      applyingRef.current = false;            // the guard always releases
      setApplyingHistory(false);
    }
  };
  const runHistory = (resolve: () => ResolvedNavTransition | null) => {
    if (applyingRef.current) return;          // a pending apply owns the stack
    applyingRef.current = true;
    const resolved = resolve();
    if (resolved === null) { applyingRef.current = false; return; }
    // The runtime owns every user-visible navigation error; an unexpected
    // rejection must still not escape as an unhandled promise.
    void applyNavTransition(resolved).catch(() => {});
  };
  const undoNavigation = () => runHistory(() => workspace.resolveUndoNavigation(currentNavState()));
  const redoNavigation = () => runHistory(() => workspace.resolveRedoNavigation(currentNavState()));

  /*
   * History belongs to ONE replay navigation context. A different active session
   * (including none — which is also how the released controller expresses an
   * owner change: it bumps its owner generation and nulls the active session), a
   * different futures series contract, or an import replacing the market data
   * all invalidate it. A display-timeframe change does NOT: that is itself an
   * undoable navigation. Focus, dock/float, drag and form edits do not either.
   */
  const activeSessionId = sessions.activeSession?.sessionId ?? null;
  const seriesKey = `${snapshot.series.root}:${snapshot.series.expiryYear}:`
    + `${snapshot.series.expiryMonth}:${snapshot.series.timeframe}`;
  useEffect(() => { clearNavHistory(); }, [clearNavHistory, activeSessionId, seriesKey]);
  /*
   * B2e-e — the DRAG OWNER the chart freezes a pending-price drag against.
   *
   * The chart cannot see a session or a series, and an order id is unique only
   * WITHIN a session: two sessions may legitimately hold an order with the same
   * id, so an id-only drag identity could survive a session switch and commit
   * into the wrong session. This is the smallest stable thing that says which
   * session, on which contract, the line being dragged belongs to. It is
   * composed from the same two authorities the navigation context above uses,
   * and it is never derived from an order.
   */
  const pendingOwnerKey = activeSessionId === null ? null : `${activeSessionId}|${seriesKey}`;
  useEffect(() => { if (snapshot.importing) clearNavHistory(); }, [clearNavHistory, snapshot.importing]);
  /*
   * B2d Phase 5 — chart trading surfaces.
   *
   * The page orchestrates; it computes no trading rule of its own. The advisory
   * readout, the tick normalization and the Go-To target all come from pure
   * helpers, the tick size from the released futures instrument authority, and
   * every execution stays inside the released `sessions` command path.
   */
  const advisoryClose = useMemo(() => lastRevealedClose(snapshot.bars), [snapshot.bars]);
  const protectiveCandidateValid = useCallback((protectiveOrderId: string, price: number) =>
    isValidProtectiveReplacementPrice(
      sessions, snapshot, protectiveOrderId, price, advisoryClose,
    ), [advisoryClose, sessions, snapshot]);
  const contextRequest = workspace.contextRequest;
  const closeContextRequest = workspace.closeContextRequest;
  // The menu is anchored to one chart state; a series, timeframe or bar-window
  // change makes its resolved price and bar meaningless, so it closes.
  useEffect(() => { closeContextRequest(); },
    [closeContextRequest, snapshot.series, snapshot.timeframe, snapshot.bars]);
  const contextPriceText = contextRequest?.price === null || contextRequest === null
    ? null
    : String(roundPriceToTick(contextRequest.price, getFuturesInstrument(snapshot.series.root).tickSize)
      ?? contextRequest.price);
  /*
   * The PLACEMENT candidate, normalized onto the instrument's tick lattice by the
   * same released authority `Use … as Initial Stop` uses.
   *
   * The chart's own `coordinateToPrice` remains the price authority — it returns
   * an ABSOLUTE canonical price in every scale mode — and this only moves that
   * answer onto the lattice a valid order price must sit on. It is not a
   * validation: `appendPendingOrderCreated` re-checks alignment, range and
   * finiteness, and stays the authority that can refuse.
   */
  const pendingPlacementPrice = contextRequest === null || contextRequest.price === null
    ? null
    : roundPriceToTick(contextRequest.price, getFuturesInstrument(snapshot.series.root).tickSize);
  const protectivePlacementTypes = pendingPlacementPrice === null || advisoryClose === null
    ? []
    : (['stop_loss', 'take_profit'] as const).filter((type) => canPlaceProtectiveOrder(
      sessions, snapshot, type, pendingPlacementPrice, advisoryClose,
    ));
  const useClickedPriceAsStop = (price: number) => {
    const normalized = roundPriceToTick(price, getFuturesInstrument(snapshot.series.root).tickSize);
    // FORM TEXT ONLY — no action, no repository write, no runtime fill.
    if (normalized !== null) workspace.setInitialStopText(String(normalized));
  };
  const goToClickedBar = (barStartUtcMs: number) => {
    // The same wrapped Go-To the released controls use, so a context-menu jump
    // is undoable like any other navigation.
    void navActions.goTo(selectBarTargetCursor(barStartUtcMs, snapshot.timeframe, snapshot.nowUtcMs));
  };
  /*
   * B2d Phase 6A — workspace controls.
   *
   * Select Bar is navigation only: the chart reports a rendered bar's start, the
   * pure helper turns it into a cursor (already clamped so it can never exceed
   * the current cursor), and the released Go-To action applies it. Step Backward
   * delegates straight to the runtime, which owns the predecessor algorithm.
   * Both go through `navActions`, so each move records the state it navigated
   * away from and is undoable; the history stack is never touched directly here.
   */
  const focusMode = workspace.focusMode;
  /*
   * UX-2A-ii-b2 — the SPATIAL ANCHOR for the floating transport strip.
   *
   * It is the existing relative-position chart wrapper, not a new element: the
   * strip is centred on the chart it drives, and that wrapper already bounds
   * exactly the region containing the chart and its Quick Trade overlay. Adding
   * a wrapper purely to hold a ref would have added a box to the layout for the
   * benefit of a measurement.
   *
   * The page hands the toolbar a REF, never a rect: only the toolbar knows the
   * moment at which measuring is meaningful, and a rect captured during render
   * would already be stale by the time placement happened.
   */
  const chartRegionRef = useRef<HTMLDivElement>(null);
  /*
   * UX-3 fix — LIVE CHART GEOMETRY, and the shortest possible life for it.
   *
   * The chart publishes its right price-scale width; the page holds it only to
   * hand it onward. UX-4R changed WHO reads it and not what it is: the status
   * time left the plot and stopped needing an inset, and the settings corner now
   * uses the same number as the width of the price-scale column it sits in.
   * It is deliberately NOT in the workspace hook,
   * not persisted, not in settings and not in navigation history: it is not a
   * user decision or a session fact, it is what the axis happens to measure
   * right now, and it must be free to change whenever the labels do.
   */
  const [rightScaleWidthPx, setRightScaleWidthPx] = useState(0);
  /*
   * UX-4 — the CHART SETTINGS composition boundary.
   *
   * The page supplies the one real input (the persisted settings) and the
   * resolver derives everything else: validation, per-field fallback and the
   * mapping onto the library's option names all belong to
   * `@calculations/replayAppearance.js`, so no colour rule is restated in React
   * and the chart and the Quick Settings swatches can never disagree about what
   * a malformed stored value resolves to.
   *
   * Memoised on `settings` — the singleton's own `data` identity, which changes
   * only when a setting is actually written. That is what keeps the chart's
   * `applyOptions` effect from firing on unrelated re-renders.
   */
  const appearance = useMemo(() => resolveReplayCandleAppearance(settings), [settings]);
  /*
   * UX-5B — the SCALE DISPLAY composition boundary, built exactly like the
   * appearance one above: the page supplies the persisted settings and the
   * resolver derives validation, per-field fallback and the mapping onto the
   * library's own option names, so no scale rule is restated in React.
   *
   * Memoised on `settings` for the same reason — the singleton's `data` identity
   * changes only when a setting is actually written, which is what keeps the
   * chart's live `applyOptions` effect from firing on unrelated re-renders.
   */
  const scaleDisplay = useMemo(() => resolveReplayScaleDisplay(settings), [settings]);
  /*
   * UX-5C-a — the CANVAS composition boundary, the third built this way.
   *
   * Same shape, same reasons: the page supplies the persisted settings, the
   * resolver owns validation, per-field fallback and the mapping onto `layout` /
   * `grid`, and the memo on `settings` keeps the chart's live `applyOptions`
   * effect from firing on an unrelated re-render.
   *
   * There is no second settings authority anywhere in this chain. This value and
   * the Full Settings Canvas category read the ONE `settings` object the app
   * already threads down, and every edit leaves through the same
   * `onUpdateSettings`.
   */
  const canvas = useMemo(() => resolveReplayCanvas(settings), [settings]);
  /*
   * UX-5C-b — the STATUS LINE composition boundary, the fifth built this way.
   *
   * TWO SEPARATE MEMOS, because the two values change for different reasons. The
   * visibility follows `settings`; the four strings follow the BARS and the
   * loaded root. Combining them would recompute the readout on every unrelated
   * settings write.
   *
   * `snapshot.bars` is the ONE bar authority here, and it is the same array this
   * page hands the chart on the next line down. The runtime has already put it
   * through `revealClosedBars` and the timeframe derivation, so what the status
   * line describes is by construction a bar the user can already see: this page
   * never reaches the runtime's retained buffer, the day cache or storage, and
   * no reveal or higher-timeframe rule is restated here.
   *
   * The tick size comes from the same released futures authority the price-axis
   * format below uses, so the two agree about how a price of this instrument is
   * written without either restating the other's decimals.
   */
  const statusOhlcVisible = useMemo(
    () => resolveReplayStatusOhlcVisible(settings.replayStatusOhlcVisible),
    [settings.replayStatusOhlcVisible]);
  const statusOhlc = useMemo(
    () => resolveReplayStatusOhlc(snapshot.bars, getFuturesInstrument(snapshot.series.root).tickSize),
    [snapshot.bars, snapshot.series.root]);
  /*
   * PRICE-AXIS TICK FORMAT — the fourth composition boundary, and the one that
   * is CORRECTNESS rather than preference.
   *
   * It is derived from the loaded SERIES, not from settings, because the answer
   * is a property of the instrument and not of the user: the library's built-in
   * `minMove` of 0.01 lets a tight visible range compute price-axis marks such as
   * 4194.60, which no quarter-tick futures contract can trade at. There is
   * deliberately no setting, no stored field and no menu row — a user cannot
   * choose a wrong tick size for their own instrument.
   *
   * The tick size comes from the ONE released futures authority the page already
   * uses for `roundPriceToTick`, and the decimal count from the ONE helper that
   * authority's consumer already owns. Nothing about 0.25 is written here or in
   * the chart.
   *
   * STRING REPRESENTATION ONLY, and this is the whole point of the custom format
   * rather than the built-in one. `toFixed` writes a price with the instrument's
   * decimals and leaves its VALUE alone, so a weighted average entry that
   * legitimately falls between ticks — 4193.625 from one fill at 4193.50 and one
   * at 4193.75 — still reads as 4193.63. The built-in format would round it onto
   * the lattice and display a fill price that never happened. `roundPriceToTick`
   * is therefore NOT called here: it answers a different question.
   *
   * Memoised on the root alone, so the chart's live effect fires on a contract
   * change and on nothing else.
   */
  const priceFormat = useMemo((): PriceFormatCustom => {
    const { tickSize } = getFuturesInstrument(snapshot.series.root);
    const decimals = tickDecimals(tickSize);
    return { type: 'custom', minMove: tickSize, formatter: (price: number) => price.toFixed(decimals) };
  }, [snapshot.series.root]);
  /*
   * UX-5B targeted completion — the SERIES TITLE the chart renders.
   *
   * The page is the only place that holds both halves: the resolved preference
   * and the series actually loaded. It turns them into the one string the chart
   * needs, and the empty string is how "off" is expressed — the library renders
   * a symbol label only for a non-empty title, so no second visibility flag
   * reaches the chart and no stale title can survive a series change.
   */
  const seriesTitle = useMemo(
    () => scaleDisplay.reference.symbolNameVisible ? formatReplaySeriesTitle(snapshot.series) : '',
    [scaleDisplay.reference.symbolNameVisible, snapshot.series]);
  /*
   * UX-5B — the Auto COMMAND channel.
   *
   * The chart owns the only reference to the price scale, so it publishes one
   * closure here and the Quick Menu invokes it. A ref rather than state because
   * nothing renders differently when it is filled, and the page hands the menu a
   * stable callback rather than the ref itself — a menu row asks for Auto; it
   * does not get a handle on the chart.
   */
  const autoScaleRef = useRef<(() => void) | null>(null);
  const runAutoScale = useCallback(() => { autoScaleRef.current?.(); }, []);
  /*
   * The settings surface state lives HERE, not in the settings components,
   * because the Focus Escape handler below has to be able to defer to it. One
   * value, one owner. It is transient UI state like the scale width above: not a
   * user decision to persist, not workspace state and not navigation history —
   * which is why it is deliberately not in `useReplayWorkspace`.
   *
   * UX-5A — ONE VALUE, NOT TWO BOOLEANS. Quick Settings and Full Settings are
   * mutually exclusive by product contract, and a pair of booleans would make
   * "never both open" a rule every transition has to remember; a single
   * three-state value makes it unrepresentable. It is also why the Escape guard
   * below needed no new term — `!== 'none'` already means "a settings surface
   * owns this key event", whichever one it is.
   */
  const [chartSettingsSurface, setChartSettingsSurface] =
    useState<'none' | 'quick' | 'full'>('none');
  /*
   * The gear's wrapper. The page holds it because the Full Settings dialog is
   * rendered at PAGE level — it must not live inside the corner cell, whose
   * `z-index` creates a stacking context the dialog's backdrop could not escape,
   * which in normal flow would put it underneath the sticky app header. So the
   * dialog cannot see the gear, and the page returns focus there on its behalf,
   * through the same helper the popover's own Escape uses.
   */
  const chartSettingsGearRef = useRef<HTMLDivElement>(null);
  const closeFullChartSettings = useCallback(() => {
    setChartSettingsSurface('none');
    focusChartSettingsGear(chartSettingsGearRef);
  }, []);
  const closeSelectBar = workspace.closeSelectBar;
  const closeFocusMode = workspace.closeFocusMode;
  const barsEmpty = snapshot.bars.length === 0;
  // The pending selection belongs to one chart context; a series, timeframe,
  // import, error or emptied-chart transition invalidates it.
  useEffect(() => { closeSelectBar(); },
    [closeSelectBar, snapshot.series, snapshot.timeframe, snapshot.importing, snapshot.error, barsEmpty]);
  const selectRenderedBar = (barStartUtcMs: number) => {
    void navActions.goTo(selectBarTargetCursor(barStartUtcMs, snapshot.timeframe, snapshot.nowUtcMs));
    closeSelectBar();                       // one selection, then the mode exits
  };
  // Escape leaves Focus — but a transient surface owns the FIRST Escape, so one
  // that is still open swallows it and Focus survives that key event. UX-4 adds
  // the Chart Settings popover to that set on exactly the released terms: it
  // closes itself, this handler stands down for that one key event, and the next
  // Escape leaves Focus. The context menu's behaviour is unchanged.
  //
  // UX-5A — the Full Settings dialog joins that set through the SAME term, not a
  // new one: `chartSettingsSurface !== 'none'` covers both settings surfaces, and
  // because they cannot both be open there is no three-deep Escape stack to
  // reason about. The guard remains state-based, so it does not depend on which
  // handler the browser happens to call first for one key event.
  useEffect(() => {
    if (!focusMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || contextRequest !== null
        || chartSettingsSurface !== 'none') return;
      closeFocusMode();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [focusMode, contextRequest, chartSettingsSurface, closeFocusMode]);
  /*
   * The element tree below keeps every slot in a STABLE position across a Focus
   * toggle — the header and import card are hidden with style rather than
   * removed — so the chart, its marker plugin, the quick-trade controls and the
   * detailed panel are never unmounted and no runtime reattach occurs.
   */
  return <div style={focusMode ? FOCUS_LAYER : { padding: 16 }} data-replay-focus-layer={focusMode ? '' : undefined}>
    <div style={focusMode ? { display: 'none' } : undefined}>
      <h2 style={{ color: C.white, marginTop: 0 }}>Historical Replay</h2>
      <Card><HistoricalImportPanel snapshot={snapshot} onSeries={selectSeries} onImport={actions.importNinjaTrader} /></Card>
    </div>
    {snapshot.error && <div role="alert" style={{ color: C.red }}>{snapshot.error}</div>}
    {/* Phase 4 — chart-first workspace. The page owns the shared workspace form
        state; the layout component owns only where the two regions sit. Phase 5
        adds the quick-trade overlay inside the chart slot and supplies the
        chart's context-request consumer, so right-click now opens the safe
        custom menu instead of the browser's. Phase 6A adds Select Bar and the
        focus-fill chart height. */}
    <ReplayWorkspace focusMode={focusMode}
      chart={<Card padding={0} style={focusMode ? FOCUS_CHART_CARD : undefined}>
        <div ref={chartRegionRef} data-replay-chart-region=""
          style={focusMode ? FOCUS_CHART_REGION : NORMAL_CHART_REGION}>
          <ReplayChart bars={snapshot.bars} overlay={overlay} pendingLine={pendingLine}
            protectiveLines={protectiveLines}
            onContextRequest={workspace.openContextRequest}
            selectBarActive={workspace.selectBarActive} onSelectBar={selectRenderedBar} fillHeight={focusMode}
            onRightScaleWidthChange={setRightScaleWidthPx} appearance={appearance}
            scaleDisplay={scaleDisplay} autoScaleRef={autoScaleRef} seriesTitle={seriesTitle}
            canvas={canvas} priceFormat={priceFormat}
            pendingDragEnabled={pendingEditEnabled} pendingOwnerKey={pendingOwnerKey}
            pendingTickSize={getFuturesInstrument(snapshot.series.root).tickSize}
            onPendingPriceCommit={commitPendingPrice}
            protectiveDragEnabledIds={protectiveDragEnabledIds}
            protectiveOwnerKey={pendingOwnerKey}
            protectiveTickSize={getFuturesInstrument(snapshot.series.root).tickSize}
            protectiveCandidateValid={protectiveCandidateValid}
            onProtectivePriceCommit={commitProtectivePrice} />
          <ReplayQuickTrade sessions={sessions}
            orderQuantityText={workspace.orderQuantityText}
            onOrderQuantityTextChange={workspace.setOrderQuantityText}
            initialStopText={workspace.initialStopText}
            autoBracketEnabled={workspace.autoBracketEnabled}
            stopLossTicksText={workspace.stopLossTicksText}
            takeProfitTicksText={workspace.takeProfitTicksText}
            lastRevealedClose={advisoryClose}
            pendingOrder={pendingChip} cancelEnabled={pendingCancelEnabled}
            protectiveOrders={protectiveChips} />
          {/* UX-3 — the FINAL home of the Replay time.

              It belongs to this wrapper and not to the page, the viewport or the
              secondary row: the wrapper is already the relative positioning
              context that bounds exactly the chart and its overlays, so the
              label anchors to the thing it describes and needs no new box to do
              it. That is also what makes Focus free — the wrapper survives a
              Focus toggle unchanged, so this ONE instance is the one visible in
              both modes, with no portal and no second copy.

              It renders after the chart deliberately: it paints over the plot,
              and it is pointer-transparent so UX-2B's scissors cursor, the
              chart click and the context menu never feel it. */}
          {/* UX-4R — the Chart Settings gear, in the BOTTOM-RIGHT SCALE CORNER.

              It belongs to this wrapper because the wrapper is the positioning
              context that bounds exactly the chart widget — plot AND both axes —
              so `right: 0; bottom: 0` inside it IS the corner cell where the
              price scale meets the time scale. It also survives a Focus toggle
              unchanged, so this ONE instance is the one reachable in both modes,
              with no portal and no second copy.

              It consumes UX-3's published scale width as the corner's WIDTH
              rather than as an inset, which is what makes the cell track a
              widening price axis. That publication is now this component's only
              consumer — the status time left the plot and no longer needs it. */}
          <ReplaySettings open={chartSettingsSurface === 'quick'}
            onOpenChange={(next) => setChartSettingsSurface(next ? 'quick' : 'none')}
            settings={settings} onUpdateSettings={onUpdateSettings}
            rightScaleWidthPx={rightScaleWidthPx}
            gearRef={chartSettingsGearRef} onAutoScale={runAutoScale}
            onOpenFullSettings={() => setChartSettingsSurface('full')} />
        </div>
        {/* UX-4R — the chart's own status line, OUT of the plot at last.

            One instance, inside the same card and the same element tree the
            Focus layer wraps, so Focus reaches exactly this one with no second
            copy and no focus-specific mode. It is a sibling of the chart region
            rather than a child, which is precisely what takes it off the
            candles: flow content below the time scale cannot overlap anything
            the chart draws. */}
        <div data-replay-chart-status="" style={CHART_STATUS_ROW}>
          {/* UX-5C-b — the OHLC of the bar already drawn. Absent entirely when
              the preference is off, rather than rendered empty, so the row
              returns to exactly the released single-value line. When it is on
              but no bar is revealed yet the four keys stay and their values read
              as em dashes: an honest "nothing to describe" rather than a
              silently vanishing readout or a zero that would look like a price. */}
          {statusOhlcVisible && <div data-replay-chart-status-ohlc="" style={CHART_STATUS_OHLC}>
            {([['O', statusOhlc.o], ['H', statusOhlc.h], ['L', statusOhlc.l], ['C', statusOhlc.c]] as const)
              .map(([key, value]) => (
                <span key={key} style={CHART_STATUS_PAIR}>
                  <span style={CHART_STATUS_KEY}>{key}</span>
                  <span style={CHART_STATUS_VALUE} data-replay-chart-status-value={key}>{value}</span>
                </span>
              ))}
          </div>}
          <ReplayTimeReadout nowUtcMs={snapshot.nowUtcMs} />
        </div></Card>}
      tradingPanel={<Card><ReplayTradingPanel sessions={sessions}
        orderQuantityText={workspace.orderQuantityText}
        onOrderQuantityTextChange={workspace.setOrderQuantityText}
        initialStopText={workspace.initialStopText}
        onInitialStopTextChange={workspace.setInitialStopText}
        autoBracketEnabled={workspace.autoBracketEnabled}
        onAutoBracketEnabledChange={workspace.setAutoBracketEnabled}
        stopLossTicksText={workspace.stopLossTicksText}
        onStopLossTicksTextChange={workspace.setStopLossTicksText}
        takeProfitTicksText={workspace.takeProfitTicksText}
        onTakeProfitTicksTextChange={workspace.setTakeProfitTicksText}
        protectiveOrders={protectiveChips} /></Card>} />
    {/* The released transport lives here now — exactly one instance of each
        control, with its released handler.

        UX-2A-i — the toolbar became the PRIMARY surface only: Go To, Undo, Redo
        and Focus moved to the fixed secondary row below it.

        UX-2A-ii-a — the toolbar is now the compact primary STRIP and renders the
        transport itself, so `snapshot` and the five released action handlers are
        passed straight to it in place of the old `controls` slot. THE HANDLER
        ASYMMETRY IS UNCHANGED and load-bearing: Play is the history-aware
        wrapper, Pause is the RAW released action. The time readout moved down to
        the secondary row in the same phase.

        UX-2A-ii-b2 — no mode is passed, because there is no longer a mode to
        pass: the toolbar derives floating-vs-docked from the viewport itself.
        What the page still owns is the POSITION, which is real user intent, and
        the chart region the first placement is centred on. */}
    <ReplayToolbar
      snapshot={snapshot} onPlay={navActions.play} onPause={actions.pause}
      onStep={navActions.stepForward} onSpeed={actions.setSpeed} onTimeframe={navActions.setTimeframe}
      stepBackEnabled={isStepBackEnabled(snapshot, sessions.safetyBlocked)}
      onStepBackward={() => { void navActions.stepBackward(); }}
      selectBarActive={workspace.selectBarActive} onToggleSelectBar={workspace.toggleSelectBar}
      chartAnchorRef={chartRegionRef}
      position={workspace.toolbarPosition} onPositionChange={workspace.setToolbarPosition} />
    {/* ONE instance, rendered inside the same element tree the Focus layer wraps,
        so exactly this instance is the one reachable in Focus. No focus-specific
        mode, no second toolbar state, no duplicated control tree.

        UX-3 — the time readout left this row for the chart's bottom-right
        corner. `nowUtcMs` stays: Go To seeds and re-syncs its field from the
        cursor directly, and never read the readout to do it. */}
    <ReplaySecondaryControls
      nowUtcMs={snapshot.nowUtcMs} onGoTo={navActions.goTo}
      undoEnabled={workspace.canUndoNavigation && !applyingHistory}
      redoEnabled={workspace.canRedoNavigation && !applyingHistory}
      onUndo={undoNavigation} onRedo={redoNavigation}
      focusMode={focusMode} onToggleFocusMode={workspace.toggleFocusMode} />
    {/* UX-5A — the FULL Chart Settings dialog.

        ONE instance, rendered inside the same element tree the Focus layer
        wraps, exactly as the context menu below is — so it is reachable in Focus
        with no portal, no focus-specific copy and no second dialog. It is a
        sibling of the chart card rather than a child of the corner cell on
        purpose: the corner carries a `z-index`, which makes it a stacking
        context a fixed backdrop could not escape.

        It reads the SAME `settings` and writes through the SAME
        `onUpdateSettings` the popover above does. No second authority, no draft,
        no local copy — which is the whole reason the two surfaces agree. */}
    <ReplayChartSettingsModal open={chartSettingsSurface === 'full'}
      onClose={closeFullChartSettings}
      settings={settings} onUpdateSettings={onUpdateSettings} />
    {contextRequest !== null && <ReplayContextMenu request={contextRequest} sessions={sessions}
      orderQuantityText={workspace.orderQuantityText} initialStopText={workspace.initialStopText}
      autoBracketEnabled={workspace.autoBracketEnabled}
      stopLossTicksText={workspace.stopLossTicksText}
      takeProfitTicksText={workspace.takeProfitTicksText}
      priceText={contextPriceText} onUseAsInitialStop={useClickedPriceAsStop}
      placementPrice={pendingPlacementPrice} placementEnabled={pendingPlacementEnabled}
      protectivePlacementTypes={protectivePlacementTypes} capturedReferencePrice={advisoryClose}
      onGoToBar={goToClickedBar} onClose={closeContextRequest} />}
  </div>;
}
