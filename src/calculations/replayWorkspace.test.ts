/**
 * calculations/replayWorkspace.test.ts
 *
 * B2d Phase 1 — pure workspace calculations.
 *
 * These exercise the real production module. No React environment is required:
 * every function under test is a pure value transformation.
 */
import { describe, expect, it } from 'vitest';
/*
 * UX-2A-ii-b2 — the responsive production sources, imported as TEXT.
 *
 * `?raw` is Vite's own mechanism and is already available through
 * `vite/client`, so this adds no dependency and no Node type surface: the files
 * arrive as strings through the same resolver the app is built with.
 */
import ownerSource from './replayWorkspace.ts?raw';
import toolbarSource from '@components/replay/ReplayToolbar.tsx?raw';
import secondarySource from '@components/replay/ReplaySecondaryControls.tsx?raw';
import replayPageSource from '@pages/Replay.tsx?raw';
import workspaceHookSource from '@hooks/useReplayWorkspace.ts?raw';
import {
  EMPTY_NAV_HISTORY, FLOATING_MIN_VIEWPORT_WIDTH, NAV_HISTORY_DEPTH,
  REPLAY_FLOATING_SAFE_TOP_PX, REPLAY_FLOATING_VIEWPORT_MARGIN_PX,
  REPLAY_TIME_SCALE_RESERVE_PX, REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX,
  canRedoNav, canUndoNav, clampReplayToolbarPosition, deriveBottomCentreToolbarPosition,
  isStepBackEnabled,
  isTradingMutationDisabled, lastRevealedClose, parseEntryIntent, parseInitialStop,
  parseOrderQuantity, pushNavState, redoNav, roundPriceToTick, selectBarTargetCursor, tickDecimals,
  undoNav,
  canCancelPendingOrder, canCancelProtectiveOrder, canEditPendingOrderPrice, canEditProtectiveOrderPrice, canPlacePendingOrder,
  canPlaceProtectiveOrder, chipPendingOrder, chipProtectiveOrders,
  durableWorkingPendingOrder,
  hasDurableWorkingPendingOrder, isPendingOrderBlockingMarketAction, visibleWorkingPendingOrder,
  visibleWorkingProtectiveOrders, isValidProtectiveReplacementPrice,
  type NavHistory, type TradingMutationState, type WorkspaceNavState,
} from './replayWorkspace.js';

import { parseAutoBracketTicks } from './replayWorkspace.js';

describe('Auto-Bracket shared configuration parsing', () => {
  it('requires both positive whole safe-integer tick offsets', () => {
    expect(parseAutoBracketTicks('4', '8')).toEqual({ stopLossTicks: 4, takeProfitTicks: 8 });
    for (const pair of [['', '8'], ['4', ''], ['0', '8'], ['4', '-1'], ['1.5', '8'], ['4', 'x']]) {
      expect(parseAutoBracketTicks(pair[0], pair[1])).toBeNull();
    }
  });
});
import {
  advanceConditionalOrderFrontier, appendBacktestAction, appendPendingOrderCancelled,
  appendPendingOrderCreated, appendProtectiveOrderCancelled, appendProtectiveOrderCreated,
  createBacktestSession,
} from './backtestSession.js';
import type { BacktestSession } from '@apptypes/backtestSession.js';
import type { PendingOrderType } from '@apptypes/pendingOrder.js';
import { getFuturesInstrument } from '@constants/futuresInstruments.js';
import { REPLAY_TIMEFRAME_MS } from './htfDerivation.js';
import { MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type { ReplaySnapshot, ReplayTimeframe } from '@apptypes/replay.js';

const T0 = Date.parse('2016-03-01T00:00:00Z');
const ALL_FUTURE = Number.MAX_SAFE_INTEGER;
const TIMEFRAMES: ReplayTimeframe[] = ['1m', '5m', '15m', '1h'];
const bar = (t: number, c: number): HistoricalBar => ({ t, o: c - 1, h: c + 1, l: c - 2, c, v: 3 });
const nav = (cursorUtcMs: number, displayTimeframe: ReplayTimeframe = '1m'): WorkspaceNavState =>
  ({ cursorUtcMs, displayTimeframe });

function snapshotOf(overrides: Partial<ReplaySnapshot> = {}): ReplaySnapshot {
  return {
    series: { root: 'NQ', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
    nowUtcMs: T0 + 10 * MINUTE_MS, speed: 1, timeframe: '1m', playState: 'paused',
    bars: [bar(T0, 100)],
    availability: {
      available: true, observedFirstUtcMs: T0, observedLastUtcMs: T0 + 600_000,
      observedDays: ['2016-03-01'],
    },
    coverageStartUtcMs: T0, coverageEndUtcMs: T0 + 2 * 86_400_000,
    loading: false, importing: false, error: null, canonicalBarrier: null,
    ...overrides,
  };
}

function tradingState(overrides: Partial<TradingMutationState> = {}): TradingMutationState {
  return {
    pending: false, safetyBlocked: false,
    activeSession: { status: 'active' }, projection: { rewound: false },
    ...overrides,
  };
}

// ─── Undo / Redo ──────────────────────────────────────────────

describe('replayWorkspace — workspace navigation history', () => {
  it('starts empty and offers no transition', () => {
    expect(canUndoNav(EMPTY_NAV_HISTORY)).toBe(false);
    expect(canRedoNav(EMPTY_NAV_HISTORY)).toBe(false);
    expect(undoNav(EMPTY_NAV_HISTORY, nav(T0))).toBeNull();
    expect(redoNav(EMPTY_NAV_HISTORY, nav(T0))).toBeNull();
  });

  it('pushes the state navigated away from', () => {
    const history = pushNavState(EMPTY_NAV_HISTORY, nav(T0));
    expect(canUndoNav(history)).toBe(true);
    expect(canRedoNav(history)).toBe(false);
    expect(history.undo).toEqual([nav(T0)]);
  });

  it('undoes to the pushed state and makes the current state redoable', () => {
    const history = pushNavState(EMPTY_NAV_HISTORY, nav(T0, '5m'));
    const undone = undoNav(history, nav(T0 + MINUTE_MS, '1m'))!;
    expect(undone.state).toEqual(nav(T0, '5m'));
    expect(canUndoNav(undone.history)).toBe(false);
    expect(canRedoNav(undone.history)).toBe(true);

    const redone = redoNav(undone.history, undone.state)!;
    expect(redone.state).toEqual(nav(T0 + MINUTE_MS, '1m'));
    expect(canUndoNav(redone.history)).toBe(true);
    expect(canRedoNav(redone.history)).toBe(false);
  });

  it('walks several navigation states in both directions', () => {
    let history: NavHistory = EMPTY_NAV_HISTORY;
    history = pushNavState(history, nav(T0, '1m'));
    history = pushNavState(history, nav(T0 + MINUTE_MS, '5m'));
    history = pushNavState(history, nav(T0 + 2 * MINUTE_MS, '15m'));

    const first = undoNav(history, nav(T0 + 3 * MINUTE_MS, '1h'))!;
    expect(first.state).toEqual(nav(T0 + 2 * MINUTE_MS, '15m'));
    const second = undoNav(first.history, first.state)!;
    expect(second.state).toEqual(nav(T0 + MINUTE_MS, '5m'));
    const third = undoNav(second.history, second.state)!;
    expect(third.state).toEqual(nav(T0, '1m'));
    expect(undoNav(third.history, third.state)).toBeNull();

    const back = redoNav(third.history, third.state)!;
    expect(back.state).toEqual(nav(T0 + MINUTE_MS, '5m'));
  });

  it('clears the redo branch on a new push', () => {
    const history = pushNavState(EMPTY_NAV_HISTORY, nav(T0));
    const undone = undoNav(history, nav(T0 + MINUTE_MS))!;
    expect(canRedoNav(undone.history)).toBe(true);
    const pushed = pushNavState(undone.history, nav(T0 + 5 * MINUTE_MS));
    expect(canRedoNav(pushed)).toBe(false);
    expect(redoNav(pushed, nav(T0 + 6 * MINUTE_MS))).toBeNull();
  });

  it('caps depth at 50 and discards the oldest entry', () => {
    let history: NavHistory = EMPTY_NAV_HISTORY;
    for (let index = 0; index < NAV_HISTORY_DEPTH + 10; index += 1) {
      history = pushNavState(history, nav(T0 + index * MINUTE_MS));
    }
    expect(NAV_HISTORY_DEPTH).toBe(50);
    expect(history.undo).toHaveLength(NAV_HISTORY_DEPTH);
    expect(history.undo[0]).toEqual(nav(T0 + 10 * MINUTE_MS));
    expect(history.undo[NAV_HISTORY_DEPTH - 1]).toEqual(nav(T0 + (NAV_HISTORY_DEPTH + 9) * MINUTE_MS));
  });

  it('stores only a cursor and a display timeframe', () => {
    // Structural proof that no execution, session or repository revision can be
    // represented, so Undo cannot rewrite simulated trading history.
    const history = pushNavState(EMPTY_NAV_HISTORY, nav(T0, '5m'));
    expect(Object.keys(history.undo[0]).sort()).toEqual(['cursorUtcMs', 'displayTimeframe']);
  });

  it('never mutates the history it was given', () => {
    const history = pushNavState(EMPTY_NAV_HISTORY, nav(T0));
    const before = JSON.stringify(history);
    pushNavState(history, nav(T0 + MINUTE_MS));
    undoNav(history, nav(T0 + MINUTE_MS));
    expect(JSON.stringify(history)).toBe(before);
    expect(EMPTY_NAV_HISTORY.undo).toHaveLength(0);
    expect(EMPTY_NAV_HISTORY.redo).toHaveLength(0);
  });
});

describe('protective placement and chip authority', () => {
  const SID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const TID = 'bbbbbbbb-2222-4222-8222-222222222222';
  const SL = 'cccccccc-3333-4333-8333-333333333333';
  const SERIES = { root: 'NQ' as const, expiryYear: 2016, expiryMonth: 3, timeframe: '1m' as const };
  const progress = { cursorUtcMs: T0, displayTimeframe: '1m' as const, speed: 1 as const };
  const opened = appendBacktestAction(createBacktestSession({ sessionId: SID, series: SERIES, progress, createdAt: '2016-03-01T00:00:00.000Z' }), {
    actionVersion: 1, actionId: 'dddddddd-4444-4444-8444-444444444444', tradeId: TID,
    sessionId: SID, sequence: 1, kind: 'entry', side: 'long', quantity: 1, initialStopPrice: null,
    fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - MINUTE_MS, sourceBarCloseUtcMs: T0, price: 100, basis: 'revealed_1m_close' },
    clientCreatedAt: '2016-03-01T00:00:00.000Z',
  }, progress, '2016-03-01T00:00:00.000Z');
  const snapshot: ReplaySnapshot = {
    series: SERIES, nowUtcMs: T0, speed: 1, timeframe: '1m', playState: 'paused', bars: [bar(T0 - MINUTE_MS, 100)],
    availability: { available: true }, coverageStartUtcMs: null, coverageEndUtcMs: null,
    loading: false, importing: false, error: null, canonicalBarrier: null,
  };
  const gate = (activeSession: BacktestSession, overrides: Partial<{
    pending: boolean; safetyBlocked: boolean; projection: { rewound: boolean };
  }> = {}) => ({ pending: false, safetyBlocked: false, activeSession, projection: { rewound: false }, ...overrides });

  it('pins strict Long inequalities, duplicate omission, and sibling ordering', () => {
    expect(canPlaceProtectiveOrder(gate(opened), snapshot, 'stop_loss', 99, 100)).toBe(true);
    expect(canPlaceProtectiveOrder(gate(opened), snapshot, 'stop_loss', 100, 100)).toBe(false);
    expect(canPlaceProtectiveOrder(gate(opened), snapshot, 'take_profit', 101, 100)).toBe(true);
    const withStop = appendProtectiveOrderCreated(opened,
      { protectiveOrderId: SL, tradeId: TID, type: 'stop_loss', price: 99, capturedReferencePrice: 100 }, progress,
      '2016-03-01T00:00:00.000Z');
    expect(canPlaceProtectiveOrder(gate(withStop), snapshot, 'stop_loss', 98, 100)).toBe(false);
    expect(canPlaceProtectiveOrder(gate(withStop), snapshot, 'take_profit', 98.5, 100)).toBe(false);
    expect(canPlaceProtectiveOrder(gate(withStop), snapshot, 'take_profit', 98.5, 90)).toBe(false);
    expect(canPlaceProtectiveOrder(gate(withStop), snapshot, 'take_profit', 101, 100)).toBe(true);
  });

  it('refuses Flat, equality, a cursor behind F, and every unsettled readiness state', () => {
    const flat = createBacktestSession({ sessionId: SID, series: SERIES, progress, createdAt: '2016-03-01T00:00:00.000Z' });
    expect(canPlaceProtectiveOrder(gate(flat), snapshot, 'stop_loss', 99, 100)).toBe(false);
    const advanced = advanceConditionalOrderFrontier(opened, T0 + MINUTE_MS);
    expect(canPlaceProtectiveOrder(gate(advanced), snapshot, 'stop_loss', 99, 100)).toBe(false);
    for (const patch of [{ loading: true }, { importing: true }, { error: 'x' }, { bars: [] }]) {
      expect(canPlaceProtectiveOrder(gate(opened), { ...snapshot, ...patch }, 'stop_loss', 99, 100)).toBe(false);
    }
  });

  it('pins strict Short inequalities in both directions', () => {
    const flat = createBacktestSession({ sessionId: SID, series: SERIES, progress, createdAt: '2016-03-01T00:00:00.000Z' });
    const short = appendBacktestAction(flat, {
      actionVersion: 1, actionId: 'eeeeeeee-5555-4555-8555-555555555555', tradeId: TID,
      sessionId: SID, sequence: 1, kind: 'entry', side: 'short', quantity: 1, initialStopPrice: null,
      fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - MINUTE_MS, sourceBarCloseUtcMs: T0, price: 100, basis: 'revealed_1m_close' },
      clientCreatedAt: '2016-03-01T00:00:00.000Z',
    }, progress, '2016-03-01T00:00:00.000Z');
    expect(canPlaceProtectiveOrder(gate(short), snapshot, 'stop_loss', 101, 100)).toBe(true);
    expect(canPlaceProtectiveOrder(gate(short), snapshot, 'stop_loss', 99, 100)).toBe(false);
    expect(canPlaceProtectiveOrder(gate(short), snapshot, 'take_profit', 99, 100)).toBe(true);
    expect(canPlaceProtectiveOrder(gate(short), snapshot, 'take_profit', 101, 100)).toBe(false);
  });

  it('intersects historical visibility with durable-current cancellation identity', () => {
    const working = appendProtectiveOrderCreated(opened,
      { protectiveOrderId: SL, tradeId: TID, type: 'stop_loss', price: 99, capturedReferencePrice: 100 }, progress,
      '2016-03-01T00:00:00.000Z');
    expect(chipProtectiveOrders(working, T0).map((order) => order.protectiveOrderId)).toEqual([SL]);
    expect(canCancelProtectiveOrder(gate(working), snapshot, SL)).toBe(true);
    const cancelled = appendProtectiveOrderCancelled(working,
      { protectiveOrderId: SL, tradeId: TID }, progress, '2016-03-01T00:00:00.000Z');
    expect(chipProtectiveOrders(cancelled, T0)).toEqual([]);
    expect(canCancelProtectiveOrder(gate(cancelled), snapshot, SL)).toBe(false);
    const laterProgress = { ...progress, cursorUtcMs: T0 + MINUTE_MS };
    const historical = appendProtectiveOrderCancelled(
      advanceConditionalOrderFrontier(working, laterProgress.cursorUtcMs),
      { protectiveOrderId: SL, tradeId: TID }, laterProgress, '2016-03-01T00:01:00.000Z');
    expect(visibleWorkingProtectiveOrders(historical, T0)).toHaveLength(1);
    expect(chipProtectiveOrders(historical, T0)).toEqual([]);
  });

  it('offers protective editing only for the exact cursor-visible durable-current identity', () => {
    const working = appendProtectiveOrderCreated(opened,
      { protectiveOrderId: SL, tradeId: TID, type: 'stop_loss', price: 99, capturedReferencePrice: 100 }, progress,
      '2016-03-01T00:00:00.000Z');
    expect(canEditProtectiveOrderPrice(gate(working), snapshot, SL)).toBe(true);
    const laterProgress = { ...progress, cursorUtcMs: T0 + MINUTE_MS };
    const historical = appendProtectiveOrderCancelled(
      advanceConditionalOrderFrontier(working, laterProgress.cursorUtcMs),
      { protectiveOrderId: SL, tradeId: TID }, laterProgress, '2016-03-01T00:01:00.000Z');
    expect(visibleWorkingProtectiveOrders(historical, T0)).toHaveLength(1);
    expect(canEditProtectiveOrderPrice(gate(historical), snapshot, SL)).toBe(false);
  });

  it.each([
    ['unknown identity', {}, {}, 'cccccccc-3333-4333-8333-333333333399'],
    ['pending command', { pending: true }, {}, SL],
    ['safety block', { safetyBlocked: true }, {}, SL],
    ['rewound projection', { projection: { rewound: true } }, {}, SL],
    ['loading runtime', {}, { loading: true }, SL],
    ['importing runtime', {}, { importing: true }, SL],
    ['runtime error', {}, { error: 'x' }, SL],
    ['held barrier', {}, { canonicalBarrier: 'action' }, SL],
    ['empty Q source', {}, { bars: [] }, SL],
    ['different series', {}, { series: { ...SERIES, root: 'ES' } }, SL],
  ] as const)('withholds protective editing for %s', (_label, statePatch, snapshotPatch, id) => {
    const working = appendProtectiveOrderCreated(opened,
      { protectiveOrderId: SL, tradeId: TID, type: 'stop_loss', price: 99, capturedReferencePrice: 100 }, progress,
      '2016-03-01T00:00:00.000Z');
    expect(canEditProtectiveOrderPrice(
      gate(working, statePatch as never), { ...snapshot, ...snapshotPatch } as ReplaySnapshot, id,
    )).toBe(false);
  });

  it.each([
    ['valid long SL', 'stop_loss', 98.5, true],
    ['long SL equality', 'stop_loss', 100, false],
    ['long SL wrong side', 'stop_loss', 100.25, false],
    ['valid long TP', 'take_profit', 101.5, true],
    ['long TP equality', 'take_profit', 100, false],
    ['long TP wrong side', 'take_profit', 99.75, false],
  ] as const)('classifies preview %s', (_label, type, price, expected) => {
    const id = type === 'stop_loss' ? SL : 'cccccccc-3333-4333-8333-333333333334';
    const working = appendProtectiveOrderCreated(opened,
      { protectiveOrderId: id, tradeId: TID, type, price: type === 'stop_loss' ? 99 : 101,
        capturedReferencePrice: 100 }, progress, '2016-03-01T00:00:00.000Z');
    expect(isValidProtectiveReplacementPrice(gate(working), snapshot, id, price, 100)).toBe(expected);
  });
});

// ─── Select Bar ───────────────────────────────────────────────

describe('replayWorkspace — Select Bar target', () => {
  it.each(TIMEFRAMES)('targets the selected bar close at %s', (timeframe) => {
    const barStart = T0 + 3_600_000;
    const cursor = T0 + 2 * 3_600_000;
    expect(selectBarTargetCursor(barStart, timeframe, cursor))
      .toBe(barStart + REPLAY_TIMEFRAME_MS[timeframe]);
  });

  it('uses the released bucket authority, not a new constant', () => {
    expect(selectBarTargetCursor(T0, '5m', ALL_FUTURE)).toBe(T0 + 300_000);
    expect(selectBarTargetCursor(T0, '15m', ALL_FUTURE)).toBe(T0 + 900_000);
    expect(selectBarTargetCursor(T0, '1h', ALL_FUTURE)).toBe(T0 + 3_600_000);
    expect(selectBarTargetCursor(T0, '1m', ALL_FUTURE)).toBe(T0 + MINUTE_MS);
  });

  it('clamps to the current cursor so selection can never look ahead', () => {
    const barStart = T0 + 3_600_000;
    const cursor = barStart + 10 * MINUTE_MS;
    // Only revealed bars render, so this clamp is defence in depth.
    expect(selectBarTargetCursor(barStart, '1h', cursor)).toBe(cursor);
    expect(selectBarTargetCursor(barStart, '1m', cursor)).toBe(barStart + MINUTE_MS);
  });

  it('is idempotent when the selected bar is already the current one', () => {
    const barStart = T0 + 5 * MINUTE_MS;
    const cursor = barStart + MINUTE_MS;
    expect(selectBarTargetCursor(barStart, '1m', cursor)).toBe(cursor);
  });
});

// ─── Last revealed close ──────────────────────────────────────

describe('replayWorkspace — last revealed close', () => {
  it('is null when nothing is rendered', () => {
    expect(lastRevealedClose([])).toBeNull();
  });

  it('reports the only rendered close', () => {
    expect(lastRevealedClose([bar(T0, 20000.25)])).toBe(20000.25);
  });

  it('reports the newest rendered close only', () => {
    expect(lastRevealedClose([
      bar(T0, 20000), bar(T0 + MINUTE_MS, 20001.5), bar(T0 + 2 * MINUTE_MS, 20002.75),
    ])).toBe(20002.75);
  });

  it('reads the close, never the open, high or low', () => {
    const only = bar(T0, 20000);
    expect(lastRevealedClose([only])).toBe(only.c);
    expect(lastRevealedClose([only])).not.toBe(only.o);
    expect(lastRevealedClose([only])).not.toBe(only.h);
    expect(lastRevealedClose([only])).not.toBe(only.l);
  });
});

// ─── Shared trading-mutation predicate ────────────────────────

describe('replayWorkspace — trading mutation predicate', () => {
  it('allows an active, hydrated, non-rewound session', () => {
    expect(isTradingMutationDisabled(tradingState())).toBe(false);
  });

  it.each([
    ['a pending command', { pending: true }],
    ['a safety block', { safetyBlocked: true }],
    ['no active session', { activeSession: null }],
    ['a completed session', { activeSession: { status: 'completed' as const } }],
    ['a rewound projection', { projection: { rewound: true } }],
  ])('disables trading for %s', (_label, override) => {
    expect(isTradingMutationDisabled(tradingState(override))).toBe(true);
  });

  it('allows trading when the projection is absent but the session is active', () => {
    // Mirrors the released panel expression exactly: `projection?.rewound === true`.
    expect(isTradingMutationDisabled(tradingState({ projection: null }))).toBe(false);
  });

  it('does not consider chart or overlay state', () => {
    // Trading validity and chart-data validity are separate contracts, so a
    // loading or import-barrier chart must not disable trading through here.
    const keys = Object.keys(tradingState()).sort();
    expect(keys).toEqual(['activeSession', 'pending', 'projection', 'safetyBlocked']);
  });
});

// ─── Step Backward coarse enablement bound ────────────────────

describe('replayWorkspace — Step Backward coarse enablement bound', () => {
  it('is enabled in a normal available paused state', () => {
    expect(isStepBackEnabled(snapshotOf(), false)).toBe(true);
  });

  it.each([
    ['loading', { loading: true }],
    ['importing', { importing: true }],
    ['an action barrier', { canonicalBarrier: 'action' as const }],
    ['a completion barrier', { canonicalBarrier: 'completion' as const }],
    ['no availability', { availability: { available: false as const } }],
  ])('is disabled while %s', (_label, override) => {
    expect(isStepBackEnabled(snapshotOf(override), false)).toBe(false);
  });

  it('is disabled while safety-blocked', () => {
    expect(isStepBackEnabled(snapshotOf(), true)).toBe(false);
  });

  it('is disabled at or below the first available bar close', () => {
    expect(isStepBackEnabled(snapshotOf({ nowUtcMs: T0 }), false)).toBe(false);
    expect(isStepBackEnabled(snapshotOf({ nowUtcMs: T0 + MINUTE_MS }), false)).toBe(false);
    expect(isStepBackEnabled(snapshotOf({ nowUtcMs: T0 + MINUTE_MS + 1 }), false)).toBe(true);
  });

  it('performs no previous-bar search', () => {
    // The bound is deliberately coarse: it ignores the bar set entirely, so it
    // cannot become a second step-back algorithm. A press that passes it may
    // still receive a deterministic runtime no-op at the true boundary.
    expect(isStepBackEnabled(snapshotOf({ bars: [] }), false)).toBe(true);
    expect(isStepBackEnabled(snapshotOf({ bars: [bar(T0, 1)] }), false)).toBe(true);
  });
});

// ─── B2d Phase 5 — shared order-input parsing ─────────────────

describe('parseOrderQuantity', () => {
  it('accepts whole positive contract counts', () => {
    expect(parseOrderQuantity('1')).toBe(1);
    expect(parseOrderQuantity('4')).toBe(4);
    expect(parseOrderQuantity(' 7 ')).toBe(7);
  });

  it('rejects zero, negative, fractional, blank and non-numeric text', () => {
    for (const text of ['0', '-1', '-3', '1.5', '0.25', '', '   ', 'abc', 'x', 'NaN', 'Infinity']) {
      expect(parseOrderQuantity(text), text).toBeNull();
    }
  });
});

describe('parseInitialStop', () => {
  it('treats blank as a valid absent stop', () => {
    expect(parseInitialStop('')).toEqual({ ok: true, price: null });
    expect(parseInitialStop('   ')).toEqual({ ok: true, price: null });
  });

  it('accepts finite positive prices, including fractional ticks', () => {
    expect(parseInitialStop('19995')).toEqual({ ok: true, price: 19995 });
    expect(parseInitialStop('19995.25')).toEqual({ ok: true, price: 19995.25 });
  });

  it('rejects zero, negative and non-numeric text', () => {
    for (const text of ['0', '-1', 'abc', 'NaN', 'Infinity', '1,000']) {
      expect(parseInitialStop(text), text).toEqual({ ok: false });
    }
  });
});

describe('parseEntryIntent', () => {
  it('carries the exact arguments a flat entry submits', () => {
    expect(parseEntryIntent('3', '19995')).toEqual({ quantity: 3, initialStopPrice: 19995 });
    expect(parseEntryIntent('2', '')).toEqual({ quantity: 2, initialStopPrice: null });
  });

  it('is null whenever either field is invalid — the released entry gate', () => {
    expect(parseEntryIntent('0', '19995')).toBeNull();
    expect(parseEntryIntent('1.5', '')).toBeNull();
    expect(parseEntryIntent('', '')).toBeNull();
    expect(parseEntryIntent('3', '-5')).toBeNull();
    expect(parseEntryIntent('3', 'abc')).toBeNull();
  });
});

/**
 * PRICE-AXIS TICK FORMAT — the decimal count this helper now also serves.
 *
 * It was already exercised indirectly through `roundPriceToTick`'s residue
 * tests. It is exercised DIRECTLY here because the Replay page's price-axis
 * format now depends on the same answer, and a change to it would otherwise
 * only surface as a mis-written axis label.
 */
describe('tickDecimals', () => {
  it('answers the decimals of the released futures tick sizes', () => {
    expect(tickDecimals(getFuturesInstrument('NQ').tickSize)).toBe(2);
    expect(tickDecimals(getFuturesInstrument('ES').tickSize)).toBe(2);
  });

  it('answers the decimals of other tick shapes without a precision framework', () => {
    expect(tickDecimals(1)).toBe(0);
    expect(tickDecimals(0.5)).toBe(1);
    expect(tickDecimals(0.1)).toBe(1);
    expect(tickDecimals(0.01)).toBe(2);
    expect(tickDecimals(0.125)).toBe(3);
  });
});

describe('roundPriceToTick', () => {
  const NQ_TICK = getFuturesInstrument('NQ').tickSize;

  it('snaps an arbitrary clicked price to the nearest tick', () => {
    expect(roundPriceToTick(20000.13, NQ_TICK)).toBe(20000.25);   // .13 is nearer .25 than .00
    expect(roundPriceToTick(20000.12, NQ_TICK)).toBe(20000);      // .12 is nearer .00
    expect(roundPriceToTick(20000.375, NQ_TICK)).toBe(20000.5);   // exact half rounds up
    expect(roundPriceToTick(19995, NQ_TICK)).toBe(19995);
  });

  it('erases binary floating residue so the text parses back exactly', () => {
    const rounded = roundPriceToTick(19999.999999999996, NQ_TICK)!;
    expect(rounded).toBe(20000);
    expect(String(rounded)).toBe('20000');
    expect(Number(String(rounded))).toBe(rounded);
    const fractional = roundPriceToTick(20000.2499999999, NQ_TICK)!;
    expect(String(fractional)).toBe('20000.25');
    expect(Number(String(fractional))).toBe(fractional);
  });

  it('produces prices the released tick-alignment convention accepts', () => {
    // `backtestSession.isTickAligned`: price / tickSize must be a safe integer.
    for (const raw of [20000.13, 19987.6, 21042.7431, 20000.999]) {
      const rounded = roundPriceToTick(raw, NQ_TICK)!;
      expect(Number.isSafeInteger(rounded / NQ_TICK), String(raw)).toBe(true);
    }
  });

  it('rejects non-finite prices, non-positive tick sizes and non-positive results', () => {
    expect(roundPriceToTick(Number.NaN, NQ_TICK)).toBeNull();
    expect(roundPriceToTick(Number.POSITIVE_INFINITY, NQ_TICK)).toBeNull();
    expect(roundPriceToTick(20000, 0)).toBeNull();
    expect(roundPriceToTick(20000, -0.25)).toBeNull();
    expect(roundPriceToTick(20000, Number.NaN)).toBeNull();
    expect(roundPriceToTick(0, NQ_TICK)).toBeNull();
    expect(roundPriceToTick(-20000, NQ_TICK)).toBeNull();
  });

  it('works for a whole-number tick size', () => {
    expect(roundPriceToTick(101.4, 1)).toBe(101);
    expect(roundPriceToTick(101.6, 1)).toBe(102);
  });
});

/**
 * Replay UX Refresh UX-2A-ii-b2 — the pure toolbar-placement geometry.
 *
 * This is where the bottom-centre algorithm actually lives, and it is tested
 * here rather than through the component because it has no React, DOM or
 * chart-library dependency of any kind: it is arithmetic over three plain
 * rectangles. Everything the toolbar does with it is wiring.
 */
describe('replayWorkspace — floating toolbar geometry', () => {
  const CHART = { left: 100, top: 50, width: 800, height: 400 };
  const STRIP = { width: 328, height: 38 };
  const VIEWPORT = { width: 1400, height: 900 };

  it('centres the strip horizontally on the chart region, not the viewport', () => {
    const position = deriveBottomCentreToolbarPosition(CHART, STRIP, VIEWPORT);
    expect(position.x).toBe(CHART.left + (CHART.width - STRIP.width) / 2);
    // Chart-relative, so a chart that is not centred in the viewport moves it.
    const shifted = deriveBottomCentreToolbarPosition({ ...CHART, left: 300 }, STRIP, VIEWPORT);
    expect(shifted.x).toBe(300 + (CHART.width - STRIP.width) / 2);
  });

  it('sits above the reserved time scale with the bottom clearance kept clear', () => {
    const position = deriveBottomCentreToolbarPosition(CHART, STRIP, VIEWPORT);
    const chartBottom = CHART.top + CHART.height;
    expect(position.y).toBe(chartBottom
      - REPLAY_TIME_SCALE_RESERVE_PX - REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX - STRIP.height);
    // Stated as the property that matters: the strip's own bottom edge clears
    // the time-scale row by exactly the clearance.
    expect(chartBottom - REPLAY_TIME_SCALE_RESERVE_PX - (position.y + STRIP.height))
      .toBe(REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX);
  });

  it('uses the frozen reserve and clearance constants', () => {
    expect(REPLAY_TIME_SCALE_RESERVE_PX).toBe(28);
    expect(REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX).toBe(8);
  });

  it('never places the strip above the shared safe top', () => {
    // A chart short enough that the honest answer would be under the Header.
    const short = { left: 100, top: 0, width: 800, height: 60 };
    expect(deriveBottomCentreToolbarPosition(short, STRIP, VIEWPORT).y)
      .toBe(REPLAY_FLOATING_SAFE_TOP_PX);
  });

  it('keeps the strip inside the left, right and bottom viewport edges', () => {
    const margin = REPLAY_FLOATING_VIEWPORT_MARGIN_PX;
    // A chart hanging off the right edge cannot push the strip off with it.
    const right = deriveBottomCentreToolbarPosition(
      { ...CHART, left: 1300 }, STRIP, VIEWPORT);
    expect(right.x).toBe(VIEWPORT.width - STRIP.width - margin);
    // ...nor off the left.
    const left = deriveBottomCentreToolbarPosition(
      { ...CHART, left: -900 }, STRIP, VIEWPORT);
    expect(left.x).toBe(margin);
    // A chart taller than the viewport cannot push it below the bottom edge.
    const tall = deriveBottomCentreToolbarPosition(
      { ...CHART, height: 2000 }, STRIP, VIEWPORT);
    expect(tall.y).toBe(VIEWPORT.height - STRIP.height - margin);
  });

  /**
   * The degenerate case: a viewport narrower than the strip itself. The minimum
   * must win over the maximum, so the strip stays reachable at the margin rather
   * than being pushed off the left edge by a negative available span.
   */
  it('keeps an oversized strip reachable rather than pushing it off screen', () => {
    const tiny = { width: 200, height: 300 };
    const position = deriveBottomCentreToolbarPosition(CHART, STRIP, tiny);
    // The strip is wider than the whole viewport, so the available span is
    // NEGATIVE. The minimum wins, leaving it at the margin and reachable.
    expect(position.x).toBe(REPLAY_FLOATING_VIEWPORT_MARGIN_PX);
    // Vertically there is still room, so the bottom edge is what binds.
    expect(position.y).toBe(tiny.height - STRIP.height - REPLAY_FLOATING_VIEWPORT_MARGIN_PX);
  });

  /** The vertical degenerate case: safe top outranks a bottom edge above it. */
  it('floors at the safe top when the viewport is shorter than the safe band', () => {
    const squat = { width: 1400, height: 80 };
    expect(deriveBottomCentreToolbarPosition(CHART, STRIP, squat).y)
      .toBe(REPLAY_FLOATING_SAFE_TOP_PX);
    expect(clampReplayToolbarPosition({ x: 0, y: 0 }, STRIP, squat).y)
      .toBe(REPLAY_FLOATING_SAFE_TOP_PX);
  });

  it('returns whole pixels', () => {
    const odd = deriveBottomCentreToolbarPosition(
      { left: 0.5, top: 0.5, width: 801, height: 401 }, { width: 327, height: 37 }, VIEWPORT);
    expect(Number.isInteger(odd.x)).toBe(true);
    expect(Number.isInteger(odd.y)).toBe(true);
  });

  it('clamps a dragged position through the same rules', () => {
    const margin = REPLAY_FLOATING_VIEWPORT_MARGIN_PX;
    expect(clampReplayToolbarPosition({ x: 500, y: 400 }, STRIP, VIEWPORT))
      .toEqual({ x: 500, y: 400 });
    expect(clampReplayToolbarPosition({ x: -50, y: 0 }, STRIP, VIEWPORT))
      .toEqual({ x: margin, y: REPLAY_FLOATING_SAFE_TOP_PX });
    expect(clampReplayToolbarPosition({ x: 9999, y: 9999 }, STRIP, VIEWPORT))
      .toEqual({
        x: VIEWPORT.width - STRIP.width - margin,
        y: VIEWPORT.height - STRIP.height - margin,
      });
  });
});

/**
 * UX-2A-ii-b2 — ONE THRESHOLD AUTHORITY, asserted as a source fact.
 *
 * A behavioural test can prove the threshold BEHAVES as 768; only a source scan
 * can prove there is not a second 768 sitting in a component, waiting to drift
 * away from this one during a later retune. The scan is deliberately narrow: the
 * Replay production files that participate in responsive transport behaviour.
 */
describe('replayWorkspace — single floating threshold authority', () => {
  const CONSUMERS: Array<[string, string]> = [
    ['ReplayToolbar.tsx', toolbarSource],
    ['ReplaySecondaryControls.tsx', secondarySource],
    ['Replay.tsx', replayPageSource],
    ['useReplayWorkspace.ts', workspaceHookSource],
  ];

  it('declares the threshold exactly once, here', () => {
    expect(FLOATING_MIN_VIEWPORT_WIDTH).toBe(768);
    expect(ownerSource.match(/\b768\b/g)).toHaveLength(1);
  });

  it('leaves no second copy of the threshold in any responsive consumer', () => {
    for (const [name, source] of CONSUMERS) {
      expect(source.match(/\b768\b/g), name).toBeNull();
    }
  });

  /**
   * Nor may a consumer restate the rule as its own comparison against a locally
   * written number: the media query the toolbar observes has to be BUILT from
   * the shared constant, which is what makes the observed boundary and the
   * compared boundary the same fact.
   */
  it('builds the media query from the shared constant', () => {
    expect(toolbarSource).toContain('${FLOATING_MIN_VIEWPORT_WIDTH}px');
  });
});

/**
 * B2e-d — pending-order display and command eligibility.
 *
 * The whole point of this group is the NO-LOOKAHEAD SPLIT: full history decides
 * what a command may do, the cursor decides what a pixel may say, and the two
 * are proven to disagree in exactly the states where they should.
 */
describe('B2e-d pending-order eligibility helpers', () => {
  const PSID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const OID = 'bbbbbbbb-2222-4222-8222-222222222222';
  const PSERIES = { root: 'NQ' as const, expiryYear: 2016, expiryMonth: 3, timeframe: '1m' as const };
  const PT0 = Date.parse('2016-03-01T00:00:00Z');
  const PISO = '2016-03-01T00:00:00.000Z';
  const progressAt = (cursorUtcMs: number) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });

  const base = (cursorUtcMs = PT0) => createBacktestSession({
    sessionId: PSID, series: PSERIES, progress: progressAt(cursorUtcMs), createdAt: PISO,
  });
  /** A session whose working order was CREATED at `createdAt`, cursor at `cursor`. */
  const withOrder = (createdAt: number, cursor = createdAt, type: PendingOrderType = 'buy_limit') => {
    const placed = appendPendingOrderCreated(base(createdAt),
      { orderId: OID, type, price: 20000.25, quantity: 2 }, progressAt(createdAt), PISO);
    return { ...placed, cursorUtcMs: cursor };
  };
  /**
   * Cancelled at `terminalAt`. The frontier is raised through that instant
   * first, because the domain refuses to terminalize beyond certified history —
   * so a fixture that skipped it would not describe a state storage can hold.
   */
  const cancelledAt = (createdAt: number, terminalAt: number) =>
    appendPendingOrderCancelled(
      advanceConditionalOrderFrontier(withOrder(createdAt), terminalAt),
      OID, progressAt(terminalAt), PISO);

  const snap = (overrides: Partial<ReplaySnapshot> = {}): ReplaySnapshot => ({
    series: PSERIES, nowUtcMs: PT0, speed: 1, timeframe: '1m', playState: 'paused', bars: [],
    availability: { available: true }, coverageStartUtcMs: null, coverageEndUtcMs: null,
    loading: false, importing: false, error: null, canonicalBarrier: null, ...overrides,
  });
  const gate = (session: BacktestSession | null, overrides: Partial<{
    pending: boolean; safetyBlocked: boolean; rewound: boolean;
  }> = {}) => ({
    pending: overrides.pending ?? false,
    safetyBlocked: overrides.safetyBlocked ?? false,
    activeSession: session,
    projection: session === null ? null : { rewound: overrides.rewound ?? false },
  });

  describe('the display / command split', () => {
    it('reports a FUTURE-created order to commands and to nothing else', () => {
      const session = withOrder(PT0 + 5 * MINUTE_MS, PT0);
      // Command authority sees it: the repository would refuse a second create.
      expect(hasDurableWorkingPendingOrder(session)).toBe(true);
      expect(durableWorkingPendingOrder(session)?.orderId).toBe(OID);
      // Display authority does not. No type, side, price, quantity or Cancel.
      expect(visibleWorkingPendingOrder(session, PT0)).toBeNull();
      expect(chipPendingOrder(session, PT0)).toBeNull();
      expect(canPlacePendingOrder(gate(session), snap())).toBe(false);
      expect(canCancelPendingOrder(gate(session), snap())).toBe(false);
    });

    it('restores every detail once the cursor reaches CREATED', () => {
      const session = withOrder(PT0 + 5 * MINUTE_MS, PT0);
      const at = snap({ nowUtcMs: PT0 + 5 * MINUTE_MS });
      expect(visibleWorkingPendingOrder(session, at.nowUtcMs)).toMatchObject({
        orderId: OID, type: 'buy_limit', price: 20000.25, quantity: 2,
      });
      expect(chipPendingOrder(session, at.nowUtcMs)?.orderId).toBe(OID);
      expect(canCancelPendingOrder(gate(session), at)).toBe(true);
    });

    it('shows a HISTORICAL working order at C<=R<T while refusing to cancel it', () => {
      // Created at C, cancelled at T, cursor rewound to R strictly between them.
      const session = cancelledAt(PT0, PT0 + 10 * MINUTE_MS);
      const R = PT0 + 4 * MINUTE_MS;
      // The line is TRUE about R: the order really was working then.
      expect(visibleWorkingPendingOrder(session, R)?.orderId).toBe(OID);
      // The durable order is terminal, so no detailed chip and no Cancel — and
      // the released rewound semantics block the command in any case.
      expect(hasDurableWorkingPendingOrder(session)).toBe(false);
      expect(chipPendingOrder(session, R)).toBeNull();
      expect(canCancelPendingOrder(gate(session, { rewound: true }), snap({ nowUtcMs: R }))).toBe(false);
      expect(canCancelPendingOrder(gate(session), snap({ nowUtcMs: R }))).toBe(false);
    });

    it('removes the line once the cursor rewinds before CREATED', () => {
      const session = withOrder(PT0 + 5 * MINUTE_MS, PT0);
      expect(visibleWorkingPendingOrder(session, PT0 + 5 * MINUTE_MS - 1)).toBeNull();
      expect(visibleWorkingPendingOrder(session, PT0 + 5 * MINUTE_MS)).not.toBeNull();
    });

    it('answers null for a null session rather than inventing an empty one', () => {
      expect(hasDurableWorkingPendingOrder(null)).toBe(false);
      expect(durableWorkingPendingOrder(null)).toBeNull();
      expect(visibleWorkingPendingOrder(null, PT0)).toBeNull();
      expect(chipPendingOrder(null, PT0)).toBeNull();
      expect(canPlacePendingOrder(gate(null), snap())).toBe(false);
      expect(canCancelPendingOrder(gate(null), snap())).toBe(false);
    });
  });

  describe('placement eligibility', () => {
    it('allows placement on a settled, flat, order-free active session at F', () => {
      // `createBacktestSession` seeds F at the creation cursor, so this IS C == F.
      const session = base(PT0);
      expect(session.conditionalOrderFrontierUtcMs).toBe(PT0);
      expect(canPlacePendingOrder(gate(session), snap({ nowUtcMs: PT0 }))).toBe(true);
    });

    it('refuses a cursor BEHIND the durable frontier and allows one at or beyond it', () => {
      const session = advanceConditionalOrderFrontier(base(PT0), PT0 + 10 * MINUTE_MS);
      expect(canPlacePendingOrder(gate(session), snap({ nowUtcMs: PT0 + 10 * MINUTE_MS - 1 }))).toBe(false);
      expect(canPlacePendingOrder(gate(session), snap({ nowUtcMs: PT0 + 10 * MINUTE_MS }))).toBe(true);
      expect(canPlacePendingOrder(gate(session), snap({ nowUtcMs: PT0 + 11 * MINUTE_MS }))).toBe(true);
    });

    it('refuses a SECOND working order, an open position and a completed session', () => {
      expect(canPlacePendingOrder(gate(withOrder(PT0)), snap())).toBe(false);
      const open = appendBacktestAction(base(PT0), {
        actionVersion: 1, actionId: 'cccccccc-3333-4333-8333-333333333333',
        tradeId: 'dddddddd-4444-4444-8444-444444444444', sessionId: PSID, sequence: 1,
        kind: 'entry', side: 'long', quantity: 1, initialStopPrice: null, clientCreatedAt: PISO,
        fill: {
          decisionUtcMs: PT0, sourceBarStartUtcMs: PT0 - MINUTE_MS, sourceBarCloseUtcMs: PT0,
          price: 20000, basis: 'revealed_1m_close',
        },
      }, progressAt(PT0), PISO);
      expect(canPlacePendingOrder(gate(open), snap())).toBe(false);
      expect(canPlacePendingOrder(gate({ ...base(PT0), status: 'completed' }), snap())).toBe(false);
    });

    it('refuses an unsettled runtime, a held barrier, a rewind, pending and safety block', () => {
      const session = base(PT0);
      const refused: Array<[string, boolean]> = [
        ['loading', canPlacePendingOrder(gate(session), snap({ loading: true }))],
        ['importing', canPlacePendingOrder(gate(session), snap({ importing: true }))],
        ['error', canPlacePendingOrder(gate(session), snap({ error: 'x' }))],
        ['barrier', canPlacePendingOrder(gate(session), snap({ canonicalBarrier: 'action' }))],
        ['fill barrier', canPlacePendingOrder(gate(session), snap({ canonicalBarrier: 'pending_fill' }))],
        ['series', canPlacePendingOrder(gate(session), snap({ series: { ...PSERIES, root: 'ES' } }))],
        ['rewound', canPlacePendingOrder(gate(session, { rewound: true }), snap())],
        ['pending', canPlacePendingOrder(gate(session, { pending: true }), snap())],
        ['blocked', canPlacePendingOrder(gate(session, { safetyBlocked: true }), snap())],
      ];
      expect(refused.filter(([, allowed]) => allowed)).toEqual([]);
    });
  });

  describe('cancel eligibility', () => {
    it('allows cancel for a durable order the cursor can see', () => {
      expect(canCancelPendingOrder(gate(withOrder(PT0)), snap({ nowUtcMs: PT0 }))).toBe(true);
    });

    it('refuses when nothing is working, when rewound, and under every runtime gate', () => {
      const session = withOrder(PT0);
      expect(canCancelPendingOrder(gate(base(PT0)), snap())).toBe(false);
      const refused: Array<[string, boolean]> = [
        ['rewound', canCancelPendingOrder(gate(session, { rewound: true }), snap())],
        ['pending', canCancelPendingOrder(gate(session, { pending: true }), snap())],
        ['blocked', canCancelPendingOrder(gate(session, { safetyBlocked: true }), snap())],
        ['barrier', canCancelPendingOrder(gate(session), snap({ canonicalBarrier: 'action' }))],
        ['loading', canCancelPendingOrder(gate(session), snap({ loading: true }))],
        ['series', canCancelPendingOrder(gate(session), snap({ series: { ...PSERIES, root: 'ES' } }))],
      ];
      expect(refused.filter(([, allowed]) => allowed)).toEqual([]);
    });

    it('does NOT require the cursor to be at or beyond the frontier', () => {
      // Cancel's own K > F case is the controller's certification problem, not a
      // reason to hide the control: the user may always ask.
      const session = withOrder(PT0);
      expect(canCancelPendingOrder(gate(session), snap({ nowUtcMs: PT0 + 30 * MINUTE_MS }))).toBe(true);
    });
  });

  /**
   * B2e-e — PRICE-EDIT eligibility, the fourth distinct question.
   *
   * It shares cancel's cursor-visible-AND-durable requirement, and adds the one
   * thing an edit inherits from PLACEMENT: it may not be admitted behind the
   * durable certification frontier.
   */
  describe('price-edit eligibility', () => {
    it('allows an edit for a durable order the cursor can see', () => {
      expect(canEditPendingOrderPrice(gate(withOrder(PT0)), snap({ nowUtcMs: PT0 }))).toBe(true);
    });

    /*
     * THE DISTINCTION THAT MATTERS. `E > F` is exactly what the controller
     * CERTIFIES — it scans `(F, E]`, raises the frontier, then re-decides — and
     * it is the ordinary state during and after playback. Requiring `E === F`
     * here would make the common case silently undraggable.
     */
    it('stays editable ahead of the frontier, which the controller certifies', () => {
      const session = withOrder(PT0);
      expect(session.conditionalOrderFrontierUtcMs).toBe(PT0);
      for (const ahead of [1, MINUTE_MS, 30 * MINUTE_MS]) {
        expect(canEditPendingOrderPrice(gate(session), snap({ nowUtcMs: PT0 + ahead }))).toBe(true);
      }
    });

    it('refuses only BEHIND the frontier, which no certification can rescue', () => {
      // Created at PT0, frontier certified out to PT0+10m, cursor rewound short
      // of it — but not far enough to be a rewind under the released authority.
      const session = advanceConditionalOrderFrontier(withOrder(PT0), PT0 + 10 * MINUTE_MS);
      expect(canEditPendingOrderPrice(gate(session), snap({ nowUtcMs: PT0 + 10 * MINUTE_MS - 1 }))).toBe(false);
      expect(canEditPendingOrderPrice(gate(session), snap({ nowUtcMs: PT0 + 10 * MINUTE_MS }))).toBe(true);
    });

    it('never offers an edit for a HISTORICAL line or a FUTURE-created order', () => {
      // A line left standing after a rewind past the terminal event is a
      // truthful drawing of the past; there is nothing durable to re-price.
      const historical = cancelledAt(PT0, PT0 + 10 * MINUTE_MS);
      expect(visibleWorkingPendingOrder(historical, PT0 + 4 * MINUTE_MS)?.orderId).toBe(OID);
      expect(canEditPendingOrderPrice(gate(historical), snap({ nowUtcMs: PT0 + 4 * MINUTE_MS }))).toBe(false);
      // An order created ahead of the cursor draws nothing, so there is no line
      // to grab and no edit target either.
      const future = withOrder(PT0 + 5 * MINUTE_MS, PT0);
      expect(canEditPendingOrderPrice(gate(future), snap({ nowUtcMs: PT0 }))).toBe(false);
      expect(canEditPendingOrderPrice(gate(future), snap({ nowUtcMs: PT0 + 5 * MINUTE_MS }))).toBe(true);
    });

    it('refuses with no session, no order, and under every runtime gate', () => {
      const session = withOrder(PT0);
      const refused: Array<[string, boolean]> = [
        ['no session', canEditPendingOrderPrice(gate(null), snap())],
        ['no order', canEditPendingOrderPrice(gate(base(PT0)), snap())],
        ['completed', canEditPendingOrderPrice(gate({ ...session, status: 'completed' }), snap())],
        ['rewound', canEditPendingOrderPrice(gate(session, { rewound: true }), snap())],
        ['pending', canEditPendingOrderPrice(gate(session, { pending: true }), snap())],
        ['blocked', canEditPendingOrderPrice(gate(session, { safetyBlocked: true }), snap())],
        ['barrier', canEditPendingOrderPrice(gate(session), snap({ canonicalBarrier: 'action' }))],
        ['fill barrier', canEditPendingOrderPrice(gate(session), snap({ canonicalBarrier: 'pending_fill' }))],
        ['loading', canEditPendingOrderPrice(gate(session), snap({ loading: true }))],
        ['importing', canEditPendingOrderPrice(gate(session), snap({ importing: true }))],
        ['error', canEditPendingOrderPrice(gate(session), snap({ error: 'x' }))],
        ['series', canEditPendingOrderPrice(gate(session), snap({ series: { ...PSERIES, root: 'ES' } }))],
      ];
      expect(refused.filter(([, allowed]) => allowed)).toEqual([]);
    });

    it('offers an edit for every one of the four order types', () => {
      for (const type of ['buy_limit', 'sell_limit', 'buy_stop', 'sell_stop'] as PendingOrderType[]) {
        expect(canEditPendingOrderPrice(gate(withOrder(PT0, PT0, type)), snap({ nowUtcMs: PT0 }))).toBe(true);
      }
    });
  });

  describe('market-action withholding', () => {
    it('withholds while ANY full-history order works, including a future one', () => {
      expect(isPendingOrderBlockingMarketAction(withOrder(PT0))).toBe(true);
      expect(isPendingOrderBlockingMarketAction(withOrder(PT0 + 5 * MINUTE_MS, PT0))).toBe(true);
    });

    it('stops withholding once the order is terminal, and never withholds without one', () => {
      expect(isPendingOrderBlockingMarketAction(cancelledAt(PT0, PT0))).toBe(false);
      expect(isPendingOrderBlockingMarketAction(base(PT0))).toBe(false);
      expect(isPendingOrderBlockingMarketAction(null)).toBe(false);
    });
  });
});
