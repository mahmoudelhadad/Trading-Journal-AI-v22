import { describe, expect, it } from 'vitest';
import {
  advanceConditionalOrderFrontier, appendBacktestAction, appendCertifiedManualExit, appendMarketEntryWithProtection,
  appendPendingOrderCancelled, appendPendingOrderCreated,
  appendPendingOrderFill, appendPendingOrderReplaced, appendProtectiveOrderCancelled,
  appendProtectiveOrderCreated, appendProtectiveOrderReplaced, appendProtectiveTrigger, calculateClosedTrade, canonicalActionEqual,
  createBacktestSession, projectBacktestSession, resolveProtectiveTriggerDecision,
  upgradeLegacyBacktestSession, upgradeLegacyBacktestSessionV2, validateBacktestAction, validateBacktestSession,
  validateExecutionFill, validateLegacyBacktestSessionV1, validateLegacyBacktestSessionV2, workingPendingOrders,
  type CertifiedManualExit, type MarketEntryWithProtection, type PendingOrderFill, type PendingOrderPlacement, type PendingOrderReplacement,
  type ProtectiveOrderCancellation, type ProtectiveOrderCreation, type ProtectiveOrderReplacement, type ProtectiveTrigger,
} from './backtestSession.js';
import type { BacktestAction, BacktestEntryAction, BacktestSession } from '@apptypes/backtestSession.js';
import type { HistoricalBar } from '@apptypes/marketData.js';
import type { PendingOrderEvent, PendingOrderType } from '@apptypes/pendingOrder.js';
import { workingProtectiveOrders } from './protectiveOrder.js';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ENTRY_ID = '22222222-2222-4222-8222-222222222222';
const EXIT_ID = '33333333-3333-4333-8333-333333333333';
const TRADE_ID = '44444444-4444-4444-8444-444444444444';
const T0 = 1_700_000_040_000;
const ISO = '2026-08-14T12:00:00.000Z';
const progress = (cursorUtcMs = T0) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });
const session = () => createBacktestSession({
  sessionId: SESSION_ID, series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  progress: progress(), createdAt: ISO,
});

const bracketCommand = (overrides: Partial<MarketEntryWithProtection> = {}): MarketEntryWithProtection => ({
  actionId: ENTRY_ID, tradeId: TRADE_ID,
  stopLossProtectiveOrderId: '55000000-0000-4000-8000-000000000001',
  takeProfitProtectiveOrderId: '55000000-0000-4000-8000-000000000002',
  side: 'long', quantity: 2, initialStopPrice: 99,
  fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0,
    price: 100, basis: 'revealed_1m_close' },
  clientCreatedAt: ISO, displayTimeframe: '5m', speed: 2,
  stopLossTicks: 4, takeProfitTicks: 8, ...overrides,
});

describe('Auto-Bracket atomic domain transform', () => {
  it('appends one ordinary Entry and adjacent SL then TP CREATED events in one revision', () => {
    const before = session();
    const after = appendMarketEntryWithProtection(before, bracketCommand(), ISO);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.actions).toHaveLength(1);
    expect(after.actions[0]).toMatchObject({ kind: 'entry', actionId: ENTRY_ID, tradeId: TRADE_ID,
      side: 'long', quantity: 2, initialStopPrice: 99, fill: { price: 100 } });
    expect(after.protectionEvents).toEqual([
      { kind: 'CREATED', protectiveOrderId: '55000000-0000-4000-8000-000000000001', tradeId: TRADE_ID,
        eventUtcMs: T0, type: 'stop_loss', price: 99, capturedReferencePrice: 100 },
      { kind: 'CREATED', protectiveOrderId: '55000000-0000-4000-8000-000000000002', tradeId: TRADE_ID,
        eventUtcMs: T0, type: 'take_profit', price: 102, capturedReferencePrice: 100 },
    ]);
    expect(after.conditionalOrderFrontierUtcMs).toBe(T0);
  });

  it('rejects an off-tick captured fill without exposing a partial result', () => {
    expect(() => appendMarketEntryWithProtection(session(), bracketCommand({
      fill: { ...bracketCommand().fill, price: 100.1 },
    }), ISO)).toThrow('invalid_action');
  });

  it('derives the exact mirrored Short bracket from the captured fill', () => {
    const after = appendMarketEntryWithProtection(session(), bracketCommand({
      side: 'short', initialStopPrice: 101,
    }), ISO);
    expect(after.protectionEvents.map((event) => event.kind === 'CREATED' && event.price))
      .toEqual([101, 98]);
  });

  it('keeps the optional Risk Stop Anchor advisory and derives executable SL only from ticks', () => {
    const after = appendMarketEntryWithProtection(session(), bracketCommand({ initialStopPrice: 98.5 }), ISO);
    expect(after.actions[0]).toMatchObject({ initialStopPrice: 98.5 });
    expect(after.protectionEvents[0]).toMatchObject({ type: 'stop_loss', price: 99 });
  });

  it.each(['NQ', 'ES'] as const)('uses canonical %s tick metadata without advisory prices', (root) => {
    const before = createBacktestSession({
      sessionId: SESSION_ID, series: { root, expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
      progress: progress(), createdAt: ISO,
    });
    const after = appendMarketEntryWithProtection(before, bracketCommand({
      fill: { ...bracketCommand().fill, price: 5000.25 }, initialStopPrice: null,
      stopLossTicks: 3, takeProfitTicks: 5,
    }), ISO);
    expect(after.protectionEvents.map((event) => event.kind === 'CREATED' && event.price))
      .toEqual([4999.5, 5001.5]);
  });

  it('makes Entry and both legs invisible before E and visible together at E', () => {
    const after = appendMarketEntryWithProtection(session(), bracketCommand(), ISO);
    expect(projectBacktestSession(after, T0 - 1).openAggregate).toBeNull();
    expect(projectBacktestSession(after, T0).openAggregate).toMatchObject({ tradeId: TRADE_ID, remainingQuantity: 2 });
    expect(workingProtectiveOrders(after.protectionEvents)).toHaveLength(2);
  });

  it('does not allow either CREATED-at-E leg to trigger at E', () => {
    const after = appendMarketEntryWithProtection(session(), bracketCommand(), ISO);
    expect(resolveProtectiveTriggerDecision(after, {
      t: T0 - 60_000, o: 100, h: 103, l: 98, c: 100, v: 1,
    })).toBeNull();
  });

  it('rejects invalid/missing legs, K < F, pending work, and non-Flat state atomically', () => {
    for (const bad of [
      bracketCommand({ stopLossTicks: 0 }), bracketCommand({ takeProfitTicks: -1 }),
      bracketCommand({ stopLossTicks: undefined as never }), bracketCommand({ takeProfitTicks: undefined as never }),
    ]) expect(() => appendMarketEntryWithProtection(session(), bad, ISO)).toThrow('invalid_action');

    expect(() => appendMarketEntryWithProtection(
      { ...session(), conditionalOrderFrontierUtcMs: T0 + 1 }, bracketCommand(), ISO,
    )).toThrow('behind_frontier');
    const pending = appendPendingOrderCreated(session(), {
      orderId: '56000000-0000-4000-8000-000000000001', type: 'buy_limit', price: 99, quantity: 1,
    }, progress(), ISO);
    expect(() => appendMarketEntryWithProtection(pending, bracketCommand(), ISO)).toThrow('invalid_transition');
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    expect(() => appendMarketEntryWithProtection(open, bracketCommand(), ISO)).toThrow('position_open');
  });

  it('direct-folds K > F only on valid Flat no-conditional state', () => {
    const K = T0 + 60_000;
    const after = appendMarketEntryWithProtection(session(), bracketCommand({
      fill: { ...bracketCommand().fill, decisionUtcMs: K, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: K },
    }), ISO);
    expect(after.conditionalOrderFrontierUtcMs).toBe(K);
  });

  it('feeds bracket-created legs unchanged into drag replacement and independent cancellation', () => {
    const bracket = appendMarketEntryWithProtection(session(), bracketCommand(), ISO);
    const moved = appendProtectiveOrderReplaced(bracket, {
      protectiveOrderId: bracketCommand().stopLossProtectiveOrderId,
      newProtectiveOrderId: '55000000-0000-4000-8000-000000000003',
      price: 98.75, capturedReferencePrice: 100,
    }, progress(), ISO);
    expect(workingProtectiveOrders(moved.protectionEvents).map((order) => [order.type, order.price]))
      .toEqual([['take_profit', 102], ['stop_loss', 98.75]]);
    const cancelled = appendProtectiveOrderCancelled(moved, {
      protectiveOrderId: bracketCommand().takeProfitProtectiveOrderId, tradeId: TRADE_ID,
    }, progress(), ISO);
    expect(workingProtectiveOrders(cancelled.protectionEvents)).toMatchObject([
      { type: 'stop_loss', price: 98.75 },
    ]);
  });

  it('lets a later SL trigger cancel the ordinary bracket sibling', () => {
    const bracket = appendMarketEntryWithProtection(session(), bracketCommand(), ISO);
    const bar = { t: T0, o: 100, h: 100.5, l: 98, c: 99, v: 1 };
    const decision = resolveProtectiveTriggerDecision(bracket, bar)!;
    const after = appendProtectiveTrigger(bracket, {
      protectiveOrderId: bracketCommand().stopLossProtectiveOrderId,
      expectedTradeId: TRADE_ID, expectedSide: 'long', expectedRemainingQuantity: 2,
      expectedSiblingProtectiveOrderId: bracketCommand().takeProfitProtectiveOrderId,
      bar, decision, actionId: '55000000-0000-4000-8000-000000000004', clientCreatedAt: ISO,
      displayTimeframe: '1m', speed: 1,
    }, ISO);
    expect(after.protectionEvents.slice(-2).map((event) => event.kind)).toEqual(['FILLED', 'CANCELLED']);
    expect(projectBacktestSession(after, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
  });

  it('preserves bracket protection on Partial Exit and cancels both legs on Full Exit', () => {
    const bracket = appendMarketEntryWithProtection(session(), bracketCommand(), ISO);
    const partial = appendCertifiedManualExit(bracket, manualExit(bracket, T0, 1), ISO);
    expect(workingProtectiveOrders(partial.protectionEvents)).toHaveLength(2);
    const full = appendCertifiedManualExit(bracket, manualExit(bracket, T0, 2), ISO);
    expect(workingProtectiveOrders(full.protectionEvents)).toHaveLength(0);
    expect(full.protectionEvents.slice(-2).map((event) => event.kind)).toEqual(['CANCELLED', 'CANCELLED']);
  });
});

const AUTO_EXIT_ID = 'a1000000-0000-4000-8000-000000000003';
const TRIGGER_CLOSE = T0 + 60_000;
const triggerBar = (overrides: Partial<HistoricalBar> = {}): HistoricalBar => ({
  t: T0, o: 100, h: 101, l: 99, c: 100, v: 10, ...overrides,
});
const triggerDecision = (
  side: 'long' | 'short', type: ProtectiveOrderCreation['type'], bar = triggerBar(),
) => {
  const triggerPrice = type === 'stop_loss'
    ? side === 'long' ? 99.75 : 100.25
    : side === 'long' ? 100.25 : 99.75;
  const fillPrice = type === 'take_profit' ? triggerPrice
    : side === 'long' ? Math.min(triggerPrice, bar.o) : Math.max(triggerPrice, bar.o);
  return {
    protectiveOrderId: PROTECTION_ID, tradeId: TRADE_ID, type, triggerPrice, fillPrice,
    sourceBarStartUtcMs: bar.t, sourceBarCloseUtcMs: bar.t + 60_000, decisionUtcMs: bar.t + 60_000,
  };
};
const protectiveTriggerCommand = (
  side: 'long' | 'short', type: ProtectiveOrderCreation['type'], bar = triggerBar(),
  sibling: string | null = null, overrides: Partial<ProtectiveTrigger> = {},
): ProtectiveTrigger => ({
  protectiveOrderId: PROTECTION_ID, expectedTradeId: TRADE_ID, expectedSide: side,
  expectedRemainingQuantity: 3, expectedSiblingProtectiveOrderId: sibling,
  bar, decision: triggerDecision(side, type, bar), actionId: AUTO_EXIT_ID,
  clientCreatedAt: ISO, displayTimeframe: '5m', speed: 2, ...overrides,
});
const protectiveReady = (
  side: 'long' | 'short', type: ProtectiveOrderCreation['type'], sibling = false,
) => {
  const open = appendBacktestAction(session(), entry({
    side, quantity: 3, initialStopPrice: side === 'long' ? 99 : 101,
  }), progress(), ISO);
  const triggerPrice = type === 'stop_loss'
    ? side === 'long' ? 99.75 : 100.25
    : side === 'long' ? 100.25 : 99.75;
  const first = appendProtectiveOrderCreated(open, protection({ type, price: triggerPrice,
    capturedReferencePrice: 100 }), progress(), ISO);
  if (!sibling) return first;
  const siblingType = type === 'stop_loss' ? 'take_profit' : 'stop_loss';
  const siblingPrice = siblingType === 'stop_loss'
    ? side === 'long' ? 99.5 : 100.5
    : side === 'long' ? 100.5 : 99.5;
  return appendProtectiveOrderCreated(first, protection({
    protectiveOrderId: PROTECTION_ID_2, type: siblingType, price: siblingPrice,
    capturedReferencePrice: 100,
  }), progress(), ISO);
};

describe('B2e-f3a.2 durable protective trigger domain', () => {
  it.each([
    ['long SL', 'long', 'stop_loss', triggerBar(), 99.75],
    ['short SL', 'short', 'stop_loss', triggerBar(), 100.25],
    ['long TP', 'long', 'take_profit', triggerBar(), 100.25],
    ['short TP', 'short', 'take_profit', triggerBar(), 99.75],
    ['long gapped SL', 'long', 'stop_loss', triggerBar({ o: 99, h: 100, l: 98, c: 99.5 }), 99],
  ] as const)('atomically resolves %s as Exit-All with exact provenance',
    (_label, side, type, bar, fillPrice) => {
      const before = protectiveReady(side, type);
      const after = appendProtectiveTrigger(before, protectiveTriggerCommand(side, type, bar), ISO);
      expect(after).toMatchObject({
        revision: before.revision + 1, cursorUtcMs: TRIGGER_CLOSE,
        conditionalOrderFrontierUtcMs: TRIGGER_CLOSE, displayTimeframe: '5m', speed: 2,
      });
      expect(after.actions[after.actions.length - 1]).toMatchObject({
        kind: 'exit', actionId: AUTO_EXIT_ID, tradeId: TRADE_ID, quantity: 3,
        fill: { decisionUtcMs: TRIGGER_CLOSE, sourceBarStartUtcMs: T0,
          sourceBarCloseUtcMs: TRIGGER_CLOSE, price: fillPrice,
          basis: 'protective_order_trigger', protectiveOrderId: PROTECTION_ID },
      });
      expect(after.protectionEvents[after.protectionEvents.length - 1]).toEqual({
        kind: 'FILLED', protectiveOrderId: PROTECTION_ID,
        eventUtcMs: TRIGGER_CLOSE, actionId: AUTO_EXIT_ID,
      });
      expect(projectBacktestSession(after, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
      expect(validateBacktestSession(after)).toBe(true);
    });

  it('writes FILLED then the exact working sibling CANCELLED and leaves no working protection', () => {
    const before = protectiveReady('long', 'stop_loss', true);
    const after = appendProtectiveTrigger(before,
      protectiveTriggerCommand('long', 'stop_loss', triggerBar(), PROTECTION_ID_2), ISO);
    expect(after.protectionEvents.slice(-2)).toEqual([
      { kind: 'FILLED', protectiveOrderId: PROTECTION_ID, eventUtcMs: TRIGGER_CLOSE, actionId: AUTO_EXIT_ID },
      { kind: 'CANCELLED', protectiveOrderId: PROTECTION_ID_2, eventUtcMs: TRIGGER_CLOSE },
    ]);
    expect(validateBacktestSession(after)).toBe(true);
  });

  it('rejects stale quantity, trade, side, sibling and frontier fingerprints', () => {
    const one = protectiveReady('long', 'stop_loss');
    for (const command of [
      protectiveTriggerCommand('long', 'stop_loss', triggerBar(), null, { expectedRemainingQuantity: 2 }),
      protectiveTriggerCommand('long', 'stop_loss', triggerBar(), null, {
        expectedTradeId: 'a1000000-0000-4000-8000-000000000099',
      }),
      protectiveTriggerCommand('long', 'stop_loss', triggerBar(), null, { expectedSide: 'short' }),
      protectiveTriggerCommand('long', 'stop_loss', triggerBar(), PROTECTION_ID_2),
    ]) expect(() => appendProtectiveTrigger(one, command, ISO)).toThrow('invalid_protection');
    const atT = { ...one, conditionalOrderFrontierUtcMs: TRIGGER_CLOSE };
    expect(validateBacktestSession(atT)).toBe(true);
    expect(() => appendProtectiveTrigger(atT,
      protectiveTriggerCommand('long', 'stop_loss'), ISO)).toThrow('stale_revision');
  });

  it('rejects a non-reproducing candidate and a trigger that is no longer working', () => {
    const ready = protectiveReady('long', 'stop_loss');
    expect(() => appendProtectiveTrigger(ready, protectiveTriggerCommand('long', 'stop_loss',
      triggerBar({ l: 100 })), ISO)).toThrow('protective_trigger_mismatch');
    const cancelled = appendProtectiveOrderCancelled(ready, protectionCancel(), progress(), ISO);
    expect(() => appendProtectiveTrigger(cancelled,
      protectiveTriggerCommand('long', 'stop_loss'), ISO)).toThrow('invalid_protection');
  });
});

const PROTECTION_ID = 'a1000000-0000-4000-8000-000000000001';
const PROTECTION_ID_2 = 'a1000000-0000-4000-8000-000000000002';
const protection = (overrides: Partial<ProtectiveOrderCreation> = {}): ProtectiveOrderCreation => ({
  protectiveOrderId: PROTECTION_ID, tradeId: TRADE_ID, type: 'stop_loss',
  price: 99.75, capturedReferencePrice: 100.13, ...overrides,
});
const protectionCancel = (
  overrides: Partial<ProtectiveOrderCancellation> = {},
): ProtectiveOrderCancellation => ({ protectiveOrderId: PROTECTION_ID, tradeId: TRADE_ID, ...overrides });
const openSession = (side: 'long' | 'short' = 'long') => appendBacktestAction(
  session(), entry({ side, initialStopPrice: side === 'long' ? 99 : 101 }), progress(), ISO,
);

const protectiveEvent = (
  type: ProtectiveOrderCreation['type'], price: number, capturedReferencePrice: number,
  protectiveOrderId = type === 'stop_loss' ? PROTECTION_ID : PROTECTION_ID_2,
) => ({
  kind: 'CREATED' as const, protectiveOrderId, tradeId: TRADE_ID,
  eventUtcMs: T0, type, price, capturedReferencePrice,
});

describe('B2e-f1 side-aware protective sibling history', () => {
  it.each([
    ['valid long SL < TP', 'long', 99.75, 100.25, 100.13, 100.13, true],
    ['invalid long SL >= TP', 'long', 100.25, 100.25, 101, 99, false],
    ['valid short TP < SL', 'short', 100.25, 99.75, 100.13, 100.13, true],
    ['invalid short TP >= SL', 'short', 100.25, 100.25, 100, 101, false],
  ] as const)('%s', (_label, side, stopPrice, takePrice, stopQ, takeQ, expected) => {
    const open = openSession(side);
    expect(validateBacktestSession({
      ...open,
      protectionEvents: [
        protectiveEvent('stop_loss', stopPrice, stopQ),
        protectiveEvent('take_profit', takePrice, takeQ),
      ],
    })).toBe(expected);
  });
});

describe('B2e-f1 A.3 protective create domain', () => {
  it.each([
    ['long SL', 'long', 'stop_loss', 99.75, 100.13],
    ['long TP', 'long', 'take_profit', 100.25, 100.13],
    ['short SL', 'short', 'stop_loss', 100.25, 100.13],
    ['short TP', 'short', 'take_profit', 100, 100.13],
  ] as const)('creates %s from durable position side', (_label, side, type, price, capturedReferencePrice) => {
    const before = openSession(side);
    const after = appendProtectiveOrderCreated(
      before, protection({ type, price, capturedReferencePrice }), progress(), '2026-08-14T12:00:01.000Z',
    );
    expect(after.protectionEvents).toEqual([{
      kind: 'CREATED', protectiveOrderId: PROTECTION_ID, tradeId: TRADE_ID,
      eventUtcMs: T0, type, price, capturedReferencePrice,
    }]);
    expect(after).toMatchObject({ revision: before.revision + 1, updatedAt: '2026-08-14T12:00:01.000Z' });
    expect(validateBacktestSession(after)).toBe(true);
  });

  it('accepts off-tick Q but rejects off-tick price, equality, and the wrong Q side', () => {
    const open = openSession();
    expect(appendProtectiveOrderCreated(open, protection({ capturedReferencePrice: 100.13 }), progress(), ISO)
      .protectionEvents[0]).toMatchObject({ capturedReferencePrice: 100.13 });
    for (const candidate of [
      protection({ price: 99.1 }),
      protection({ price: 100, capturedReferencePrice: 100 }),
      protection({ price: 100.25, capturedReferencePrice: 100 }),
    ]) expect(() => appendProtectiveOrderCreated(open, candidate, progress(), ISO)).toThrow('invalid_protection');
  });

  it('requires the exact durable open trade and a never-used protective identity', () => {
    expect(() => appendProtectiveOrderCreated(session(), protection(), progress(), ISO)).toThrow('invalid_protection');
    expect(() => appendProtectiveOrderCreated(openSession(), protection({
      tradeId: 'a1000000-0000-4000-8000-000000000099',
    }), progress(), ISO)).toThrow('invalid_protection');
    const created = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    const cancelled = appendProtectiveOrderCancelled(created, protectionCancel(), progress(), ISO);
    expect(() => appendProtectiveOrderCreated(cancelled, protection(), progress(), ISO)).toThrow('invalid_protection');
  });

  it('rejects duplicate working types and preserves valid long siblings', () => {
    const first = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    expect(() => appendProtectiveOrderCreated(first, protection({ protectiveOrderId: PROTECTION_ID_2 }), progress(), ISO))
      .toThrow('invalid_protection');
    const paired = appendProtectiveOrderCreated(first, protection({
      protectiveOrderId: PROTECTION_ID_2, type: 'take_profit', price: 100.25,
    }), progress(), ISO);
    expect(paired.protectionEvents).toHaveLength(2);
    expect(validateBacktestSession(paired)).toBe(true);
    const narrowStop = appendProtectiveOrderCreated(openSession(), protection({ price: 99.75 }), progress(), ISO);
    expect(() => appendProtectiveOrderCreated(narrowStop, protection({
      protectiveOrderId: PROTECTION_ID_2, type: 'take_profit', price: 99.5, capturedReferencePrice: 99.25,
    }), progress(), ISO)).toThrow('invalid_protection');
  });

  it.each([
    ['long', 'stop_loss', 99.75, 100.13, 100.25, 100.13],
    ['long', 'take_profit', 100.25, 100.13, 99.75, 100.13],
    ['short', 'stop_loss', 100.25, 100.13, 99.75, 100.13],
    ['short', 'take_profit', 99.75, 100.13, 100.25, 100.13],
  ] as const)('accepts valid %s siblings created %s first', (
    side, firstType, firstPrice, firstQ, secondPrice, secondQ,
  ) => {
    const secondType = firstType === 'stop_loss' ? 'take_profit' : 'stop_loss';
    const first = appendProtectiveOrderCreated(openSession(side), protection({
      type: firstType, price: firstPrice, capturedReferencePrice: firstQ,
    }), progress(), ISO);
    const paired = appendProtectiveOrderCreated(first, protection({
      protectiveOrderId: PROTECTION_ID_2, type: secondType,
      price: secondPrice, capturedReferencePrice: secondQ,
    }), progress(), ISO);
    expect(validateBacktestSession(paired)).toBe(true);
  });

  it.each([
    ['long', 'stop_loss', 100.25, 101, 100.25, 99],
    ['long', 'take_profit', 100.25, 99, 100.25, 101],
    ['short', 'stop_loss', 100.25, 100, 100.25, 101],
    ['short', 'take_profit', 100.25, 101, 100.25, 100],
  ] as const)('rejects equal %s siblings created %s first', (
    side, firstType, firstPrice, firstQ, secondPrice, secondQ,
  ) => {
    const secondType = firstType === 'stop_loss' ? 'take_profit' : 'stop_loss';
    const first = appendProtectiveOrderCreated(openSession(side), protection({
      type: firstType, price: firstPrice, capturedReferencePrice: firstQ,
    }), progress(), ISO);
    expect(() => appendProtectiveOrderCreated(first, protection({
      protectiveOrderId: PROTECTION_ID_2, type: secondType,
      price: secondPrice, capturedReferencePrice: secondQ,
    }), progress(), ISO)).toThrow('invalid_protection');
  });

  it('applies the frozen frontier cases and folds only a forward first leg', () => {
    const open = openSession();
    const advanced = advanceConditionalOrderFrontier(open, T0 + 60_000);
    expect(() => appendProtectiveOrderCreated(advanced, protection(), progress(), ISO)).toThrow('behind_frontier');
    expect(appendProtectiveOrderCreated(open, protection(), progress(), ISO).conditionalOrderFrontierUtcMs).toBe(T0);
    const forward = appendProtectiveOrderCreated(open, protection(), progress(T0 + 60_000), ISO);
    expect(forward.conditionalOrderFrontierUtcMs).toBe(T0 + 60_000);
    expect(forward.revision).toBe(open.revision + 1);
    expect(() => appendProtectiveOrderCreated(
      appendProtectiveOrderCreated(open, protection(), progress(), ISO),
      protection({ protectiveOrderId: PROTECTION_ID_2, type: 'take_profit', price: 100.25 }),
      progress(T0 + 60_000), ISO,
    )).toThrow('frontier_unresolved');
  });
});

describe('B2e-f1 A.3 protective cancel domain', () => {
  const working = () => appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);

  it('cancels only the exact working target at E <= F with one bump and leaves F unchanged', () => {
    const before = working();
    const after = appendProtectiveOrderCancelled(before, protectionCancel(), progress(), '2026-08-14T12:01:00.000Z');
    expect(after.protectionEvents[after.protectionEvents.length - 1]).toEqual({
      kind: 'CANCELLED', protectiveOrderId: PROTECTION_ID, eventUtcMs: T0,
    });
    expect(after.revision).toBe(before.revision + 1);
    expect(after.updatedAt).toBe('2026-08-14T12:01:00.000Z');
    expect(after.conditionalOrderFrontierUtcMs).toBe(before.conditionalOrderFrontierUtcMs);
    const ahead = advanceConditionalOrderFrontier(working(), T0 + 60_000);
    expect(appendProtectiveOrderCancelled(ahead, protectionCancel(), progress(), ISO)
      .conditionalOrderFrontierUtcMs).toBe(T0 + 60_000);
  });

  it('rejects unknown, wrong-trade, already-cancelled, and pre-creation targets without substitution', () => {
    const before = working();
    expect(() => appendProtectiveOrderCancelled(before, protectionCancel({ protectiveOrderId: PROTECTION_ID_2 }), progress(), ISO))
      .toThrow('invalid_protection');
    expect(() => appendProtectiveOrderCancelled(before, protectionCancel({
      tradeId: 'a1000000-0000-4000-8000-000000000099',
    }), progress(), ISO)).toThrow('invalid_protection');
    const after = appendProtectiveOrderCancelled(before, protectionCancel(), progress(), ISO);
    expect(() => appendProtectiveOrderCancelled(after, protectionCancel(), progress(), ISO)).toThrow('invalid_protection');
    const later = appendProtectiveOrderCreated(openSession(), protection(), progress(T0 + 60_000), ISO);
    expect(() => appendProtectiveOrderCancelled(later, protectionCancel(), progress(), ISO)).toThrow('invalid_protection');
  });

  it('refuses E > F and never changes the frontier', () => {
    const before = working();
    expect(() => appendProtectiveOrderCancelled(before, protectionCancel(), progress(T0 + 60_000), ISO))
      .toThrow('frontier_unresolved');
    const certified = advanceConditionalOrderFrontier(before, T0 + 60_000);
    const after = appendProtectiveOrderCancelled(certified, protectionCancel(), progress(T0 + 60_000), ISO);
    expect(after.conditionalOrderFrontierUtcMs).toBe(T0 + 60_000);
  });
});

describe('Replay protective atomic identity replacement', () => {
  const P2 = 'a1000000-0000-4000-8000-000000000009';
  const replacement = (overrides: Partial<ProtectiveOrderReplacement> = {}): ProtectiveOrderReplacement => ({
    protectiveOrderId: PROTECTION_ID, newProtectiveOrderId: P2,
    price: 99.5, capturedReferencePrice: 100.13, ...overrides,
  });

  it('appends contiguous CANCELLED P1 / CREATED P2 with one revision and a new identity', () => {
    const before = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    const after = appendProtectiveOrderReplaced(before, replacement(), progress(), ISO);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.protectionEvents.slice(-2)).toEqual([
      { kind: 'CANCELLED', protectiveOrderId: PROTECTION_ID, eventUtcMs: T0 },
      { kind: 'CREATED', protectiveOrderId: P2, tradeId: TRADE_ID,
        eventUtcMs: T0, type: 'stop_loss', price: 99.5, capturedReferencePrice: 100.13 },
    ]);
    expect(after.conditionalOrderFrontierUtcMs).toBe(before.conditionalOrderFrontierUtcMs);
    expect(after.actions).toEqual(before.actions);
    expect(validateBacktestSession(after)).toBe(true);
  });

  it.each([
    ['long SL alone', 'long', 'stop_loss', 99.75, 99.5, false],
    ['long SL paired', 'long', 'stop_loss', 99.75, 99.5, true],
    ['long TP alone', 'long', 'take_profit', 100.25, 100.5, false],
    ['long TP paired', 'long', 'take_profit', 100.25, 100.5, true],
    ['short SL alone', 'short', 'stop_loss', 100.25, 100.5, false],
    ['short SL paired', 'short', 'stop_loss', 100.25, 100.5, true],
    ['short TP alone', 'short', 'take_profit', 99.75, 99.5, false],
    ['short TP paired', 'short', 'take_profit', 99.75, 99.5, true],
  ] as const)('replaces %s while preserving type/trade/sibling', (
    _label, side, type, oldPrice, newPrice, paired,
  ) => {
    const before = protectiveReady(side, type, paired);
    const siblingBefore = workingProtectiveOrders(before.protectionEvents)
      .find((order) => order.protectiveOrderId !== PROTECTION_ID);
    expect(workingProtectiveOrders(before.protectionEvents)
      .find((order) => order.protectiveOrderId === PROTECTION_ID)?.price).toBe(oldPrice);
    const after = appendProtectiveOrderReplaced(before, replacement({
      price: newPrice, capturedReferencePrice: 100,
    }), progress(), ISO);
    const working = workingProtectiveOrders(after.protectionEvents);
    expect(working.find((order) => order.protectiveOrderId === P2)).toMatchObject({
      tradeId: TRADE_ID, type, price: newPrice, capturedReferencePrice: 100,
    });
    expect(working.find((order) => order.protectiveOrderId === PROTECTION_ID)).toBeUndefined();
    if (paired) expect(working.find((order) => order.protectiveOrderId === siblingBefore!.protectiveOrderId))
      .toEqual(siblingBefore);
    expect(validateBacktestSession(after)).toBe(true);
  });

  it.each([
    ['off tick', { price: 99.6 }],
    ['zero price', { price: 0 }],
    ['negative price', { price: -1 }],
    ['NaN price', { price: Number.NaN }],
    ['infinite price', { price: Number.POSITIVE_INFINITY }],
    ['zero Q', { capturedReferencePrice: 0 }],
    ['negative Q', { capturedReferencePrice: -1 }],
    ['NaN Q', { capturedReferencePrice: Number.NaN }],
    ['invalid P1', { protectiveOrderId: 'bad' }],
    ['invalid P2', { newProtectiveOrderId: 'bad' }],
    ['same identity', { newProtectiveOrderId: PROTECTION_ID }],
    ['unknown P1', { protectiveOrderId: 'a1000000-0000-4000-8000-000000000088' }],
  ] as const)('rejects malformed replacement: %s', (_label, overrides) => {
    const before = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    expect(() => appendProtectiveOrderReplaced(before,
      replacement(overrides as Partial<ProtectiveOrderReplacement>), progress(), ISO))
      .toThrow('invalid_protection');
  });

  it.each([
    ['long SL equals Q', 'long', 'stop_loss', 100, 100],
    ['long SL above Q', 'long', 'stop_loss', 100.25, 100],
    ['long TP equals Q', 'long', 'take_profit', 100, 100],
    ['long TP below Q', 'long', 'take_profit', 99.75, 100],
    ['short SL equals Q', 'short', 'stop_loss', 100, 100],
    ['short SL below Q', 'short', 'stop_loss', 99.75, 100],
    ['short TP equals Q', 'short', 'take_profit', 100, 100],
    ['short TP above Q', 'short', 'take_profit', 100.25, 100],
  ] as const)('enforces strict Q relation: %s', (_label, side, type, price, q) => {
    const before = protectiveReady(side, type);
    expect(() => appendProtectiveOrderReplaced(before, replacement({
      price, capturedReferencePrice: q,
    }), progress(), ISO)).toThrow('invalid_protection');
  });

  it('requires E exactly at F and preserves cursor/view metadata from progress', () => {
    const before = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    expect(() => appendProtectiveOrderReplaced(before, replacement(), progress(T0 + 60_000), ISO))
      .toThrow('frontier_unresolved');
    const certified = advanceConditionalOrderFrontier(before, T0 + 120_000);
    expect(() => appendProtectiveOrderReplaced(certified, replacement(), progress(T0 + 60_000), ISO))
      .toThrow('behind_frontier');
    const after = appendProtectiveOrderReplaced(certified, replacement(), {
      cursorUtcMs: T0 + 120_000, displayTimeframe: '15m', speed: 5,
    }, '2026-08-14T13:00:00.000Z');
    expect(after).toMatchObject({ cursorUtcMs: T0 + 120_000, displayTimeframe: '15m', speed: 5,
      updatedAt: '2026-08-14T13:00:00.000Z', conditionalOrderFrontierUtcMs: T0 + 120_000 });
  });

  it('rejects cancelled and filled P1 and never reuses a P2 identity from history', () => {
    const before = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    const cancelled = appendProtectiveOrderCancelled(before, protectionCancel(), progress(), ISO);
    expect(() => appendProtectiveOrderReplaced(cancelled, replacement(), progress(), ISO))
      .toThrow('invalid_protection');
    const reusedP2 = appendProtectiveOrderCancelled(
      appendProtectiveOrderCreated(openSession(), protection({ protectiveOrderId: P2 }), progress(), ISO),
      { protectiveOrderId: P2, tradeId: TRADE_ID }, progress(), ISO);
    const withP1 = appendProtectiveOrderCreated(reusedP2, protection(), progress(), ISO);
    expect(() => appendProtectiveOrderReplaced(withP1, replacement(), progress(), ISO))
      .toThrow('invalid_protection');
    const filled = appendProtectiveTrigger(protectiveReady('long', 'stop_loss'),
      protectiveTriggerCommand('long', 'stop_loss'), ISO);
    expect(() => appendProtectiveOrderReplaced(filled, replacement(), progress(TRIGGER_CLOSE), ISO))
      .toThrow();
  });

  it('rejects same-price, wrong-side Q and a candidate crossing its unchanged sibling', () => {
    const stop = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    expect(() => appendProtectiveOrderReplaced(stop, replacement({ price: 99.75 }), progress(), ISO))
      .toThrow('invalid_protection');
    expect(() => appendProtectiveOrderReplaced(stop,
      replacement({ price: 100.25, capturedReferencePrice: 100 }), progress(), ISO))
      .toThrow('invalid_protection');
    const pair = appendProtectiveOrderCreated(stop, protection({
      protectiveOrderId: 'a1000000-0000-4000-8000-000000000003', type: 'take_profit', price: 101,
    }), progress(), ISO);
    expect(() => appendProtectiveOrderReplaced(pair,
      replacement({ price: 101.25, capturedReferencePrice: 102 }), progress(), ISO))
      .toThrow('invalid_protection');
  });
});
const entry = (overrides: Partial<BacktestEntryAction> = {}): BacktestEntryAction => ({
  actionVersion: 1, actionId: ENTRY_ID, tradeId: TRADE_ID, sessionId: SESSION_ID, sequence: 1,
  kind: 'entry', side: 'long', quantity: 2, initialStopPrice: 99,
  fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0, price: 100, basis: 'revealed_1m_close' },
  clientCreatedAt: ISO, ...overrides,
});
const exit = (overrides: Partial<Extract<BacktestAction, { kind: 'exit' }>> = {}): Extract<BacktestAction, { kind: 'exit' }> => ({
  actionVersion: 1, actionId: EXIT_ID, tradeId: TRADE_ID, sessionId: SESSION_ID, sequence: 2,
  kind: 'exit', quantity: 2,
  fill: { decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000, price: 102.5, basis: 'revealed_1m_close' },
  clientCreatedAt: ISO, ...overrides,
});

const sameInstantExit = (): Extract<BacktestAction, { kind: 'exit' }> => exit({
  fill: {
    decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000,
    sourceBarCloseUtcMs: T0, price: 100, basis: 'revealed_1m_close',
  },
});

describe('same-instant terminalized protective lifetime validation', () => {
  it('preserves and accepts CREATED(E) then CANCELLED(E) before a full Exit(E)', () => {
    const created = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    const cancelled = appendProtectiveOrderCancelled(created, protectionCancel(), progress(), ISO);
    const after = appendBacktestAction(cancelled, sameInstantExit(), progress(), ISO);

    expect(after.protectionEvents).toEqual([
      protectiveEvent('stop_loss', 99.75, 100.13),
      { kind: 'CANCELLED', protectiveOrderId: PROTECTION_ID, eventUtcMs: T0 },
    ]);
    expect(projectBacktestSession(after, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
    expect(validateBacktestSession(after)).toBe(true);
  });

  it('rejects a still-WORKING CREATED(E) lifecycle when the position fully closes at E', () => {
    const working = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    const candidate: BacktestSession = {
      ...working, revision: working.revision + 1,
      actions: [...working.actions, sameInstantExit()],
    };

    expect(validateBacktestSession(candidate)).toBe(false);
  });

  it('preserves a CREATED/CANCELLED lifecycle strictly before the closing instant', () => {
    const created = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    const cancelled = appendProtectiveOrderCancelled(created, protectionCancel(), progress(), ISO);
    const after = appendBacktestAction(cancelled, exit(), progress(T0 + 60_000), ISO);

    expect(after.protectionEvents).toEqual(cancelled.protectionEvents);
    expect(validateBacktestSession(after)).toBe(true);
  });

  it('does not associate a same-instant terminalized lifecycle with a different trade span', () => {
    const created = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
    const cancelled = appendProtectiveOrderCancelled(created, protectionCancel(), progress(), ISO);
    const candidate: BacktestSession = {
      ...cancelled,
      protectionEvents: cancelled.protectionEvents.map((event) => event.kind === 'CREATED'
        ? { ...event, tradeId: 'a1000000-0000-4000-8000-000000000099' }
        : event),
      actions: [...cancelled.actions, sameInstantExit()],
    };

    expect(validateBacktestSession(candidate)).toBe(false);
  });
});

const MANUAL_EXIT_ID = 'a3000000-0000-4000-8000-000000000001';
const manualReady = (pair = false, frontierUtcMs = T0): BacktestSession => {
  const first = appendProtectiveOrderCreated(openSession(), protection(), progress(), ISO);
  const ready = pair ? appendProtectiveOrderCreated(first, protection({
    protectiveOrderId: PROTECTION_ID_2, type: 'take_profit', price: 100.25,
  }), progress(), ISO) : first;
  return frontierUtcMs === T0 ? ready : advanceConditionalOrderFrontier(ready, frontierUtcMs);
};
const manualExit = (
  before: BacktestSession, decisionUtcMs: number, exitQuantity: number,
  overrides: Partial<CertifiedManualExit> = {},
): CertifiedManualExit => ({
  actionId: MANUAL_EXIT_ID,
  expectedTradeId: TRADE_ID,
  expectedSide: 'long',
  expectedRemainingQuantity: 2,
  exitQuantity,
  decisionUtcMs,
  fill: {
    decisionUtcMs,
    sourceBarStartUtcMs: decisionUtcMs - 60_000,
    sourceBarCloseUtcMs: decisionUtcMs,
    price: 101,
    basis: 'revealed_1m_close',
  },
  clientCreatedAt: ISO,
  displayTimeframe: '5m',
  speed: 2,
  expectedProtectionEventCount: before.protectionEvents.length,
  expectedWorkingProtectiveOrderIds: before.protectionEvents
    .filter((event) => event.kind === 'CREATED')
    .map((event) => event.protectiveOrderId),
  ...overrides,
});

describe('B2e-f3a.3 certified manual Exit domain', () => {
  it.each([
    ['SL', false], ['SL+TP', true],
  ] as const)('blocks generic Exit and Scale-In while %s works', (_label, pair) => {
    const before = manualReady(pair);
    expect(() => appendBacktestAction(before, exit({ quantity: 1 }), progress(T0 + 60_000), ISO))
      .toThrow('protective_certification_required');
    expect(() => appendBacktestAction(before, entry({
      actionId: EXIT_ID, sequence: 2, quantity: 1,
    }), progress(), ISO)).toThrow('protection_working');
  });

  it('blocks generic Exit and Scale-In with TP as the only working leg', () => {
    const before = appendProtectiveOrderCreated(openSession(), protection({
      type: 'take_profit', price: 100.25,
    }), progress(), ISO);
    expect(() => appendBacktestAction(before, exit({ quantity: 1 }), progress(T0 + 60_000), ISO))
      .toThrow('protective_certification_required');
    expect(() => appendBacktestAction(before, entry({ actionId: EXIT_ID, sequence: 2 }), progress(), ISO))
      .toThrow('protection_working');
  });

  it('preserves ordinary Exit and Scale-In when protection is absent', () => {
    const open = openSession();
    expect(appendBacktestAction(open, exit({ quantity: 1 }), progress(T0 + 60_000), ISO).actions).toHaveLength(2);
    expect(appendBacktestAction(open, entry({ actionId: EXIT_ID, sequence: 2, quantity: 1 }), progress(), ISO)
      .actions).toHaveLength(2);
  });

  it.each([
    ['E < F', T0 + 120_000, T0],
    ['E == F', T0, T0],
    ['E > F', T0, T0 + 60_000],
  ] as const)('partial %s preserves protection and applies max(F,E)', (_label, frontier, decision) => {
    const before = manualReady(false, frontier);
    const after = appendCertifiedManualExit(before, manualExit(before, decision, 1), ISO);
    expect(after).toMatchObject({
      revision: before.revision + 1, cursorUtcMs: decision,
      conditionalOrderFrontierUtcMs: Math.max(frontier, decision), displayTimeframe: '5m', speed: 2,
    });
    expect(after.protectionEvents).toEqual(before.protectionEvents);
    expect(projectBacktestSession(after, Number.MAX_SAFE_INTEGER).openAggregate?.remainingQuantity).toBe(1);
  });

  it.each([
    ['E < F', T0 + 120_000, T0 + 60_000],
    ['E == F', T0 + 60_000, T0 + 60_000],
    ['E > F', T0, T0 + 60_000],
  ] as const)('full %s cancels every leg in CREATED order atomically', (_label, frontier, decision) => {
    const before = manualReady(true, frontier);
    const after = appendCertifiedManualExit(before, manualExit(before, decision, 2), ISO);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.conditionalOrderFrontierUtcMs).toBe(Math.max(frontier, decision));
    expect(after.protectionEvents.slice(-2)).toEqual([
      { kind: 'CANCELLED', protectiveOrderId: PROTECTION_ID, eventUtcMs: decision },
      { kind: 'CANCELLED', protectiveOrderId: PROTECTION_ID_2, eventUtcMs: decision },
    ]);
    expect(projectBacktestSession(after, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
    expect(validateBacktestSession(after)).toBe(true);
  });

  it('rejects stale command protection fingerprints', () => {
    const before = manualReady(true);
    const E = T0 + 60_000;
    for (const command of [
      manualExit(before, E, 1, { expectedTradeId: 'a3000000-0000-4000-8000-000000000099' }),
      manualExit(before, E, 1, { expectedSide: 'short' }),
      manualExit(before, E, 1, { expectedRemainingQuantity: 1 }),
      manualExit(before, E, 1, { expectedWorkingProtectiveOrderIds: [PROTECTION_ID] }),
    ]) expect(() => appendCertifiedManualExit(before, command, ISO)).toThrow('invalid_protection');
  });
});

describe('Backtest session domain', () => {
  it('creates an explicit active session with immutable 1m series facts', () => {
    expect(session()).toEqual(expect.objectContaining({ schemaVersion: 5, orderEvents: [], protectionEvents: [], sessionId: SESSION_ID, status: 'active', revision: 1, actions: [], startedAtReplayUtcMs: T0 }));
    // A fresh session has crossed nothing, so its creation cursor IS its frontier.
    expect(session().conditionalOrderFrontierUtcMs).toBe(T0);
    expect(session().series).toEqual({ root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' });
  });

  it('accepts flat → entry → full exit and many sequential trades', () => {
    const afterEntry = appendBacktestAction(session(), entry(), progress(), ISO);
    const afterExit = appendBacktestAction(afterEntry, exit(), progress(T0 + 60_000), ISO);
    expect(afterExit.revision).toBe(3);
    expect(projectBacktestSession(afterExit).openPosition).toBeNull();
    expect(projectBacktestSession(afterExit).closedTrades).toHaveLength(1);
  });

  // B2c Phase 2 authorized transition-language evolution. Released v1.8.0 also
  // rejected same-side Scale In and partial Exit; both are now legal and are
  // asserted as such at the end of this test. Everything else stays illegal.
  it('rejects exit while flat, over-Exit, and foreign-trade overlap', () => {
    expect(() => appendBacktestAction(session(), exit(), progress(), ISO)).toThrow('invalid');
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    expect(() => appendBacktestAction(open, exit({ quantity: 3 }), progress(T0 + 60_000), ISO)).toThrow('invalid');
    expect(() => appendBacktestAction(open, entry({
      actionId: EXIT_ID, sequence: 2, tradeId: '66666666-6666-4666-8666-666666666666',
    }), progress(), ISO)).toThrow('invalid');
    expect(appendBacktestAction(open, entry({ actionId: EXIT_ID, sequence: 2 }), progress(), ISO).actions).toHaveLength(2);
    expect(appendBacktestAction(open, exit({ quantity: 1 }), progress(T0 + 60_000), ISO).actions).toHaveLength(2);
  });

  it('requires positive safe whole-contract quantity', () => {
    for (const quantity of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(validateBacktestAction(entry({ quantity }), 'NQ')).toBe(false);
    }
  });

  it('validates optional initial stops as immutable side-correct tick-aligned risk anchors', () => {
    expect(validateBacktestAction(entry({ initialStopPrice: null }), 'NQ')).toBe(true);
    expect(validateBacktestAction(entry({ initialStopPrice: 99.25 }), 'NQ')).toBe(true);
    expect(validateBacktestAction(entry({ initialStopPrice: 99.1 }), 'NQ')).toBe(false);
    expect(validateBacktestAction(entry({ initialStopPrice: 100 }), 'NQ')).toBe(false);
    expect(validateBacktestAction(entry({ initialStopPrice: 101 }), 'NQ')).toBe(false);
    expect(validateBacktestAction(entry({ side: 'short', initialStopPrice: 101 }), 'NQ')).toBe(true);
  });

  it('calculates NQ long points, ticks, gross P/L, risk, and R independently', () => {
    expect(calculateClosedTrade('NQ', entry(), exit())).toMatchObject({ points: 2.5, ticks: 10, grossPL: 100, initialRisk: 40, rMultiple: 2.5 });
  });

  it('calculates ES short values and null risk/R without a stop', () => {
    const short = entry({ side: 'short', quantity: 3, initialStopPrice: null, fill: { ...entry().fill, price: 5500 } });
    const close = exit({ quantity: 3, fill: { ...exit().fill, price: 5498.5 } });
    expect(calculateClosedTrade('ES', short, close)).toMatchObject({ points: 1.5, ticks: 6, grossPL: 225, initialRisk: null, rMultiple: null });
  });

  it('uses exact stored fill prices without rounding', () => {
    const preciseExit = exit({ fill: { ...exit().fill, price: 100.123456789 } });
    expect(calculateClosedTrade('NQ', entry(), preciseExit).points).toBe(0.12345678900000223);
  });

  it('projects rewind without deleting future canonical history', () => {
    const completedTrade = appendBacktestAction(appendBacktestAction(session(), entry(), progress(), ISO), exit(), progress(T0 + 60_000), ISO);
    const projection = projectBacktestSession(completedTrade, T0);
    expect(projection.rewound).toBe(true);
    expect(projection.visibleActions).toEqual([completedTrade.actions[0]]);
    expect(completedTrade.actions).toHaveLength(2);
    expect(projection.highWaterMarkUtcMs).toBe(T0 + 60_000);
  });

  it('preserves same-decision-time actions by sequence order', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    const sameTimeExit = exit({ fill: { ...exit().fill, decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0 } });
    const flat = appendBacktestAction(open, sameTimeExit, progress(), ISO);
    expect(projectBacktestSession(flat).visibleActions.map((action) => action.sequence)).toEqual([1, 2]);
  });

  it('rejects a mutation whose decision predates the action high-water mark', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    expect(() => appendBacktestAction(open, exit({ fill: {
      ...exit().fill, decisionUtcMs: T0 - 1, sourceBarStartUtcMs: T0 - 60_001, sourceBarCloseUtcMs: T0 - 1,
    } }), progress(T0 - 1), ISO)).toThrow('rewound');
  });

  it('compares every canonical action field structurally', () => {
    expect(canonicalActionEqual(entry(), { ...entry() })).toBe(true);
    expect(canonicalActionEqual(entry(), entry({ quantity: 3 }))).toBe(false);
    expect(canonicalActionEqual(entry(), entry({ fill: { ...entry().fill, price: 100.25 } }))).toBe(false);
    expect(canonicalActionEqual(entry(), entry({ clientCreatedAt: '2026-08-14T12:00:01.000Z' }))).toBe(false);
    expect(canonicalActionEqual(entry(), entry({ initialStopPrice: null }))).toBe(false);
  });

  it('rejects completed sessions with an open position', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    expect(validateBacktestSession({ ...open, status: 'completed' } as BacktestSession)).toBe(false);
  });

  it('requires unique action IDs and unique entry trade IDs', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    expect(validateBacktestSession({ ...open, actions: [open.actions[0], { ...open.actions[0], sequence: 2 }] })).toBe(false);
    const flat = appendBacktestAction(open, exit(), progress(T0 + 60_000), ISO);
    const reusedTrade = entry({ actionId: '55555555-5555-4555-8555-555555555555', sequence: 3 });
    expect(() => appendBacktestAction(flat, reusedTrade, progress(T0 + 60_000), ISO)).toThrow();
  });

  it('rejects rewound command progress even when the action decision equals the high-water mark', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    const sameTimeExit = exit({ fill: { ...exit().fill, decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0 } });
    expect(() => appendBacktestAction(open, sameTimeExit, progress(T0 - 1), ISO)).toThrow('rewound');
    expect(appendBacktestAction(open, sameTimeExit, progress(T0), ISO).actions).toHaveLength(2);
  });

  it('requires submitted progress cursor to equal the action decision cursor', () => {
    expect(() => appendBacktestAction(session(), entry(), progress(T0 + 1), ISO)).toThrow('invalid_action');
  });

  it('rejects unknown persisted properties at every frozen schema-v1 object boundary', () => {
    const base = session();
    expect(validateBacktestSession({ ...base, unknown: true })).toBe(false);
    expect(validateBacktestSession({ ...base, series: { ...base.series, unknown: true } })).toBe(false);
    expect(validateBacktestAction({ ...entry(), unknown: true }, 'NQ')).toBe(false);
    expect(validateBacktestAction({ ...exit(), unknown: true }, 'NQ')).toBe(false);
    expect(validateBacktestAction({ ...entry(), fill: { ...entry().fill, unknown: true } }, 'NQ')).toBe(false);
  });
});

const V18_OPEN_SESSION_ID = '9a000000-0000-4000-8000-000000000001';
const V18_OPEN_ENTRY_ID = '9a000000-0000-4000-8000-000000000002';
const V18_OPEN_TRADE_ID = '9a000000-0000-4000-8000-000000000003';
const V18_OPEN_T0 = 1_712_345_700_000;
const V18_OPEN_CREATED_AT = '2026-08-14T11:58:00.000Z';
const V18_OPEN_CLIENT_AT = '2026-08-14T11:58:47.321Z';
const V18_OPEN_FILL = {
  decisionUtcMs: V18_OPEN_T0,
  sourceBarStartUtcMs: V18_OPEN_T0 - 60_000,
  sourceBarCloseUtcMs: V18_OPEN_T0,
  price: 20100.75,
  basis: 'revealed_1m_close',
} as const;
const V18_OPEN_ENTRY: BacktestEntryAction = {
  actionVersion: 1, actionId: V18_OPEN_ENTRY_ID, tradeId: V18_OPEN_TRADE_ID, sessionId: V18_OPEN_SESSION_ID,
  sequence: 1, kind: 'entry', side: 'short', quantity: 5, initialStopPrice: 20125.25,
  fill: { ...V18_OPEN_FILL }, clientCreatedAt: V18_OPEN_CLIENT_AT,
};

const V18_CLOSED_SESSION_ID = '9b000000-0000-4000-8000-000000000001';
const V18_CLOSED_ENTRY_ID = '9b000000-0000-4000-8000-000000000002';
const V18_CLOSED_EXIT_ID = '9b000000-0000-4000-8000-000000000003';
const V18_CLOSED_TRADE_ID = '9b000000-0000-4000-8000-000000000004';
const V18_CLOSED_T0 = 1_712_400_000_000;
const V18_CLOSED_CREATED_AT = '2026-08-14T12:10:00.000Z';

const V18_ES_SESSION_ID = '9c000000-0000-4000-8000-000000000001';
const V18_ES_ENTRY_ID = '9c000000-0000-4000-8000-000000000002';
const V18_ES_EXIT_ID = '9c000000-0000-4000-8000-000000000003';
const V18_ES_TRADE_ID = '9c000000-0000-4000-8000-000000000004';
const V18_ES_T0 = 1_712_500_000_000 - (1_712_500_000_000 % 60_000);
const V18_ES_CREATED_AT = '2026-08-14T12:20:00.000Z';

describe('Released v1.8.0 characterization (B2c Phase 0)', () => {
  it('freezes the legacy one-Entry open position, its exact identity, and the Complete barrier', () => {
    const flat = createBacktestSession({
      sessionId: V18_OPEN_SESSION_ID,
      series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
      progress: { cursorUtcMs: V18_OPEN_T0, displayTimeframe: '1m', speed: 1 },
      createdAt: V18_OPEN_CREATED_AT,
    });
    const open = appendBacktestAction(
      flat, V18_OPEN_ENTRY, { cursorUtcMs: V18_OPEN_T0, displayTimeframe: '1m', speed: 1 }, V18_OPEN_CLIENT_AT,
    );
    const projection = projectBacktestSession(open);

    expect(open.actions).toHaveLength(1);
    expect(open.actions.filter((action) => action.kind === 'entry')).toHaveLength(1);
    expect(projection.visibleActions.filter((action) => action.kind === 'entry')).toHaveLength(1);

    expect(projection.openPosition).toBe(open.actions[0]);
    expect(projection.openPosition).toEqual({
      actionVersion: 1, actionId: V18_OPEN_ENTRY_ID, tradeId: V18_OPEN_TRADE_ID, sessionId: V18_OPEN_SESSION_ID,
      sequence: 1, kind: 'entry', side: 'short', quantity: 5, initialStopPrice: 20125.25,
      fill: {
        decisionUtcMs: V18_OPEN_T0, sourceBarStartUtcMs: V18_OPEN_T0 - 60_000, sourceBarCloseUtcMs: V18_OPEN_T0,
        price: 20100.75, basis: 'revealed_1m_close',
      },
      clientCreatedAt: V18_OPEN_CLIENT_AT,
    });
    expect(projection.openPosition?.quantity).toBe(V18_OPEN_ENTRY.quantity);
    expect(projection.openPosition?.side).toBe('short');
    expect(projection.openPosition?.initialStopPrice).toBe(20125.25);
    expect(projection.openPosition?.fill.price).toBe(20100.75);
    expect(projection.closedTrades).toEqual([]);
    expect(projection.highWaterMarkUtcMs).toBe(V18_OPEN_T0);
    expect(projection.rewound).toBe(false);

    expect(open.status).toBe('active');
    expect(open.revision).toBe(2);
    expect(validateBacktestSession(open)).toBe(true);
    expect(validateBacktestSession({ ...open, status: 'completed' } as BacktestSession)).toBe(false);
  });

  it('freezes the legacy flat → Entry → equal-quantity Exit → flat closed-trade snapshot', () => {
    const entryAction: BacktestEntryAction = {
      actionVersion: 1, actionId: V18_CLOSED_ENTRY_ID, tradeId: V18_CLOSED_TRADE_ID, sessionId: V18_CLOSED_SESSION_ID,
      sequence: 1, kind: 'entry', side: 'long', quantity: 4, initialStopPrice: 19995.25,
      fill: {
        decisionUtcMs: V18_CLOSED_T0, sourceBarStartUtcMs: V18_CLOSED_T0 - 60_000, sourceBarCloseUtcMs: V18_CLOSED_T0,
        price: 20000.25, basis: 'revealed_1m_close',
      },
      clientCreatedAt: '2026-08-14T12:10:30.000Z',
    };
    const exitAction: Extract<BacktestAction, { kind: 'exit' }> = {
      actionVersion: 1, actionId: V18_CLOSED_EXIT_ID, tradeId: V18_CLOSED_TRADE_ID, sessionId: V18_CLOSED_SESSION_ID,
      sequence: 2, kind: 'exit', quantity: 4,
      fill: {
        decisionUtcMs: V18_CLOSED_T0 + 60_000, sourceBarStartUtcMs: V18_CLOSED_T0,
        sourceBarCloseUtcMs: V18_CLOSED_T0 + 60_000, price: 20010.25, basis: 'revealed_1m_close',
      },
      clientCreatedAt: '2026-08-14T12:11:30.000Z',
    };
    const flat = createBacktestSession({
      sessionId: V18_CLOSED_SESSION_ID,
      series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
      progress: { cursorUtcMs: V18_CLOSED_T0, displayTimeframe: '1m', speed: 1 },
      createdAt: V18_CLOSED_CREATED_AT,
    });
    const open = appendBacktestAction(
      flat, entryAction, { cursorUtcMs: V18_CLOSED_T0, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:10:30.000Z',
    );
    expect(projectBacktestSession(open).openPosition).toBe(open.actions[0]);
    const closed = appendBacktestAction(
      open, exitAction, { cursorUtcMs: V18_CLOSED_T0 + 60_000, displayTimeframe: '1m', speed: 1 },
      '2026-08-14T12:11:30.000Z',
    );
    const projection = projectBacktestSession(closed);

    expect(projection.closedTrades).toHaveLength(1);
    const [trade] = projection.closedTrades;
    expect(trade.tradeId).toBe(V18_CLOSED_TRADE_ID);
    expect(trade.side).toBe('long');
    expect(trade.quantity).toBe(4);
    expect(trade.entry).toBe(closed.actions[0]);
    expect(trade.exit).toBe(closed.actions[1]);
    expect(trade.entry.fill).toEqual({
      decisionUtcMs: V18_CLOSED_T0, sourceBarStartUtcMs: V18_CLOSED_T0 - 60_000, sourceBarCloseUtcMs: V18_CLOSED_T0,
      price: 20000.25, basis: 'revealed_1m_close',
    });
    expect(trade.exit.fill).toEqual({
      decisionUtcMs: V18_CLOSED_T0 + 60_000, sourceBarStartUtcMs: V18_CLOSED_T0,
      sourceBarCloseUtcMs: V18_CLOSED_T0 + 60_000, price: 20010.25, basis: 'revealed_1m_close',
    });
    expect(trade.points).toBe(10);
    expect(trade.ticks).toBe(40);
    expect(trade.grossPL).toBe(800);
    expect(trade.initialRisk).toBe(400);
    expect(trade.rMultiple).toBe(2);

    expect(projection.openPosition).toBeNull();
    expect(closed.status).toBe('active');
    expect(closed.revision).toBe(3);
    expect(validateBacktestSession({ ...closed, status: 'completed' } as BacktestSession)).toBe(true);
    expect(projectBacktestSession(closed, Number.MAX_SAFE_INTEGER).openPosition).toBeNull();
    expect(projectBacktestSession(closed, Number.MAX_SAFE_INTEGER).closedTrades).toHaveLength(1);
  });

  it('freezes the exact legacy numeric path for a single-Entry single-full-Exit ES short episode', () => {
    const entryAction: BacktestEntryAction = {
      actionVersion: 1, actionId: V18_ES_ENTRY_ID, tradeId: V18_ES_TRADE_ID, sessionId: V18_ES_SESSION_ID,
      sequence: 1, kind: 'entry', side: 'short', quantity: 3, initialStopPrice: 5503.25,
      fill: {
        decisionUtcMs: V18_ES_T0, sourceBarStartUtcMs: V18_ES_T0 - 60_000, sourceBarCloseUtcMs: V18_ES_T0,
        price: 5500.75, basis: 'revealed_1m_close',
      },
      clientCreatedAt: '2026-08-14T12:20:30.000Z',
    };
    const exitAction: Extract<BacktestAction, { kind: 'exit' }> = {
      actionVersion: 1, actionId: V18_ES_EXIT_ID, tradeId: V18_ES_TRADE_ID, sessionId: V18_ES_SESSION_ID,
      sequence: 2, kind: 'exit', quantity: 3,
      fill: {
        decisionUtcMs: V18_ES_T0 + 60_000, sourceBarStartUtcMs: V18_ES_T0,
        sourceBarCloseUtcMs: V18_ES_T0 + 60_000, price: 5495.25, basis: 'revealed_1m_close',
      },
      clientCreatedAt: '2026-08-14T12:21:30.000Z',
    };
    const flat = createBacktestSession({
      sessionId: V18_ES_SESSION_ID,
      series: { root: 'ES', expiryYear: 2026, expiryMonth: 12, timeframe: '1m' },
      progress: { cursorUtcMs: V18_ES_T0, displayTimeframe: '1m', speed: 1 },
      createdAt: V18_ES_CREATED_AT,
    });
    const closed = appendBacktestAction(
      appendBacktestAction(flat, entryAction, { cursorUtcMs: V18_ES_T0, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:20:30.000Z'),
      exitAction, { cursorUtcMs: V18_ES_T0 + 60_000, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:21:30.000Z',
    );

    const direct = calculateClosedTrade('ES', entryAction, exitAction);
    const [projected] = projectBacktestSession(closed).closedTrades;

    for (const trade of [direct, projected]) {
      expect(Object.is(trade.points, 5.5)).toBe(true);
      expect(Object.is(trade.ticks, 22)).toBe(true);
      expect(Object.is(trade.grossPL, 825)).toBe(true);
      expect(Object.is(trade.initialRisk, 375)).toBe(true);
      expect(Object.is(trade.rMultiple, 2.2)).toBe(true);
      expect(trade.quantity).toBe(3);
      expect(trade.side).toBe('short');
      expect(trade.tradeId).toBe(V18_ES_TRADE_ID);
    }
    expect(projected.points).toBe(direct.points);
    expect(projected.grossPL).toBe(direct.grossPL);
    expect(projected.initialRisk).toBe(direct.initialRisk);
    expect(projected.rMultiple).toBe(direct.rMultiple);
  });
});

const SCALE_SESSION_ID = '8d000000-0000-4000-8000-000000000001';
const SCALE_TRADE_ID = '8d000000-0000-4000-8000-00000000000f';
const SCALE_T0 = 1_712_600_000_000 - (1_712_600_000_000 % 60_000);
const SCALE_ISO = '2026-08-14T13:00:00.000Z';

interface ScaleLeg { kind: 'entry' | 'exit'; quantity: number; price: number }

const scaledSession = (
  root: 'NQ' | 'ES',
  side: 'long' | 'short',
  legs: readonly ScaleLeg[],
  initialStopPrice: number | null = null,
  decisionStepMs = 60_000,
): BacktestSession => ({
  schemaVersion: 5, sessionId: SCALE_SESSION_ID,
  series: { root, expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  status: 'active', createdAt: SCALE_ISO, updatedAt: SCALE_ISO,
  startedAtReplayUtcMs: SCALE_T0, cursorUtcMs: SCALE_T0 + legs.length * 60_000,
  displayTimeframe: '1m', speed: 1, revision: legs.length + 1,
  actions: legs.map((leg, index) => {
    const decisionUtcMs = SCALE_T0 + index * decisionStepMs;
    const base = {
      actionVersion: 1 as const,
      actionId: `8d000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      tradeId: SCALE_TRADE_ID, sessionId: SCALE_SESSION_ID, sequence: index + 1,
      quantity: leg.quantity,
      fill: {
        decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000, sourceBarCloseUtcMs: decisionUtcMs,
        price: leg.price, basis: 'revealed_1m_close' as const,
      },
      clientCreatedAt: SCALE_ISO,
    };
    return leg.kind === 'entry'
      ? { ...base, kind: 'entry' as const, side, initialStopPrice }
      : { ...base, kind: 'exit' as const };
  }),
  orderEvents: [], protectionEvents: [],
  conditionalOrderFrontierUtcMs: SCALE_T0,
});
const atLeg = (session: BacktestSession, index: number) => projectBacktestSession(session, SCALE_T0 + index * 60_000);

const EXAMPLE_A: readonly ScaleLeg[] = [
  { kind: 'entry', quantity: 1, price: 20000 }, { kind: 'entry', quantity: 2, price: 20001.5 },
  { kind: 'exit', quantity: 1, price: 20003 }, { kind: 'exit', quantity: 2, price: 19999 },
];
const EXAMPLE_B: readonly ScaleLeg[] = [
  { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1, price: 20002 },
  { kind: 'entry', quantity: 3, price: 20001.25 }, { kind: 'exit', quantity: 2, price: 20003.25 },
  { kind: 'exit', quantity: 2, price: 19999.75 },
];
const EXAMPLE_C: readonly ScaleLeg[] = [
  { kind: 'entry', quantity: 1, price: 20010 }, { kind: 'entry', quantity: 1, price: 20008.5 },
  { kind: 'exit', quantity: 1, price: 20006 }, { kind: 'exit', quantity: 1, price: 20012 },
];
const EXAMPLE_D: readonly ScaleLeg[] = [
  { kind: 'entry', quantity: 2, price: 5000 }, { kind: 'entry', quantity: 1, price: 5002.25 },
  { kind: 'exit', quantity: 1, price: 5004 }, { kind: 'entry', quantity: 2, price: 5001.25 },
  { kind: 'exit', quantity: 4, price: 5003 },
];

describe('B2c Phase 1 — RFC worked examples', () => {
  it('Example A — NQ long scale-in then two exits', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_A, 19995);
    expect(atLeg(session, 1).openAggregate?.weightedAverageEntryPrice).toBe(20001);
    expect(atLeg(session, 2).openAggregate?.realizedGrossPL).toBe(40);
    const [trade] = projectBacktestSession(session).closedTrades;
    expect(trade.weightedEntryPrice).toBe(20001);
    expect(trade.weightedExitPrice).toBe(60001 / 3);
    expect(trade.points).toBe(-2 / 3);
    expect(trade.ticks).toBe(-8 / 3);
    expect(trade.grossPL).toBe(-40);
    expect(trade.initialRisk).toBe(360);
    expect(trade.rMultiple).toBe(-1 / 9);
    expect(trade.quantity).toBe(3);
  });

  it('Example B — NQ long partial exit then scale-in', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_B, 19995);
    expect(atLeg(session, 1).openAggregate?.realizedGrossPL).toBe(40);
    expect(atLeg(session, 2).openAggregate?.weightedAverageEntryPrice).toBe(20000.9375);
    const [trade] = projectBacktestSession(session).closedTrades;
    expect(trade.weightedEntryPrice).toBe(20000.75);
    expect(trade.weightedExitPrice).toBe(20001.6);
    expect(trade.points).toBe(0.85);
    expect(trade.ticks).toBe(3.4);
    expect(trade.grossPL).toBe(85);
    expect(trade.initialRisk).toBe(575);
    expect(trade.rMultiple).toBe(17 / 115);
    expect(trade.quantity).toBe(5);
  });

  it('Example C — NQ short scale-in', () => {
    const session = scaledSession('NQ', 'short', EXAMPLE_C, 20015);
    expect(atLeg(session, 1).openAggregate?.weightedAverageEntryPrice).toBe(20009.25);
    expect(atLeg(session, 2).openAggregate?.realizedGrossPL).toBe(65);
    const [trade] = projectBacktestSession(session).closedTrades;
    expect(trade.weightedEntryPrice).toBe(20009.25);
    expect(trade.weightedExitPrice).toBe(20009);
    expect(trade.points).toBe(0.25);
    expect(trade.ticks).toBe(1);
    expect(trade.grossPL).toBe(10);
    expect(trade.initialRisk).toBe(230);
    expect(trade.rMultiple).toBe(1 / 23);
    expect(trade.quantity).toBe(2);
  });

  it('Example D — ES common-stop scaling', () => {
    const session = scaledSession('ES', 'long', EXAMPLE_D, 4995);
    expect(atLeg(session, 1).openAggregate?.weightedAverageEntryPrice).toBe(5000.75);
    expect(atLeg(session, 2).openAggregate?.realizedGrossPL).toBe(162.5);
    expect(atLeg(session, 3).openAggregate?.weightedAverageEntryPrice).toBe(5001);
    expect(atLeg(session, 3).openAggregate?.anchoredRisk).toBe(1487.5);
    const [trade] = projectBacktestSession(session).closedTrades;
    expect(trade.weightedEntryPrice).toBe(5000.95);
    expect(trade.weightedExitPrice).toBe(5003.2);
    expect(trade.points).toBe(2.25);
    expect(trade.ticks).toBe(9);
    expect(trade.grossPL).toBe(562.5);
    expect(trade.initialRisk).toBe(1487.5);
    expect(trade.rMultiple).toBe(45 / 119);
    expect(trade.quantity).toBe(5);
  });
});

describe('B2c Phase 1 — aggregate fold semantics', () => {
  it('tracks remaining, entered, and exited quantity after every intermediate action', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_B, 19995);
    const shape = [0, 1, 2, 3].map((index) => {
      const aggregate = atLeg(session, index).openAggregate;
      return [aggregate?.totalEntryQuantity, aggregate?.totalExitedQuantity, aggregate?.remainingQuantity];
    });
    expect(shape).toEqual([[2, 0, 2], [2, 1, 1], [5, 1, 4], [5, 3, 2]]);
    expect(atLeg(session, 4).openAggregate).toBeNull();
    expect(atLeg(session, 4).closedTrades).toHaveLength(1);
  });

  it('leaves the basis unchanged across a partial exit and rebuilds it from remaining inventory only', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_B, 19995);
    expect(atLeg(session, 0).openAggregate?.weightedAverageEntryPrice).toBe(20000);
    expect(atLeg(session, 1).openAggregate?.weightedAverageEntryPrice).toBe(20000);
    expect(atLeg(session, 2).openAggregate?.weightedAverageEntryPrice).toBe(20000.9375);
    expect(atLeg(session, 2).openAggregate?.weightedAverageEntryPrice).not.toBe(20000.75);
  });

  it('keeps anchored risk cumulative and never reduced by a partial exit', () => {
    const session = scaledSession('ES', 'long', EXAMPLE_D, 4995);
    // 2@5000 → 500; +1@5002.25 → +362.50; partial Exit → unchanged; +2@5001.25 → +625.
    expect([0, 1, 2, 3].map((index) => atLeg(session, index).openAggregate?.anchoredRisk))
      .toEqual([500, 862.5, 862.5, 1487.5]);
  });

  it('returns null risk and null R for a scaled aggregate without a first-entry stop', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_A, null);
    expect(atLeg(session, 1).openAggregate?.anchoredRisk).toBeNull();
    const [trade] = projectBacktestSession(session).closedTrades;
    expect(trade.initialRisk).toBeNull();
    expect(trade.rMultiple).toBeNull();
    expect(trade.grossPL).toBe(-40);
  });

  it('conserves cumulative partial realizations against final aggregate economics exactly', () => {
    for (const [root, side, legs] of [
      ['NQ', 'long', EXAMPLE_A], ['NQ', 'long', EXAMPLE_B],
      ['NQ', 'short', EXAMPLE_C], ['ES', 'long', EXAMPLE_D],
    ] as const) {
      const session = scaledSession(root, side, legs, null);
      const beforeClose = atLeg(session, legs.length - 2).openAggregate;
      const [trade] = projectBacktestSession(session).closedTrades;
      const finalLeg = legs[legs.length - 1];
      const pointValue = root === 'NQ' ? 20 : 50;
      const closingRealized = side === 'long'
        ? finalLeg.quantity * (finalLeg.price - beforeClose!.weightedAverageEntryPrice) * pointValue
        : finalLeg.quantity * (beforeClose!.weightedAverageEntryPrice - finalLeg.price) * pointValue;
      expect(trade.grossPL).toBe(beforeClose!.realizedGrossPL + closingRealized);
      expect(trade.quantity).toBe(legs.filter((leg) => leg.kind === 'exit').reduce((sum, leg) => sum + leg.quantity, 0));
      expect(trade.entries).toHaveLength(legs.filter((leg) => leg.kind === 'entry').length);
      expect(trade.exits).toHaveLength(legs.filter((leg) => leg.kind === 'exit').length);
    }
  });

  it('does not accumulate drift across repeating rational averages', () => {
    const thirds: readonly ScaleLeg[] = [
      { kind: 'entry', quantity: 1, price: 20000 }, { kind: 'entry', quantity: 2, price: 20001 },
      { kind: 'exit', quantity: 1, price: 20002 }, { kind: 'entry', quantity: 2, price: 20003 },
      { kind: 'exit', quantity: 4, price: 20004 },
    ];
    const session = scaledSession('NQ', 'long', thirds, null);
    expect(atLeg(session, 1).openAggregate?.weightedAverageEntryPrice).toBe(60002 / 3);
    const [trade] = projectBacktestSession(session).closedTrades;
    expect(trade.weightedEntryPrice).toBe(100008 / 5);
    expect(trade.weightedExitPrice).toBe(100018 / 5);
    expect(trade.points).toBe(2);
    expect(trade.grossPL).toBe(200);
    expect(Number.isInteger(trade.grossPL)).toBe(true);
  });

  it('emits Numbers only at the derived projection boundary', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_A, 19995);
    const aggregate = atLeg(session, 1).openAggregate!;
    const [trade] = projectBacktestSession(session).closedTrades;
    for (const value of [
      aggregate.weightedAverageEntryPrice, aggregate.realizedGrossPL, aggregate.anchoredRisk,
      aggregate.totalEntryQuantity, aggregate.remainingQuantity,
      trade.weightedEntryPrice, trade.weightedExitPrice, trade.points, trade.ticks,
      trade.grossPL, trade.initialRisk, trade.rMultiple,
    ]) {
      expect(typeof value).toBe('number');
    }
    expect(JSON.parse(JSON.stringify(trade)).points).toBe(-2 / 3);
  });

  it('folds same-decision-time scale actions by canonical sequence order', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_A, 19995, 0);
    const projection = projectBacktestSession(session, SCALE_T0);
    expect(projection.visibleActions.map((action) => action.sequence)).toEqual([1, 2, 3, 4]);
    expect(projection.closedTrades).toHaveLength(1);
    expect(projection.closedTrades[0].grossPL).toBe(-40);
  });

  it('hides future scale actions behind the replay cursor without deleting them', () => {
    const session = scaledSession('NQ', 'long', EXAMPLE_A, 19995);
    const rewound = projectBacktestSession(session, SCALE_T0);
    expect(rewound.rewound).toBe(true);
    expect(rewound.visibleActions).toHaveLength(1);
    expect(rewound.openAggregate?.totalEntryQuantity).toBe(1);
    expect(rewound.closedTrades).toEqual([]);
    expect(session.actions).toHaveLength(4);
  });

  it('preserves every legacy open-position fact inside the aggregate projection', () => {
    const flat = createBacktestSession({
      sessionId: V18_OPEN_SESSION_ID,
      series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
      progress: { cursorUtcMs: V18_OPEN_T0, displayTimeframe: '1m', speed: 1 },
      createdAt: V18_OPEN_CREATED_AT,
    });
    const open = appendBacktestAction(
      flat, V18_OPEN_ENTRY, { cursorUtcMs: V18_OPEN_T0, displayTimeframe: '1m', speed: 1 }, V18_OPEN_CLIENT_AT,
    );
    const projection = projectBacktestSession(open);
    const aggregate = projection.openAggregate!;

    expect(aggregate.tradeId).toBe(V18_OPEN_TRADE_ID);
    expect(aggregate.side).toBe('short');
    expect(aggregate.entries).toEqual([open.actions[0]]);
    expect(aggregate.entries[0]).toBe(open.actions[0]);
    expect(aggregate.entries[0].actionId).toBe(V18_OPEN_ENTRY_ID);
    expect(aggregate.entries[0].fill).toEqual(V18_OPEN_ENTRY.fill);
    expect(aggregate.exits).toEqual([]);
    expect(aggregate.totalEntryQuantity).toBe(5);
    expect(aggregate.totalExitedQuantity).toBe(0);
    expect(aggregate.remainingQuantity).toBe(5);
    expect(aggregate.weightedAverageEntryPrice).toBe(20100.75);
    expect(aggregate.realizedGrossPL).toBe(0);
    expect(aggregate.initialStopPrice).toBe(20125.25);
    expect(aggregate.anchoredRisk).toBe(2450);
    expect(projection.openPosition).toBe(aggregate.entries[0]);
    expect(open.status).toBe('active');
    expect(validateBacktestSession({ ...open, status: 'completed' } as BacktestSession)).toBe(false);
  });

  it('routes a structurally legacy one-Entry one-full-Exit episode through released Number semantics', () => {
    const legacy: readonly ScaleLeg[] = [
      { kind: 'entry', quantity: 1, price: 100 }, { kind: 'exit', quantity: 1, price: 100.123456789 },
    ];
    const session = scaledSession('NQ', 'long', legacy, 99);
    const [trade] = projectBacktestSession(session).closedTrades;
    expect(Object.is(trade.points, 0.12345678900000223)).toBe(true);
    expect(Object.is(trade.grossPL, 0.12345678900000223 * 20 * 1)).toBe(true);
    expect(trade.entries).toEqual([session.actions[0]]);
    expect(trade.exits).toEqual([session.actions[1]]);
    expect(trade.entry).toBe(session.actions[0]);
    expect(trade.exit).toBe(session.actions[1]);
    expect(trade.weightedEntryPrice).toBe(100);
    expect(trade.weightedExitPrice).toBe(100.123456789);
  });
});

const P2_SESSION_ID = '7c000000-0000-4000-8000-000000000001';
const P2_TRADE_A = '7c000000-0000-4000-8000-00000000000a';
const P2_TRADE_B = '7c000000-0000-4000-8000-00000000000b';
const P2_T0 = 1_712_700_000_000 - (1_712_700_000_000 % 60_000);
const P2_ISO = '2026-08-14T14:00:00.000Z';

interface P2Leg {
  kind: 'entry' | 'exit';
  quantity: number;
  price: number;
  tradeId?: string;
  side?: 'long' | 'short';
  initialStopPrice?: number | null;
}

const p2Session = (root: 'NQ' | 'ES' = 'NQ') => createBacktestSession({
  sessionId: P2_SESSION_ID, series: { root, expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  progress: { cursorUtcMs: P2_T0, displayTimeframe: '1m', speed: 1 }, createdAt: P2_ISO,
});
const p2Action = (leg: P2Leg, index: number, decisionUtcMs = P2_T0 + index * 60_000): BacktestAction => {
  const base = {
    actionVersion: 1 as const,
    actionId: `7c000000-0000-4000-8000-1${String(index + 1).padStart(11, '0')}`,
    tradeId: leg.tradeId ?? P2_TRADE_A, sessionId: P2_SESSION_ID, sequence: index + 1,
    quantity: leg.quantity,
    fill: {
      decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000, sourceBarCloseUtcMs: decisionUtcMs,
      price: leg.price, basis: 'revealed_1m_close' as const,
    },
    clientCreatedAt: P2_ISO,
  };
  return leg.kind === 'entry'
    ? { ...base, kind: 'entry', side: leg.side ?? 'long', initialStopPrice: leg.initialStopPrice ?? null }
    : { ...base, kind: 'exit' };
};
const p2Append = (session: BacktestSession, leg: P2Leg, decisionUtcMs?: number) => {
  const index = session.actions.length;
  const decision = decisionUtcMs ?? P2_T0 + index * 60_000;
  return appendBacktestAction(session, p2Action(leg, index, decision),
    { cursorUtcMs: decision, displayTimeframe: '1m', speed: 1 }, P2_ISO);
};
const p2Build = (legs: readonly P2Leg[], root: 'NQ' | 'ES' = 'NQ') =>
  legs.reduce<BacktestSession>((session, leg) => p2Append(session, leg), p2Session(root));

describe('B2c Phase 2 — legal scaled transition language', () => {
  it('accepts a same-side second Entry under the same tradeId while open', () => {
    const scaled = p2Build([
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'entry', quantity: 3, price: 20001 },
    ]);
    expect(validateBacktestSession(scaled)).toBe(true);
    expect(scaled.actions).toHaveLength(2);
    expect(scaled.revision).toBe(3);
    const aggregate = projectBacktestSession(scaled).openAggregate!;
    expect(aggregate.tradeId).toBe(P2_TRADE_A);
    expect(aggregate.totalEntryQuantity).toBe(5);
    expect(aggregate.remainingQuantity).toBe(5);
    expect(aggregate.weightedAverageEntryPrice).toBe(100003 / 5);
  });

  it('accepts Entry 2 → Exit 1 as a partial exit that leaves the position open', () => {
    const partial = p2Build([
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1, price: 20002 },
    ]);
    expect(validateBacktestSession(partial)).toBe(true);
    const projection = projectBacktestSession(partial);
    expect(projection.closedTrades).toEqual([]);
    expect(projection.openAggregate).toMatchObject({
      totalEntryQuantity: 2, totalExitedQuantity: 1, remainingQuantity: 1,
      weightedAverageEntryPrice: 20000, realizedGrossPL: 40,
    });
  });

  it('accepts repeated partial exits before the position is flat', () => {
    const repeated = p2Build([
      { kind: 'entry', quantity: 4, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001 },
      { kind: 'exit', quantity: 2, price: 20002 },
    ]);
    expect(validateBacktestSession(repeated)).toBe(true);
    expect(projectBacktestSession(repeated).openAggregate).toMatchObject({
      totalExitedQuantity: 3, remainingQuantity: 1, realizedGrossPL: 100,
    });
  });

  it('accepts a same-side Entry after a partial Exit', () => {
    const reEntered = p2Build([
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1, price: 20002 },
      { kind: 'entry', quantity: 3, price: 20001.25 },
    ]);
    expect(validateBacktestSession(reEntered)).toBe(true);
    expect(projectBacktestSession(reEntered).openAggregate).toMatchObject({
      totalEntryQuantity: 5, totalExitedQuantity: 1, remainingQuantity: 4,
      weightedAverageEntryPrice: 20000.9375,
    });
  });

  it('returns to Flat only when a final Exit equals the remaining quantity', () => {
    const flat = p2Build([
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'entry', quantity: 1, price: 20003 },
      { kind: 'exit', quantity: 1, price: 20004 }, { kind: 'exit', quantity: 2, price: 20005 },
    ]);
    expect(validateBacktestSession(flat)).toBe(true);
    const projection = projectBacktestSession(flat);
    expect(projection.openAggregate).toBeNull();
    expect(projection.openPosition).toBeNull();
    expect(projection.closedTrades).toHaveLength(1);
    expect(projection.closedTrades[0].quantity).toBe(3);
    expect(validateBacktestSession({ ...flat, status: 'completed' } as BacktestSession)).toBe(true);
  });

  it('accepts a full Long episode of Entry → Scale In → Partial Exit → Final Exit', () => {
    const long = p2Build([
      { kind: 'entry', quantity: 1, price: 20000, initialStopPrice: 19995 },
      { kind: 'entry', quantity: 2, price: 20001.5, initialStopPrice: 19995 },
      { kind: 'exit', quantity: 1, price: 20003 },
      { kind: 'exit', quantity: 2, price: 19999 },
    ]);
    expect(validateBacktestSession(long)).toBe(true);
    const [trade] = projectBacktestSession(long).closedTrades;
    expect(trade.grossPL).toBe(-40);
    expect(trade.initialRisk).toBe(360);
    expect(trade.rMultiple).toBe(-1 / 9);
  });

  it('accepts the Short equivalent of Entry → Scale In → Partial Exit → Final Exit', () => {
    const short = p2Build([
      { kind: 'entry', quantity: 1, price: 20010, side: 'short', initialStopPrice: 20015 },
      { kind: 'entry', quantity: 1, price: 20008.5, side: 'short', initialStopPrice: 20015 },
      { kind: 'exit', quantity: 1, price: 20006 },
      { kind: 'exit', quantity: 1, price: 20012 },
    ]);
    expect(validateBacktestSession(short)).toBe(true);
    const [trade] = projectBacktestSession(short).closedTrades;
    expect(trade.side).toBe('short');
    expect(trade.grossPL).toBe(10);
    expect(trade.initialRisk).toBe(230);
    expect(trade.rMultiple).toBe(1 / 23);
  });

  it('accepts a new tradeId for a fresh episode after returning Flat', () => {
    const reopened = p2Build([
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001 },
      { kind: 'exit', quantity: 1, price: 20002 }, { kind: 'entry', quantity: 1, price: 20003, tradeId: P2_TRADE_B },
    ]);
    expect(validateBacktestSession(reopened)).toBe(true);
    expect(projectBacktestSession(reopened).closedTrades).toHaveLength(1);
    expect(projectBacktestSession(reopened).openAggregate?.tradeId).toBe(P2_TRADE_B);
  });

  it('validates and folds multiple scaled actions sharing one decision timestamp by sequence', () => {
    let session = p2Session();
    for (const leg of [
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'entry', quantity: 2, price: 20002 },
      { kind: 'exit', quantity: 1, price: 20004 }, { kind: 'exit', quantity: 3, price: 20005 },
    ] as const) session = p2Append(session, leg, P2_T0);
    expect(validateBacktestSession(session)).toBe(true);
    expect(session.actions.map((action) => action.fill.decisionUtcMs)).toEqual([P2_T0, P2_T0, P2_T0, P2_T0]);
    const projection = projectBacktestSession(session, P2_T0);
    expect(projection.visibleActions.map((action) => action.sequence)).toEqual([1, 2, 3, 4]);
    expect(projection.closedTrades).toHaveLength(1);
    expect(projection.closedTrades[0].quantity).toBe(4);
  });

  it('projects every representative validated B2c history deterministically', () => {
    const histories: readonly (readonly P2Leg[])[] = [
      [{ kind: 'entry', quantity: 2, price: 20000 }],
      [{ kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001 }],
      [{ kind: 'entry', quantity: 2, price: 20000 }, { kind: 'entry', quantity: 2, price: 20002 },
        { kind: 'exit', quantity: 3, price: 20004 }, { kind: 'exit', quantity: 1, price: 20005 }],
    ];
    for (const legs of histories) {
      const session = p2Build(legs);
      expect(validateBacktestSession(session)).toBe(true);
      const projection = projectBacktestSession(session);
      expect(projection.visibleActions).toHaveLength(legs.length);
      const aggregate = projection.openAggregate;
      if (aggregate !== null) {
        expect(aggregate.remainingQuantity).toBe(aggregate.totalEntryQuantity - aggregate.totalExitedQuantity);
        expect(aggregate.remainingQuantity).toBeGreaterThan(0);
      } else {
        expect(projection.closedTrades).toHaveLength(1);
      }
    }
  });
});

describe('B2c Phase 2 — rejected transitions', () => {
  const openTwo = () => p2Build([{ kind: 'entry', quantity: 2, price: 20000, initialStopPrice: 19995 }]);
  const expectRejected = (session: BacktestSession, leg: P2Leg) => {
    const before = session.actions.length;
    expect(() => p2Append(session, leg)).toThrow();
    expect(session.actions).toHaveLength(before);
    expect(session.revision).toBe(before + 1);
  };

  it('rejects an Exit larger than the remaining quantity, before and after a partial Exit', () => {
    expectRejected(openTwo(), { kind: 'exit', quantity: 3, price: 20001 });
    const partial = p2Build([
      { kind: 'entry', quantity: 2, price: 20000, initialStopPrice: 19995 },
      { kind: 'exit', quantity: 1, price: 20001 },
    ]);
    expect(projectBacktestSession(partial).openAggregate?.remainingQuantity).toBe(1);
    expectRejected(partial, { kind: 'exit', quantity: 2, price: 20002 });
  });

  it('rejects an opposite-side Scale In', () => {
    expectRejected(openTwo(), { kind: 'entry', quantity: 1, price: 20001, side: 'short', initialStopPrice: 19995 });
  });

  it('rejects an Entry or Exit carrying a different tradeId while open', () => {
    expectRejected(openTwo(), { kind: 'entry', quantity: 1, price: 20001, tradeId: P2_TRADE_B, initialStopPrice: 19995 });
    expectRejected(openTwo(), { kind: 'exit', quantity: 1, price: 20001, tradeId: P2_TRADE_B });
  });

  it('rejects an Exit while Flat', () => {
    expectRejected(p2Session(), { kind: 'exit', quantity: 1, price: 20000 });
  });

  it('rejects zero, negative, fractional, and unsafe quantities on scaled actions', () => {
    for (const quantity of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expectRejected(openTwo(), { kind: 'entry', quantity, price: 20001, initialStopPrice: 19995 });
      expectRejected(openTwo(), { kind: 'exit', quantity, price: 20001 });
    }
  });

  it('rejects reuse of a permanently closed tradeId', () => {
    const flat = p2Build([
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001 },
      { kind: 'exit', quantity: 1, price: 20002 },
    ]);
    expect(projectBacktestSession(flat).openAggregate).toBeNull();
    expectRejected(flat, { kind: 'entry', quantity: 1, price: 20003, tradeId: P2_TRADE_A });
  });

  it('rejects a later Entry that changes, removes, or introduces the common stop', () => {
    expectRejected(openTwo(), { kind: 'entry', quantity: 1, price: 20001, initialStopPrice: 19994 });
    expectRejected(openTwo(), { kind: 'entry', quantity: 1, price: 20001, initialStopPrice: null });
    const noStop = p2Build([{ kind: 'entry', quantity: 2, price: 20000, initialStopPrice: null }]);
    expectRejected(noStop, { kind: 'entry', quantity: 1, price: 20001, initialStopPrice: 19995 });
  });

  it('rejects a later Entry on the invalid risk side of the common stop', () => {
    expectRejected(openTwo(), { kind: 'entry', quantity: 1, price: 19990, initialStopPrice: 19995 });
    const shortOpen = p2Build([{ kind: 'entry', quantity: 2, price: 20010, side: 'short', initialStopPrice: 20015 }]);
    expectRejected(shortOpen, { kind: 'entry', quantity: 1, price: 20020, side: 'short', initialStopPrice: 20015 });
  });

  it('rejects a completed session that still has remaining quantity', () => {
    const stillOpen = p2Build([
      { kind: 'entry', quantity: 3, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001 },
    ]);
    expect(projectBacktestSession(stillOpen).openAggregate?.remainingQuantity).toBe(2);
    expect(validateBacktestSession({ ...stillOpen, status: 'completed' } as BacktestSession)).toBe(false);
    expect(() => p2Append({ ...stillOpen, status: 'completed' } as BacktestSession,
      { kind: 'exit', quantity: 2, price: 20002 })).toThrow('completed');
  });

  // These craft whole histories and validate them directly, which is the path
  // `parseEnvelope` uses on stored bytes. The append-path tests above cannot
  // cover it: a hostile or corrupt envelope never goes through append.
  it('rejects illegal crafted histories at the stored-bytes validation boundary', () => {
    const craft = (legs: readonly P2Leg[]): BacktestSession => ({
      ...p2Session(),
      cursorUtcMs: P2_T0 + (legs.length - 1) * 60_000,
      revision: legs.length + 1,
      actions: legs.map((leg, index) => p2Action(leg, index)),
    });
    const cases: readonly (readonly P2Leg[])[] = [
      // over-Exit by one
      [{ kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 3, price: 20001 }],
      // over-Exit measured after a prior partial Exit
      [{ kind: 'entry', quantity: 3, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001 },
        { kind: 'exit', quantity: 3, price: 20002 }],
      // opposite-side Scale In
      [{ kind: 'entry', quantity: 2, price: 20000 }, { kind: 'entry', quantity: 1, price: 20001, side: 'short' }],
      // Entry under a different tradeId while open
      [{ kind: 'entry', quantity: 2, price: 20000 }, { kind: 'entry', quantity: 1, price: 20001, tradeId: P2_TRADE_B }],
      // Exit under a different tradeId while open
      [{ kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001, tradeId: P2_TRADE_B }],
      // Exit while flat
      [{ kind: 'exit', quantity: 1, price: 20000 }],
      // common stop changed by a later Entry
      [{ kind: 'entry', quantity: 2, price: 20000, initialStopPrice: 19995 },
        { kind: 'entry', quantity: 1, price: 20001, initialStopPrice: 19994 }],
      // common stop removed by a later Entry
      [{ kind: 'entry', quantity: 2, price: 20000, initialStopPrice: 19995 },
        { kind: 'entry', quantity: 1, price: 20001, initialStopPrice: null }],
      // common stop introduced into a no-stop episode
      [{ kind: 'entry', quantity: 2, price: 20000, initialStopPrice: null },
        { kind: 'entry', quantity: 1, price: 20001, initialStopPrice: 19995 }],
      // later Long Entry filled through the common stop
      [{ kind: 'entry', quantity: 2, price: 20000, initialStopPrice: 19995 },
        { kind: 'entry', quantity: 1, price: 19990, initialStopPrice: 19995 }],
      // later Short Entry filled through the common stop
      [{ kind: 'entry', quantity: 2, price: 20010, side: 'short', initialStopPrice: 20015 },
        { kind: 'entry', quantity: 1, price: 20020, side: 'short', initialStopPrice: 20015 }],
      // reuse of a permanently closed tradeId
      [{ kind: 'entry', quantity: 1, price: 20000 }, { kind: 'exit', quantity: 1, price: 20001 },
        { kind: 'entry', quantity: 1, price: 20002 }],
      // zero and fractional quantities
      [{ kind: 'entry', quantity: 0, price: 20000 }],
      [{ kind: 'entry', quantity: 2, price: 20000 }, { kind: 'exit', quantity: 1.5, price: 20001 }],
    ];
    for (const legs of cases) {
      expect(validateBacktestSession(craft(legs)), JSON.stringify(legs)).toBe(false);
    }
  });

  it('rejects a crafted completed session whose history still has remaining quantity', () => {
    const stillOpen: BacktestSession = {
      ...p2Session(), status: 'completed', revision: 3,
      cursorUtcMs: P2_T0 + 60_000,
      actions: [
        p2Action({ kind: 'entry', quantity: 3, price: 20000 }, 0),
        p2Action({ kind: 'exit', quantity: 1, price: 20001 }, 1),
      ],
    };
    expect(validateBacktestSession(stillOpen)).toBe(false);
    expect(validateBacktestSession({ ...stillOpen, status: 'active' })).toBe(true);
  });

  it('rejects sequence corruption and duplicate action IDs across scaled histories', () => {
    const scaled = p2Build([
      { kind: 'entry', quantity: 2, price: 20000 }, { kind: 'entry', quantity: 1, price: 20001 },
    ]);
    expect(validateBacktestSession({ ...scaled, actions: [scaled.actions[1], scaled.actions[0]] })).toBe(false);
    expect(validateBacktestSession({
      ...scaled, actions: [scaled.actions[0], { ...scaled.actions[0], sequence: 2 }],
    })).toBe(false);
  });
});

// ─── B2e-b1 — v2 byte language ────────────────────────────────

const ORDER_A = '5e000000-0000-4000-8000-0000000000a1';
const ORDER_B = '5e000000-0000-4000-8000-0000000000b2';
const PENDING_ACTION_ID = '5e000000-0000-4000-8000-0000000000c3';
const PENDING_TRADE_ID = '5e000000-0000-4000-8000-0000000000d4';
const CREATED_AT_MS = T0;
const BAR_START = T0 + 60_000;
const BAR_CLOSE = BAR_START + 60_000;

const marketFill = (overrides: Record<string, unknown> = {}) => ({
  decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0,
  price: 100, basis: 'revealed_1m_close', ...overrides,
});

const pendingFill = (overrides: Record<string, unknown> = {}) => ({
  decisionUtcMs: BAR_CLOSE, sourceBarStartUtcMs: BAR_START, sourceBarCloseUtcMs: BAR_CLOSE,
  price: 100.25, basis: 'pending_order_trigger', orderId: ORDER_A, ...overrides,
});

const createdEvent = (overrides: Record<string, unknown> = {}) => ({
  kind: 'created', orderId: ORDER_A, eventUtcMs: CREATED_AT_MS,
  type: 'buy_stop', price: 100.25, quantity: 2, ...overrides,
});

const pendingEntry = (overrides: Record<string, unknown> = {}) => ({
  actionVersion: 1, actionId: PENDING_ACTION_ID, tradeId: PENDING_TRADE_ID, sessionId: SESSION_ID,
  sequence: 1, kind: 'entry', side: 'long', quantity: 2, initialStopPrice: null,
  fill: pendingFill(), clientCreatedAt: ISO, ...overrides,
});

/** A canonical v4 session whose single pending order created, then filled. */
const pendingSession = (overrides: Record<string, unknown> = {}): unknown => ({
  schemaVersion: 5, sessionId: SESSION_ID, conditionalOrderFrontierUtcMs: T0,
  series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  status: 'active', createdAt: ISO, updatedAt: ISO,
  startedAtReplayUtcMs: T0, cursorUtcMs: BAR_CLOSE, displayTimeframe: '1m', speed: 1,
  revision: 3, actions: [pendingEntry()],
  orderEvents: [createdEvent(), { kind: 'filled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE, actionId: PENDING_ACTION_ID }],
  protectionEvents: [],
  ...overrides,
});

describe('B2e-b1 execution-fill union', () => {
  it('accepts the released Market fill and rejects an orderId smuggled onto it', () => {
    expect(validateExecutionFill(marketFill())).toBe(true);
    expect(validateExecutionFill({ ...marketFill(), orderId: ORDER_A })).toBe(false);
    // The released decision window is unchanged: at close, and within the minute.
    expect(validateExecutionFill(marketFill({ decisionUtcMs: T0 + 59_999 }))).toBe(true);
    expect(validateExecutionFill(marketFill({ decisionUtcMs: T0 + 60_000 }))).toBe(false);
    expect(validateExecutionFill(marketFill({ decisionUtcMs: T0 - 1 }))).toBe(false);
  });

  it('accepts a well-formed pending fill and rejects malformed variants', () => {
    expect(validateExecutionFill(pendingFill())).toBe(true);
    // An off-tick gap fill is legal: the imported bar open is taken verbatim.
    expect(validateExecutionFill(pendingFill({ price: 100.123456789 }))).toBe(true);
    expect(validateExecutionFill(pendingFill({ price: 0 }))).toBe(false);
    expect(validateExecutionFill(pendingFill({ price: -1 }))).toBe(false);
    // The decision instant is pinned to the trigger bar close, never after it.
    expect(validateExecutionFill(pendingFill({ decisionUtcMs: BAR_CLOSE + 1 }))).toBe(false);
    expect(validateExecutionFill(pendingFill({ sourceBarCloseUtcMs: BAR_START + 30_000 }))).toBe(false);
    const withoutOrderId: Record<string, unknown> = { ...pendingFill() };
    delete withoutOrderId.orderId;
    expect(validateExecutionFill(withoutOrderId)).toBe(false);
    expect(validateExecutionFill({ ...pendingFill(), extra: true })).toBe(false);
    expect(validateExecutionFill(pendingFill({ orderId: 'not-a-uuid' }))).toBe(false);
  });

  it('admits no third basis', () => {
    expect(validateExecutionFill(marketFill({ basis: 'broker_report' }))).toBe(false);
  });

  it('refuses a pending fill on an Exit action', () => {
    const exitAction = {
      actionVersion: 1, actionId: EXIT_ID, tradeId: PENDING_TRADE_ID, sessionId: SESSION_ID,
      sequence: 1, kind: 'exit', quantity: 2, fill: pendingFill(), clientCreatedAt: ISO,
    };
    expect(validateBacktestAction(exitAction, 'NQ')).toBe(false);
  });

  it('requires a pending Entry to carry no initial stop', () => {
    expect(validateBacktestAction(pendingEntry(), 'NQ')).toBe(true);
    expect(validateBacktestAction(pendingEntry({ initialStopPrice: 99 }), 'NQ')).toBe(false);
  });
});

describe('B2e-b1 canonical action equality', () => {
  it('separates two pending fills that differ only by originating order', () => {
    const first = pendingEntry() as BacktestAction;
    const second = pendingEntry({ fill: pendingFill({ orderId: ORDER_B }) }) as BacktestAction;
    expect(canonicalActionEqual(first, first)).toBe(true);
    // Same actionId, different order: never idempotent.
    expect(canonicalActionEqual(first, second)).toBe(false);
  });
});

describe('B2e-b1 order-event byte language', () => {
  it('accepts a created-then-filled history cross-referenced to its Entry', () => {
    expect(validateBacktestSession(pendingSession())).toBe(true);
  });

  it('accepts a working order, a cancellation, and same-instant create/cancel', () => {
    const working = pendingSession({ actions: [], orderEvents: [createdEvent()], revision: 2 });
    expect(validateBacktestSession(working)).toBe(true);
    expect(validateBacktestSession(pendingSession({
      actions: [], revision: 2,
      orderEvents: [createdEvent(), { kind: 'cancelled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE }],
    }))).toBe(true);
    // A same-instant CREATED then CANCELLED projects as cancelled at that instant.
    expect(validateBacktestSession(pendingSession({
      actions: [], revision: 2,
      orderEvents: [
        createdEvent(), { kind: 'cancelled', orderId: ORDER_A, eventUtcMs: CREATED_AT_MS },
        createdEvent({ orderId: ORDER_B }),
      ],
    }))).toBe(true);
  });

  it('rejects structurally malformed events', () => {
    for (const events of [
      [createdEvent({ orderId: 'nope' })],
      [createdEvent({ type: 'buy_market' })],
      [createdEvent({ price: 0 })],
      [createdEvent({ quantity: 0 })],
      [createdEvent({ quantity: 1.5 })],
      [createdEvent({ eventUtcMs: -1 })],
      [{ kind: 'created', orderId: ORDER_A, eventUtcMs: CREATED_AT_MS, type: 'buy_stop', price: 100.25 }],
      [{ ...createdEvent(), extra: true }],
      [{ kind: 'expired', orderId: ORDER_A, eventUtcMs: CREATED_AT_MS }],
      [createdEvent(), { kind: 'filled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE }],
    ]) {
      expect(validateBacktestSession(pendingSession({ actions: [], orderEvents: events })), JSON.stringify(events)).toBe(false);
    }
  });

  it('rejects an off-tick order price that no legal command could mint', () => {
    expect(validateBacktestSession(pendingSession({
      actions: [], revision: 2, orderEvents: [createdEvent({ price: 100.1 })],
    }))).toBe(false);
  });

  it('rejects lifecycle-invalid histories', () => {
    for (const events of [
      [createdEvent(), createdEvent()],
      [{ kind: 'cancelled', orderId: ORDER_A, eventUtcMs: CREATED_AT_MS }],
      [createdEvent(), { kind: 'cancelled', orderId: ORDER_A, eventUtcMs: CREATED_AT_MS - 1 }],
      [createdEvent(), { kind: 'cancelled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE },
        { kind: 'cancelled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE }],
    ]) {
      expect(validateBacktestSession(pendingSession({ actions: [], orderEvents: events })), JSON.stringify(events)).toBe(false);
    }
  });

  it('rejects two orders working at the same instant', () => {
    expect(validateBacktestSession(pendingSession({
      actions: [], revision: 2, orderEvents: [createdEvent(), createdEvent({ orderId: ORDER_B })],
    }))).toBe(false);
  });

  it('rejects a completed session that still has a working order', () => {
    expect(validateBacktestSession(pendingSession({
      actions: [], revision: 2, status: 'completed', orderEvents: [createdEvent()],
    }))).toBe(false);
    // A completed session may of course record resolved order history.
    expect(validateBacktestSession(pendingSession({
      actions: [], revision: 2, status: 'completed',
      orderEvents: [createdEvent(), { kind: 'cancelled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE }],
    }))).toBe(true);
  });

  it('rejects a working order coexisting with an open position', () => {
    const openEntry = { ...entry(), tradeId: PENDING_TRADE_ID, fill: marketFill() };
    expect(validateBacktestSession(pendingSession({
      actions: [openEntry], revision: 2,
      // Created after the Market Entry, while that position is still open.
      orderEvents: [createdEvent({ eventUtcMs: BAR_CLOSE })],
    }))).toBe(false);
  });

  it('does not impose global event-time monotonicity across unrelated orders', () => {
    // ORDER_B is created and resolved entirely before ORDER_A's own history,
    // yet appears later in the array. Per-order chronology is what matters.
    expect(validateBacktestSession(pendingSession({
      actions: [], revision: 2,
      orderEvents: [
        createdEvent({ orderId: ORDER_B, eventUtcMs: T0 - 120_000 }),
        { kind: 'cancelled', orderId: ORDER_B, eventUtcMs: T0 - 60_000 },
        createdEvent(),
      ],
    }))).toBe(true);
  });
});

describe('B2e-b1 FILLED to Entry cross-reference', () => {
  const withFill = (overrides: Record<string, unknown>) => pendingSession(overrides);

  it('rejects each broken half or mismatched link', () => {
    const filled = (extra: Record<string, unknown> = {}) => ({
      kind: 'filled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE, actionId: PENDING_ACTION_ID, ...extra,
    });
    for (const [label, session] of [
      ['FILLED without its Entry', withFill({ actions: [] })],
      ['pending Entry whose order only ever worked', withFill({ orderEvents: [createdEvent()] })],
      // Cancelled, so nothing is working and no position/order overlap arises:
      // only the reverse cross-reference can reject this Entry.
      ['pending Entry whose order was cancelled, never filled', withFill({
        orderEvents: [createdEvent(), { kind: 'cancelled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE }],
      })],
      ['FILLED naming an unknown action', withFill({ orderEvents: [createdEvent(), filled({ actionId: EXIT_ID })] })],
      ['fill.orderId disagreeing with the event', withFill({
        actions: [pendingEntry({ fill: pendingFill({ orderId: ORDER_B }) })],
      })],
      ['event instant off the fill decision', withFill({
        orderEvents: [createdEvent(), filled({ eventUtcMs: BAR_CLOSE + 60_000 })],
      })],
      ['quantity disagreeing with the order', withFill({ actions: [pendingEntry({ quantity: 1 })] })],
      ['side disagreeing with the order type', withFill({
        actions: [pendingEntry({ side: 'short' })],
      })],
      ['a fill from the creation bar itself', withFill({
        orderEvents: [createdEvent({ eventUtcMs: BAR_CLOSE }), filled()],
      })],
      ['a Market Entry linked to an order', withFill({
        actions: [pendingEntry({ fill: marketFill(), initialStopPrice: null })],
      })],
    ] as const) {
      expect(validateBacktestSession(session), label).toBe(false);
    }
  });

  it('enforces the permanently provable price relationship', () => {
    // A buy stop fills at the worse of its price and the bar open.
    expect(validateBacktestSession(withFill({ actions: [pendingEntry({ fill: pendingFill({ price: 105 }) })] }))).toBe(true);
    expect(validateBacktestSession(withFill({ actions: [pendingEntry({ fill: pendingFill({ price: 100 }) })] }))).toBe(false);
    // A sell stop is the mirror image.
    const sellStop = (price: number) => withFill({
      orderEvents: [createdEvent({ type: 'sell_stop' }),
        { kind: 'filled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE, actionId: PENDING_ACTION_ID }],
      actions: [pendingEntry({ side: 'short', fill: pendingFill({ price }) })],
    });
    expect(validateBacktestSession(sellStop(95))).toBe(true);
    expect(validateBacktestSession(sellStop(105))).toBe(false);
    // A limit receives no improvement, so its fill price is pinned exactly.
    const buyLimit = (price: number) => withFill({
      orderEvents: [createdEvent({ type: 'buy_limit' }),
        { kind: 'filled', orderId: ORDER_A, eventUtcMs: BAR_CLOSE, actionId: PENDING_ACTION_ID }],
      actions: [pendingEntry({ fill: pendingFill({ price }) })],
    });
    expect(validateBacktestSession(buyLimit(100.25))).toBe(true);
    expect(validateBacktestSession(buyLimit(100))).toBe(false);
    expect(validateBacktestSession(buyLimit(100.5))).toBe(false);
  });
});

describe('B2e-b1 legacy v1 upgrade', () => {
  const legacy = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 1, sessionId: SESSION_ID,
    series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
    status: 'active', createdAt: ISO, updatedAt: ISO,
    startedAtReplayUtcMs: T0, cursorUtcMs: T0, displayTimeframe: '1m', speed: 1,
    revision: 2, actions: [entry()], ...overrides,
  });

  it('validates the frozen v1 language and refuses v2-only shapes', () => {
    expect(validateLegacyBacktestSessionV1(legacy())).toBe(true);
    expect(validateLegacyBacktestSessionV1(legacy({ orderEvents: [] }))).toBe(false);
    expect(validateLegacyBacktestSessionV1(legacy({ schemaVersion: 2 }))).toBe(false);
    // A v1 record is not a v2 record, and must never be judged as one.
    expect(validateBacktestSession(legacy())).toBe(false);
  });

  it('changes representation only, preserving every derived trade result', () => {
    const closed = legacy({ actions: [entry(), exit()], status: 'completed', revision: 3 });
    expect(validateLegacyBacktestSessionV1(closed)).toBe(true);
    const upgraded = upgradeLegacyBacktestSession(closed as never);
    expect(validateBacktestSession(upgraded)).toBe(true);
    expect(upgraded.schemaVersion).toBe(5);
    expect(upgraded.orderEvents).toEqual([]);
    expect(upgraded.revision).toBe(3);
    expect(upgraded.actions).toEqual(closed.actions);
    // No order id is fabricated onto released Market actions.
    for (const action of upgraded.actions) expect(action.fill).not.toHaveProperty('orderId');
    const before = projectBacktestSession(closed as never, Number.MAX_SAFE_INTEGER);
    expect(projectBacktestSession(upgraded, Number.MAX_SAFE_INTEGER)).toEqual(before);
  });

  it('preserves non-tick IEEE-754 fill prices exactly', () => {
    const odd = 100.123456789;
    const oddSession = legacy({ actions: [entry({ initialStopPrice: null, fill: { ...entry().fill, price: odd } })] });
    const upgraded = upgradeLegacyBacktestSession(oddSession as never);
    expect(upgraded.actions[0].fill.price).toBe(odd);
    expect(Object.is(upgraded.actions[0].fill.price, odd)).toBe(true);
  });
});

// ─── B2e-b2 — pending commands and combined high-water ────────

const PLACE_ORDER_ID = '5e000000-0000-4000-8000-0000000000e5';
const OTHER_ORDER_ID = '5e000000-0000-4000-8000-0000000000f6';
const placement = (overrides: Partial<PendingOrderPlacement> = {}): PendingOrderPlacement => {
  const terms = { orderId: PLACE_ORDER_ID, type: 'buy_stop' as PendingOrderType, price: 100.25, quantity: 2, ...overrides };
  return {
    ...terms,
    capturedReferencePrice: overrides.capturedReferencePrice
      ?? (terms.type === 'buy_limit' || terms.type === 'sell_stop' ? terms.price + 1 : terms.price - 1),
  };
};
/** A projection-only fixture: `projectBacktestSession` never validates. */
const historySession = (
  orderEvents: readonly PendingOrderEvent[], actions: readonly BacktestAction[] = [],
): BacktestSession => ({ ...session(), actions: [...actions], orderEvents: [...orderEvents] });
const created = (eventUtcMs: number, orderId = PLACE_ORDER_ID): PendingOrderEvent =>
  ({ kind: 'created', orderId, eventUtcMs, type: 'buy_stop', price: 100.25, quantity: 2 });
const cancelled = (eventUtcMs: number, orderId = PLACE_ORDER_ID): PendingOrderEvent =>
  ({ kind: 'cancelled', orderId, eventUtcMs });
const actionAt = (decisionUtcMs: number): BacktestAction => entry({
  fill: { ...entry().fill, decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000, sourceBarCloseUtcMs: decisionUtcMs },
});

describe('B2e-b2 combined mutation high-water', () => {
  it('is null only when BOTH canonical collections are empty', () => {
    expect(projectBacktestSession(session()).highWaterMarkUtcMs).toBeNull();
    expect(projectBacktestSession(session()).rewound).toBe(false);
    // An empty fold must never leak -Infinity from a spread Math.max.
    expect(projectBacktestSession(historySession([], []), 0).highWaterMarkUtcMs).toBeNull();
  });

  it('equals the released action-only mark for a Market-only session', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    const flat = appendBacktestAction(open, exit(), progress(T0 + 60_000), ISO);
    expect(flat.orderEvents).toEqual([]);
    expect(projectBacktestSession(flat).highWaterMarkUtcMs).toBe(T0 + 60_000);
    expect(projectBacktestSession(open).highWaterMarkUtcMs).toBe(T0);
  });

  it('derives the mark from order events alone, with strict rewound semantics', () => {
    const working = historySession([created(1000)]);
    expect(projectBacktestSession(working, 999).highWaterMarkUtcMs).toBe(1000);
    expect(projectBacktestSession(working, 999).rewound).toBe(true);
    expect(projectBacktestSession(working, 1000).rewound).toBe(false);
    expect(projectBacktestSession(working, 1001).rewound).toBe(false);
    const terminated = historySession([created(1000), cancelled(1200)]);
    expect(projectBacktestSession(terminated, 1100).highWaterMarkUtcMs).toBe(1200);
    expect(projectBacktestSession(terminated, 1100).rewound).toBe(true);
    expect(projectBacktestSession(terminated, 1200).rewound).toBe(false);
  });

  it('takes the later of action and event time, independent of array order', () => {
    const laterAction = historySession([created(T0 - 60_000)], [actionAt(T0)]);
    expect(projectBacktestSession(laterAction, T0).highWaterMarkUtcMs).toBe(T0);
    const laterEvent = historySession([created(T0 + 60_000)], [actionAt(T0)]);
    expect(projectBacktestSession(laterEvent, T0).highWaterMarkUtcMs).toBe(T0 + 60_000);
    const equal = historySession([created(T0)], [actionAt(T0)]);
    expect(projectBacktestSession(equal, T0).highWaterMarkUtcMs).toBe(T0);
    const reordered = historySession([created(T0 + 60_000), created(T0 - 60_000, OTHER_ORDER_ID)], [actionAt(T0)]);
    const rotated = historySession([created(T0 - 60_000, OTHER_ORDER_ID), created(T0 + 60_000)], [actionAt(T0)]);
    expect(projectBacktestSession(reordered, T0).highWaterMarkUtcMs)
      .toBe(projectBacktestSession(rotated, T0).highWaterMarkUtcMs);
    expect(projectBacktestSession(rotated, T0).highWaterMarkUtcMs).toBe(T0 + 60_000);
  });
});

describe('B2e-b2 pending order placement', () => {
  it('enforces the strict canonical-reference side matrix, including equality refusal', () => {
    const matrix = [
      ['buy_limit', 99.75, 100.25],
      ['sell_limit', 100.25, 99.75],
      ['buy_stop', 100.25, 99.75],
      ['sell_stop', 99.75, 100.25],
    ] as const;
    for (const [type, validPrice, invalidPrice] of matrix) {
      expect(appendPendingOrderCreated(session(), placement({
        type, price: validPrice, capturedReferencePrice: 100,
      }), progress(), ISO).orderEvents).toHaveLength(1);
      for (const price of [invalidPrice, 100]) {
        expect(() => appendPendingOrderCreated(session(), placement({
          type, price, capturedReferencePrice: 100,
        }), progress(), ISO), `${type} @ ${price}`).toThrow('invalid_order');
      }
    }
  });

  it('appends exactly one CREATED event stamped with the persisted cursor', () => {
    const placed = appendPendingOrderCreated(session(), placement(), progress(), ISO);
    expect(placed.orderEvents).toEqual([{
      kind: 'created', orderId: PLACE_ORDER_ID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2,
    }]);
    expect(placed.revision).toBe(2);
    // No execution action is created and no action sequence is consumed.
    expect(placed.actions).toEqual([]);
    expect(validateBacktestSession(placed)).toBe(true);
  });

  it('persists the supplied progress and wall-clock metadata', () => {
    const placed = appendPendingOrderCreated(session(), placement(), {
      cursorUtcMs: T0, displayTimeframe: '15m', speed: 5,
    }, '2026-08-14T13:00:00.000Z');
    expect(placed).toMatchObject({ cursorUtcMs: T0, displayTimeframe: '15m', speed: 5, updatedAt: '2026-08-14T13:00:00.000Z' });
    expect(placed.orderEvents[0].eventUtcMs).toBe(T0);
  });

  it('accepts each of the four frozen pending order types', () => {
    for (const type of ['buy_limit', 'sell_limit', 'buy_stop', 'sell_stop'] as const) {
      const placed = appendPendingOrderCreated(session(), placement({ type }), progress(), ISO);
      expect(placed.orderEvents[0]).toMatchObject({ kind: 'created', type });
    }
  });

  it('rejects malformed canonical prices without rounding or snapping them', () => {
    for (const price of [100.1, 0, -100.25, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => appendPendingOrderCreated(session(), placement({ price }), progress(), ISO))
        .toThrow('invalid_order');
    }
    // The nearest tick is never substituted: the command simply does not exist.
    expect(appendPendingOrderCreated(session(), placement({ price: 100.5 }), progress(), ISO)
      .orderEvents[0]).toMatchObject({ price: 100.5 });
  });

  it('rejects non whole-contract quantities and malformed identity', () => {
    for (const quantity of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => appendPendingOrderCreated(session(), placement({ quantity }), progress(), ISO))
        .toThrow('invalid_order');
    }
    expect(() => appendPendingOrderCreated(session(), placement({ orderId: 'not-a-uuid' }), progress(), ISO))
      .toThrow('invalid_order');
    expect(() => appendPendingOrderCreated(session(), placement({ type: 'market' as unknown as PendingOrderPlacement['type'] }), progress(), ISO))
      .toThrow('invalid_order');
  });

  it('rejects a second working order and a reused order id', () => {
    const working = appendPendingOrderCreated(session(), placement(), progress(), ISO);
    expect(() => appendPendingOrderCreated(working, placement({ orderId: OTHER_ORDER_ID }), progress(), ISO))
      .toThrow('invalid_order');
    expect(() => appendPendingOrderCreated(working, placement(), progress(), ISO)).toThrow('invalid_order');
    // A resolved order frees the slot; its id is still permanently taken.
    const free = appendPendingOrderCancelled(working, PLACE_ORDER_ID, progress(), ISO);
    expect(() => appendPendingOrderCreated(free, placement(), progress(), ISO)).toThrow('invalid_order');
    expect(appendPendingOrderCreated(free, placement({ orderId: OTHER_ORDER_ID }), progress(), ISO).orderEvents)
      .toHaveLength(3);
  });

  it('rejects placement while a position is open, while completed, and while rewound', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    expect(() => appendPendingOrderCreated(open, placement(), progress(), ISO)).toThrow('position_open');
    expect(() => appendPendingOrderCreated({ ...session(), status: 'completed' }, placement(), progress(), ISO))
      .toThrow('completed');
    const working = appendPendingOrderCreated(session(), placement(), progress(), ISO);
    // Rewound under the COMBINED authority: this session has no actions at all,
    // so only the CREATED event can make the cursor a rewind.
    expect(() => appendPendingOrderCreated(working, placement({ orderId: OTHER_ORDER_ID }), progress(T0 - 60_000), ISO))
      .toThrow('rewound');
  });

  it('rejects malformed progress and updatedAt', () => {
    expect(() => appendPendingOrderCreated(session(), placement(), { ...progress(), speed: 3 as never }, ISO))
      .toThrow('invalid_order');
    expect(() => appendPendingOrderCreated(session(), placement(), progress(), 'not-an-instant'))
      .toThrow('invalid_order');
  });
});

describe('B2e-b2 pending order cancellation', () => {
  const workingSession = () => appendPendingOrderCreated(session(), placement(), progress(), ISO);

  it('appends one CANCELLED event without editing or deleting CREATED', () => {
    // B2e-c4: cancelling FORWARD of the frontier requires that interval to have
    // been certified first, so the caller advances it before terminalizing.
    const working = advanceConditionalOrderFrontier(workingSession(), T0 + 60_000);
    const done = appendPendingOrderCancelled(working, PLACE_ORDER_ID, progress(T0 + 60_000), ISO);
    expect(done.orderEvents[0]).toEqual(working.orderEvents[0]);
    expect(done.orderEvents[1]).toEqual({ kind: 'cancelled', orderId: PLACE_ORDER_ID, eventUtcMs: T0 + 60_000 });
    expect(done.revision).toBe(4);
    expect(done.actions).toEqual([]);
    expect(validateBacktestSession(done)).toBe(true);
  });

  it('refuses to terminalize a lifetime beyond the certified frontier', () => {
    const working = workingSession();
    // The order was created at T0 and the frontier still stands there, so the
    // canonical closes inside `(T0, T0+60s]` have never been resolved. A bare
    // CANCELLED there could bury a trigger permanently, because it is terminal.
    expect(working.conditionalOrderFrontierUtcMs).toBe(T0);
    expect(() => appendPendingOrderCancelled(working, PLACE_ORDER_ID, progress(T0 + 60_000), ISO))
      .toThrow('frontier_unresolved');
    expect(workingPendingOrders(working)).toHaveLength(1);
  });

  it('allows cancellation at the exact creation cursor', () => {
    const done = appendPendingOrderCancelled(workingSession(), PLACE_ORDER_ID, progress(), ISO);
    expect(done.orderEvents.map((event) => event.eventUtcMs)).toEqual([T0, T0]);
    expect(validateBacktestSession(done)).toBe(true);
  });

  it('rejects unknown, already terminal and filled orders', () => {
    const working = workingSession();
    expect(() => appendPendingOrderCancelled(working, OTHER_ORDER_ID, progress(), ISO)).toThrow('invalid_order');
    const done = appendPendingOrderCancelled(working, PLACE_ORDER_ID, progress(), ISO);
    expect(() => appendPendingOrderCancelled(done, PLACE_ORDER_ID, progress(), ISO)).toThrow('invalid_order');
    const filledSession = pendingSession() as BacktestSession;
    expect(validateBacktestSession(filledSession)).toBe(true);
    expect(() => appendPendingOrderCancelled(filledSession, ORDER_A, progress(BAR_CLOSE), ISO)).toThrow('invalid_order');
  });

  it('rejects cancellation while rewound and while completed', () => {
    const working = workingSession();
    expect(() => appendPendingOrderCancelled(working, PLACE_ORDER_ID, progress(T0 - 60_000), ISO)).toThrow('rewound');
    expect(() => appendPendingOrderCancelled({ ...working, status: 'completed' }, PLACE_ORDER_ID, progress(), ISO))
      .toThrow('completed');
  });

  it('allows a replacement order at the very cursor the previous one was cancelled', () => {
    const cancelledAt = appendPendingOrderCancelled(workingSession(), PLACE_ORDER_ID, progress(), ISO);
    const replaced = appendPendingOrderCreated(cancelledAt, placement({ orderId: OTHER_ORDER_ID }), progress(), ISO);
    expect(replaced.orderEvents.map((event) => [event.kind, event.eventUtcMs]))
      .toEqual([['created', T0], ['cancelled', T0], ['created', T0]]);
    expect(validateBacktestSession(replaced)).toBe(true);
  });
});

describe('B2e-b2 Market command coupling', () => {
  const workingSession = () => appendPendingOrderCreated(session(), placement(), progress(), ISO);

  it('rejects every Entry-discriminant action while an order works, through the guard itself', () => {
    const working = workingSession();
    for (const candidate of [entry(), entry({ side: 'short', initialStopPrice: 101 })]) {
      // 'invalid_transition' is thrown BY the pending-entry guard. Without that
      // guard the append would run to completion and be caught only afterwards
      // by the b1 postcondition, as 'invalid_session' — so the reason, not just
      // the rejection, is what proves the new guard executed.
      expect(() => appendBacktestAction(working, candidate, progress(), ISO)).toThrow('invalid_transition');
      expect(() => appendBacktestAction(working, candidate, progress(), ISO)).not.toThrow('invalid_session');
    }
    // The guard is keyed on the discriminant alone, so it reads the same for an
    // Entry that would open an episode and one that would scale an open one.
    expect([entry().kind, entry({ side: 'short', initialStopPrice: 101 }).kind]).toEqual(['entry', 'entry']);
  });

  it('pins that an accepted Scale In carries the same canonical entry discriminant', () => {
    // Market-only, no pending order involved: this fixes the REPRESENTATION the
    // guard above is keyed on. There is no 'scale_in' action kind — a Scale In
    // is an Entry appended onto an open episode — so a guard on kind === 'entry'
    // necessarily covers it.
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    const scaled = appendBacktestAction(open, entry({ actionId: EXIT_ID, sequence: 2 }), progress(), ISO);
    expect(scaled.actions).toHaveLength(2);
    expect(scaled.actions.map((action) => action.kind)).toEqual(['entry', 'entry']);
    expect(projectBacktestSession(scaled).openAggregate?.entries).toHaveLength(2);
  });

  it('cannot represent an open position beside a working order at all', () => {
    // Why the two proofs above are separate: b1 forbids a working entry order
    // and an open position at the same cursor, so no VALID session can present a
    // Scale In while an order works. The state is unrepresentable, not untested.
    const working = workingSession();
    expect(validateBacktestSession({ ...working, actions: [entry()], revision: 3 })).toBe(false);
  });

  it('allows a Market Entry, and an unaffected Market Exit, at the cursor the order was cancelled', () => {
    const flat = appendPendingOrderCancelled(workingSession(), PLACE_ORDER_ID, progress(), ISO);
    const open = appendBacktestAction(flat, entry(), progress(), ISO);
    expect(open.actions).toHaveLength(1);
    expect(open.orderEvents).toHaveLength(2);
    expect(validateBacktestSession(open)).toBe(true);
    // Market Exit is untouched by pending semantics: no auto-cancel, no lookup.
    const closed = appendBacktestAction(open, exit(), progress(T0 + 60_000), ISO);
    expect(projectBacktestSession(closed).closedTrades).toHaveLength(1);
    expect(closed.orderEvents).toEqual(flat.orderEvents);
  });

  it('rejects a rewound Entry through the NEW combined authority, not the b1 span rule', () => {
    // The order is created a minute AHEAD of the Entry's decision instant. On b1
    // this history was already rejected — but only afterwards, by the stored
    // position/order coexistence invariant, as `invalid_session`. The b2 guard
    // must fire first and report the temporal reason.
    const ahead = appendPendingOrderCreated(session(), placement(), progress(T0 + 60_000), ISO);
    expect(projectBacktestSession(ahead, T0).rewound).toBe(true);
    expect(() => appendBacktestAction(ahead, entry(), progress(), ISO)).toThrow('rewound');
  });

  it('leaves Market-only sessions and their released rejections unchanged', () => {
    const open = appendBacktestAction(session(), entry(), progress(), ISO);
    expect(open.orderEvents).toEqual([]);
    expect(appendBacktestAction(open, entry({ actionId: EXIT_ID, sequence: 2 }), progress(), ISO).actions)
      .toHaveLength(2);
    expect(() => appendBacktestAction(session(), exit(), progress(), ISO)).toThrow('invalid');
  });
});

// ─── B2e-b3 — atomic pending fill ─────────────────────────────

const FILL_ACTION_ID = '5e000000-0000-4000-8000-00000000a001';
const FILL_TRADE_ID = '5e000000-0000-4000-8000-00000000a002';
const FILL_BAR_START = T0 + 60_000;
const FILL_BAR_CLOSE = FILL_BAR_START + 60_000;

const fillBar = (overrides: Partial<HistoricalBar> = {}): HistoricalBar =>
  ({ t: FILL_BAR_START, o: 100, h: 101, l: 99.5, c: 100.75, v: 500, ...overrides });
const fillCommand = (overrides: Partial<PendingOrderFill> = {}): PendingOrderFill => ({
  orderId: PLACE_ORDER_ID, bar: fillBar(), actionId: FILL_ACTION_ID, tradeId: FILL_TRADE_ID,
  clientCreatedAt: ISO, displayTimeframe: '1m', speed: 1, ...overrides,
});
/** Narrows the union so a produced Entry's own fields can be asserted. */
const entryAt = (filled: BacktestSession, index = 0): BacktestEntryAction => {
  const action = filled.actions[index];
  if (action.kind !== 'entry') throw new Error('expected a pending Entry');
  return action;
};
/** An active session holding exactly one working pending order created at T0. */
const workingFor = (overrides: Partial<PendingOrderPlacement> = {}) =>
  appendPendingOrderCreated(session(), placement(overrides), progress(), ISO);

describe('B2e-b3 atomic pending fill', () => {
  it('appends one FILLED event and one Entry in a single valid next session', () => {
    const before = workingFor();
    const filled = appendPendingOrderFill(before, fillCommand(), '2026-08-14T12:07:00.000Z');
    expect(filled.actions).toEqual([{
      actionVersion: 1, actionId: FILL_ACTION_ID, tradeId: FILL_TRADE_ID, sessionId: SESSION_ID,
      sequence: 1, kind: 'entry', side: 'long', quantity: 2, initialStopPrice: null,
      fill: {
        decisionUtcMs: FILL_BAR_CLOSE, sourceBarStartUtcMs: FILL_BAR_START,
        sourceBarCloseUtcMs: FILL_BAR_CLOSE, price: 100.25,
        basis: 'pending_order_trigger', orderId: PLACE_ORDER_ID,
      },
      clientCreatedAt: ISO,
    }]);
    expect(filled.orderEvents).toEqual([
      { kind: 'created', orderId: PLACE_ORDER_ID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2 },
      { kind: 'filled', orderId: PLACE_ORDER_ID, eventUtcMs: FILL_BAR_CLOSE, actionId: FILL_ACTION_ID },
    ]);
    // Exactly one action sequence is consumed; order events consume none.
    expect(filled.actions).toHaveLength(before.actions.length + 1);
    expect(filled.orderEvents).toHaveLength(before.orderEvents.length + 1);
    expect(filled.revision).toBe(before.revision + 1);
    expect(filled.updatedAt).toBe('2026-08-14T12:07:00.000Z');
    // The CREATED event is never edited, and the input session is never mutated.
    expect(filled.orderEvents[0]).toEqual(before.orderEvents[0]);
    expect(before.actions).toEqual([]);
    expect(before.orderEvents).toHaveLength(1);
    expect(validateBacktestSession(filled)).toBe(true);
  });

  it('derives the progress cursor from the decision and keeps only the caller view settings', () => {
    const filled = appendPendingOrderFill(workingFor(), fillCommand({ displayTimeframe: '15m', speed: 5 }), ISO);
    // Permanently equal by construction: the command accepts no cursor at all.
    expect(filled.cursorUtcMs).toBe(FILL_BAR_CLOSE);
    expect(filled.actions[0].fill.decisionUtcMs).toBe(filled.cursorUtcMs);
    expect(filled.orderEvents[1].eventUtcMs).toBe(filled.cursorUtcMs);
    expect(filled.actions[0].fill.sourceBarCloseUtcMs).toBe(filled.cursorUtcMs);
    expect(filled).toMatchObject({ displayTimeframe: '15m', speed: 5 });
  });

  it('resolves the order, leaves it non-working, and opens a new INITIAL position', () => {
    const filled = appendPendingOrderFill(workingFor(), fillCommand(), ISO);
    expect(workingPendingOrders(filled)).toEqual([]);
    expect(projectBacktestSession(filled).openAggregate).toMatchObject({
      tradeId: FILL_TRADE_ID, side: 'long', totalEntryQuantity: 2, remainingQuantity: 2,
      weightedAverageEntryPrice: 100.25, initialStopPrice: null, anchoredRisk: null,
    });
    expect(projectBacktestSession(filled).openAggregate?.entries).toHaveLength(1);
  });

  it('never routes through appendBacktestAction, whose released pending guard still rejects the same Entry', () => {
    const working = workingFor();
    const produced = appendPendingOrderFill(working, fillCommand(), ISO).actions[0];
    // The b2 rule is untouched and carries no bypass: the very Entry the
    // compound transform produced is still refused by the generic append.
    expect(() => appendBacktestAction(working, produced, progress(FILL_BAR_CLOSE), ISO)).toThrow('invalid_transition');
  });

  it('derives side, quantity, stop, price and every instant, ignoring any smuggled override', () => {
    const smuggled = {
      ...fillCommand(), side: 'short', quantity: 99, initialStopPrice: 50, price: 1,
      basis: 'revealed_1m_close', decisionUtcMs: 1, cursorUtcMs: 1, sourceBarCloseUtcMs: 1,
    } as unknown as PendingOrderFill;
    const filled = appendPendingOrderFill(workingFor(), smuggled, ISO);
    expect(filled.actions[0]).toMatchObject({ side: 'long', quantity: 2, initialStopPrice: null });
    expect(filled.actions[0].fill).toMatchObject({ price: 100.25, basis: 'pending_order_trigger', decisionUtcMs: FILL_BAR_CLOSE });
    expect(filled.cursorUtcMs).toBe(FILL_BAR_CLOSE);
  });

  it('produces the correct side, price, basis and linkage for all four order types', () => {
    const bar = fillBar({ o: 100.25, h: 101, l: 99.5, c: 100 });
    const expected: Record<PendingOrderType, 'long' | 'short'> = {
      buy_stop: 'long', sell_stop: 'short', buy_limit: 'long', sell_limit: 'short',
    };
    for (const [type, side] of Object.entries(expected) as [PendingOrderType, 'long' | 'short'][]) {
      const filled = appendPendingOrderFill(workingFor({ type }), fillCommand({ bar }), ISO);
      expect([type, entryAt(filled).side]).toEqual([type, side]);
      expect(filled.actions[0].fill).toEqual({
        decisionUtcMs: FILL_BAR_CLOSE, sourceBarStartUtcMs: FILL_BAR_START, sourceBarCloseUtcMs: FILL_BAR_CLOSE,
        price: 100.25, basis: 'pending_order_trigger', orderId: PLACE_ORDER_ID,
      });
      expect(validateBacktestSession(filled)).toBe(true);
    }
  });

  it('persists a gapped stop fill at the imported off-tick bar open, unrounded', () => {
    // Buy Stop 4200.00 gapped through: the bar opened at 4203.13, which is not
    // tick-aligned and is neither snapped nor rejected.
    const gapped = appendPendingOrderFill(
      workingFor({ price: 4200 }),
      fillCommand({ bar: fillBar({ o: 4203.13, h: 4203.5, l: 4203, c: 4203.25 }) }),
      ISO,
    );
    expect(gapped.actions[0].fill.price).toBe(4203.13);
    expect(gapped.orderEvents[0]).toMatchObject({ price: 4200 });
    expect(validateBacktestSession(gapped)).toBe(true);
  });

  it('gives a triggered limit no price improvement in either direction', () => {
    const buy = appendPendingOrderFill(
      workingFor({ type: 'buy_limit', price: 4200 }),
      fillCommand({ bar: fillBar({ o: 4199, h: 4199.5, l: 4198, c: 4198.5 }) }), ISO,
    );
    expect(buy.actions[0].fill.price).toBe(4200);
    const sell = appendPendingOrderFill(
      workingFor({ type: 'sell_limit', price: 4200 }),
      fillCommand({ bar: fillBar({ o: 4201, h: 4202, l: 4200.5, c: 4201.5 }) }), ISO,
    );
    expect(sell.actions[0].fill.price).toBe(4200);
    expect([entryAt(buy).side, entryAt(sell).side]).toEqual(['long', 'short']);
  });

  it('rejects a bar that does not satisfy the frozen trigger predicate', () => {
    const working = workingFor();
    // Buy Stop 100.25 never reached: this bar's high stops short of it.
    expect(() => appendPendingOrderFill(working, fillCommand({ bar: fillBar({ h: 100, c: 100 }) }), ISO))
      .toThrow('pending_trigger_mismatch');
    // A limit is not filled by exact touch, only by strict penetration.
    const touched = fillBar({ o: 100.5, h: 101, l: 100.25, c: 100.75 });
    expect(() => appendPendingOrderFill(workingFor({ type: 'buy_limit' }),
      fillCommand({ bar: touched }), ISO)).toThrow('pending_trigger_mismatch');
    expect(appendPendingOrderFill(workingFor({ type: 'buy_limit' }),
      fillCommand({ bar: { ...touched, l: 100.24 } }), ISO).actions[0].fill.price).toBe(100.25);
  });

  it('rejects the creation bar and every earlier bar, permanently', () => {
    const working = workingFor();
    // The order was created at T0, which is this bar's own close.
    expect(() => appendPendingOrderFill(working, fillCommand({ bar: fillBar({ t: T0 - 60_000 }) }), ISO))
      .toThrow('pending_trigger_mismatch');
    // One minute later the same bar shape triggers, so exclusion is temporal.
    expect(appendPendingOrderFill(working, fillCommand({ bar: fillBar({ t: T0 }) }), ISO)
      .actions[0].fill.sourceBarCloseUtcMs).toBe(FILL_BAR_START);
  });

  it('refuses terminal, unknown and non-working orders without resurrection', () => {
    const cancelled = appendPendingOrderCancelled(workingFor(), PLACE_ORDER_ID, progress(), ISO);
    expect(() => appendPendingOrderFill(cancelled, fillCommand(), ISO)).toThrow('invalid_order');
    expect(() => appendPendingOrderFill(workingFor(), fillCommand({ orderId: OTHER_ORDER_ID }), ISO)).toThrow('invalid_order');
    expect(() => appendPendingOrderFill(session(), fillCommand(), ISO)).toThrow('invalid_order');
    const filled = appendPendingOrderFill(workingFor(), fillCommand(), ISO);
    expect(() => appendPendingOrderFill(filled, fillCommand({
      actionId: OTHER_ORDER_ID, tradeId: PENDING_TRADE_ID,
    }), ISO)).toThrow('invalid_order');
  });

  it('rejects a completed session, malformed identity, metadata and market data', () => {
    const working = workingFor();
    expect(() => appendPendingOrderFill({ ...working, status: 'completed' }, fillCommand(), ISO)).toThrow('completed');
    expect(() => appendPendingOrderFill(working, fillCommand({ actionId: 'nope' }), ISO)).toThrow('invalid_action');
    expect(() => appendPendingOrderFill(working, fillCommand({ tradeId: 'nope' }), ISO)).toThrow('invalid_action');
    expect(() => appendPendingOrderFill(working, fillCommand({ clientCreatedAt: 'nope' }), ISO)).toThrow('invalid_action');
    expect(() => appendPendingOrderFill(working, fillCommand({ orderId: 'nope' }), ISO)).toThrow('invalid_order');
    expect(() => appendPendingOrderFill(working, fillCommand(), 'nope')).toThrow('invalid_order');
    expect(() => appendPendingOrderFill(working, fillCommand({ speed: 3 as never }), ISO)).toThrow('invalid_order');
    expect(() => appendPendingOrderFill(working, fillCommand({ displayTimeframe: '4h' as never }), ISO)).toThrow('invalid_order');
    for (const bar of [fillBar({ t: -1 }), fillBar({ o: 0 }), fillBar({ h: Number.NaN }), fillBar({ h: 99 }), fillBar({ l: 100.5 })]) {
      expect(() => appendPendingOrderFill(working, fillCommand({ bar }), ISO), JSON.stringify(bar)).toThrow('invalid_order');
    }
  });

  it('refuses to reuse an actionId or a tradeId this session has already traded', () => {
    const traded = appendBacktestAction(
      appendBacktestAction(session(), entry(), progress(), ISO), exit(), progress(T0 + 60_000), ISO,
    );
    const working = appendPendingOrderCreated(traded, placement(), progress(T0 + 60_000), ISO);
    const bar = fillBar({ t: T0 + 120_000 });
    expect(() => appendPendingOrderFill(working, fillCommand({ bar, tradeId: TRADE_ID }), ISO)).toThrow('invalid_transition');
    expect(() => appendPendingOrderFill(working, fillCommand({ bar, actionId: ENTRY_ID }), ISO)).toThrow('invalid_transition');
    expect(appendPendingOrderFill(working, fillCommand({ bar }), ISO).actions).toHaveLength(3);
  });

  it('numbers the pending Entry by action sequence alone, never by event count', () => {
    const traded = appendBacktestAction(
      appendBacktestAction(session(), entry(), progress(), ISO), exit(), progress(T0 + 60_000), ISO,
    );
    const working = appendPendingOrderCreated(traded, placement(), progress(T0 + 60_000), ISO);
    const filled = appendPendingOrderFill(working, fillCommand({ bar: fillBar({ t: T0 + 120_000 }) }), ISO);
    expect(filled.actions.map((action) => action.sequence)).toEqual([1, 2, 3]);
    expect(filled.orderEvents).toHaveLength(2);
  });

  it('cannot fire its defence-in-depth high-water guard for a genuinely working order', () => {
    // The combined mark equals the order's own CREATED instant, and B2e-a
    // requires a strictly later bar close, so no backward append is reachable.
    const working = workingFor();
    expect(projectBacktestSession(working).highWaterMarkUtcMs).toBe(T0);
    const filled = appendPendingOrderFill(working, fillCommand(), ISO);
    expect(filled.actions[0].fill.decisionUtcMs).toBeGreaterThan(T0);
    expect(projectBacktestSession(filled).rewound).toBe(false);
  });
});

describe('B2e-c4 canonical-opportunity frontier — domain', () => {
  const at = (cursorUtcMs: number) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });
  const fresh = (cursorUtcMs = T0) => createBacktestSession({
    sessionId: SESSION_ID, series: { root: 'NQ' as const, expiryYear: 2026, expiryMonth: 9, timeframe: '1m' as const },
    progress: at(cursorUtcMs), createdAt: ISO,
  });
  const TERMS = { orderId: PLACE_ORDER_ID, type: 'buy_limit' as const, price: 100, quantity: 1 };
  const workingAt = (createdAtUtcMs = T0) =>
    appendPendingOrderCreated(fresh(createdAtUtcMs), TERMS, at(createdAtUtcMs), ISO);

  it('starts a fresh session with its creation cursor as the frontier', () => {
    expect(fresh(T0).conditionalOrderFrontierUtcMs).toBe(T0);
    expect(fresh(T0).startedAtReplayUtcMs).toBe(T0);
  });

  it('never decreases, whatever the target, and leaves recency untouched', () => {
    const advanced = advanceConditionalOrderFrontier(fresh(T0), T0 + 120_000);
    expect(advanced.conditionalOrderFrontierUtcMs).toBe(T0 + 120_000);
    // A stale or backward target is absorbed by `max`, never a regression.
    expect(advanceConditionalOrderFrontier(advanced, T0).conditionalOrderFrontierUtcMs).toBe(T0 + 120_000);
    expect(advanceConditionalOrderFrontier(advanced, 0).conditionalOrderFrontierUtcMs).toBe(T0 + 120_000);
    // It bumps the CAS token but NOT user-visible content recency, so background
    // certification can never reorder the caller's session list.
    expect(advanced.revision).toBe(fresh(T0).revision + 1);
    expect(advanced.updatedAt).toBe(fresh(T0).updatedAt);
    expect(advanced.cursorUtcMs).toBe(fresh(T0).cursorUtcMs);
    expect(advanced.actions).toEqual([]);
    expect(advanced.orderEvents).toEqual([]);
  });

  it('is preserved by every other transform, including backward progress', () => {
    const advanced = advanceConditionalOrderFrontier(fresh(T0), T0 + 300_000);
    // A manual execution asserts an instant; it certifies nothing on its own.
    const acted = appendBacktestAction(advanced, entry(), at(T0), ISO);
    expect(acted.conditionalOrderFrontierUtcMs).toBe(T0 + 300_000);
    // Placement and cancellation are lifecycle events, not certifications.
    const placed = appendPendingOrderCreated(advanced, TERMS, at(T0 + 300_000), ISO);
    expect(placed.conditionalOrderFrontierUtcMs).toBe(T0 + 300_000);
    expect(appendPendingOrderCancelled(placed, PLACE_ORDER_ID, at(T0 + 300_000), ISO).conditionalOrderFrontierUtcMs)
      .toBe(T0 + 300_000);
  });

  it('admits creation at the frontier and refuses it behind, without rebasing anything', () => {
    const advanced = advanceConditionalOrderFrontier(fresh(T0), T0 + 120_000);
    // C == F is legal: no canonical close at or before the creation instant is
    // eligible for it, so nothing already certified could have triggered it.
    expect(appendPendingOrderCreated(advanced, TERMS, at(T0 + 120_000), ISO).orderEvents[0])
      .toMatchObject({ kind: 'created', eventUtcMs: T0 + 120_000 });
    // C > F is legal too.
    expect(appendPendingOrderCreated(advanced, TERMS, at(T0 + 180_000), ISO).orderEvents[0])
      .toMatchObject({ eventUtcMs: T0 + 180_000 });
    // C < F is refused — and the creation instant is NEVER rebased to F.
    expect(() => appendPendingOrderCreated(advanced, TERMS, at(T0 + 119_999), ISO)).toThrow('behind_frontier');
  });

  it('refuses to terminalize beyond the frontier and allows it at or behind', () => {
    const working = workingAt(T0);
    expect(() => appendPendingOrderCancelled(working, PLACE_ORDER_ID, at(T0 + 60_000), ISO))
      .toThrow('frontier_unresolved');
    // Certified through the cancellation instant, the same command is eligible.
    const certified = advanceConditionalOrderFrontier(working, T0 + 60_000);
    expect(appendPendingOrderCancelled(certified, PLACE_ORDER_ID, at(T0 + 60_000), ISO).orderEvents[1])
      .toMatchObject({ kind: 'cancelled', eventUtcMs: T0 + 60_000 });
    // K < F stays legal: every eligible close in `(C, K]` is a subset of the
    // certified closes, so a trigger would already have made the order FILLED.
    const far = advanceConditionalOrderFrontier(working, T0 + 600_000);
    expect(appendPendingOrderCancelled(far, PLACE_ORDER_ID, at(T0 + 60_000), ISO).orderEvents[1])
      .toMatchObject({ kind: 'cancelled', eventUtcMs: T0 + 60_000 });
    // K < C is still rejected for the RELEASED reason — the CREATED event puts
    // the canonical high-water at C, so that cursor is rewound — not for any
    // frontier reason. c4 adds a fence; it does not relabel released ones.
    expect(() => appendPendingOrderCancelled(far, PLACE_ORDER_ID, at(T0 - 60_000), ISO)).toThrow('rewound');
  });

  it('folds the frontier through a pending fill inside the same atomic session', () => {
    const order = workingAt(T0);
    expect(order.conditionalOrderFrontierUtcMs).toBe(T0);
    const filled = appendPendingOrderFill(order, {
      orderId: PLACE_ORDER_ID, bar: { t: T0, o: 150, h: 200, l: 99, c: 150, v: 1 },
      actionId: '66666666-6666-4666-8666-666666666666',
      tradeId: '77777777-7777-4777-8777-777777777777',
      clientCreatedAt: ISO, displayTimeframe: '1m', speed: 1,
    }, ISO);
    // ONE write carries the FILLED event, its Entry, AND the certification of
    // the instant that fill resolved. There is no second frontier write, so no
    // state holding only one half is ever emitted.
    expect(filled.conditionalOrderFrontierUtcMs).toBe(T0 + 60_000);
    expect(filled.actions[0].fill.decisionUtcMs).toBe(T0 + 60_000);
    expect(filled.revision).toBe(order.revision + 1);
  });

  it('accepts a cursor behind the frontier and a working order created behind it', () => {
    // `F > cursor` is ordinary: a rewind, or a frontier that committed before a
    // runtime publication that then failed.
    const rewound: BacktestSession = { ...advanceConditionalOrderFrontier(fresh(T0), T0 + 300_000), cursorUtcMs: T0 };
    expect(validateBacktestSession(rewound)).toBe(true);
    // An order proven no-trigger through F legitimately predates it. Requiring
    // `createdAt >= F` as a stored invariant would reject truthful history.
    const certified = advanceConditionalOrderFrontier(workingAt(T0), T0 + 300_000);
    expect(certified.orderEvents[0]).toMatchObject({ eventUtcMs: T0 });
    expect(certified.conditionalOrderFrontierUtcMs).toBe(T0 + 300_000);
    expect(validateBacktestSession(certified)).toBe(true);
    expect(workingPendingOrders(certified)).toHaveLength(1);
  });

  it('requires the frontier to be a canonical instant and an exact key', () => {
    for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2, '0', null, undefined]) {
      expect(validateBacktestSession({ ...fresh(T0), conditionalOrderFrontierUtcMs: value }), String(value)).toBe(false);
    }
    const partial: Record<string, unknown> = { ...fresh(T0) };
    delete partial.conditionalOrderFrontierUtcMs;
    expect(validateBacktestSession(partial)).toBe(false);
    expect(validateBacktestSession({ ...fresh(T0), extra: 1 })).toBe(false);
  });

  it('refuses to certify a completed session or an uncanonical target', () => {
    expect(() => advanceConditionalOrderFrontier({ ...fresh(T0), status: 'completed' }, T0 + 60_000)).toThrow('completed');
    expect(() => advanceConditionalOrderFrontier(fresh(T0), -1)).toThrow('invalid_session');
    expect(() => advanceConditionalOrderFrontier(fresh(T0), 1.5)).toThrow('invalid_session');
  });
});

describe('B2e-c4 v2 byte language and legacy bootstrap', () => {
  const v2 = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 2, sessionId: SESSION_ID,
    series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
    status: 'active', createdAt: ISO, updatedAt: ISO,
    startedAtReplayUtcMs: T0, cursorUtcMs: T0, displayTimeframe: '1m', speed: 1,
    revision: 1, actions: [], orderEvents: [], ...overrides,
  });

  it('proves itself as v2 in its own terms and is never judged as v3', () => {
    expect(validateLegacyBacktestSessionV2(v2())).toBe(true);
    // A v2 record carries no frontier, so it is not a v3 record...
    expect(validateBacktestSession(v2())).toBe(false);
    // ...and a v3 record is not a v2 record. Both languages are exact.
    expect(validateLegacyBacktestSessionV2({ ...v2(), schemaVersion: 3, pendingOrderFrontierUtcMs: T0 })).toBe(false);
    expect(validateLegacyBacktestSessionV2({ ...v2(), pendingOrderFrontierUtcMs: T0 })).toBe(false);
    // Malformed v2 bytes are never normalized into apparent validity.
    expect(validateLegacyBacktestSessionV2(v2({ revision: 0 }))).toBe(false);
    expect(validateLegacyBacktestSessionV2(v2({ orderEvents: 'no' }))).toBe(false);
  });

  it('bootstraps an order-free session at the furthest instant its bytes can prove', () => {
    // No pending history at all: the stored cursor is the strongest proof there
    // is, and admitting a later CREATE there is exactly right.
    expect(upgradeLegacyBacktestSessionV2(v2({ cursorUtcMs: T0 + 600_000 }) as never).conditionalOrderFrontierUtcMs)
      .toBe(T0 + 600_000);
    // A rewound cursor cannot pull it below the canonical execution high-water.
    // A forward excursion the user later rewound past is unrecoverable from the
    // bytes and is deliberately NOT reconstructed: on resume the runtime returns
    // to the stored cursor and genuinely re-crosses that span.
    const acted = v2({
      cursorUtcMs: T0, revision: 2,
      actions: [{ ...entry(), fill: { ...entry().fill, decisionUtcMs: T0 + 300_000, sourceBarStartUtcMs: T0 + 240_000, sourceBarCloseUtcMs: T0 + 300_000 } }],
    });
    expect(upgradeLegacyBacktestSessionV2(acted as never).conditionalOrderFrontierUtcMs).toBe(T0 + 300_000);
  });

  it('floors a legacy WORKING order at its creation instant so no unresolved span is claimed', () => {
    const stored = v2({
      cursorUtcMs: T0 + 600_000, revision: 2,
      orderEvents: [{ kind: 'created', orderId: PLACE_ORDER_ID, eventUtcMs: T0 + 60_000, type: 'buy_limit', price: 100, quantity: 1 }],
    });
    const upgraded = upgradeLegacyBacktestSessionV2(stored as never);
    // The combined high-water already folds CREATED, so `base >= C` always and
    // the floor is exactly the creation instant. Claiming the stored cursor
    // would declare `(C, cursor]` resolved when nothing ever resolved it — and
    // the resume scan would then skip the very span it exists to cover.
    expect(upgraded.conditionalOrderFrontierUtcMs).toBe(T0 + 60_000);
    expect(validateBacktestSession(upgraded)).toBe(true);
  });

  it('grandfathers terminal legacy history without auditing or rewriting it', () => {
    // A pre-c4 cancellation could have been written over an unresolved lifetime,
    // because the released command required only `K >= C`. c4 neither repairs
    // nor quarantines that: no validator reads market data, and the append-only
    // bytes are preserved exactly as stored.
    const stored = v2({
      cursorUtcMs: T0 + 600_000, revision: 3,
      orderEvents: [
        { kind: 'created', orderId: PLACE_ORDER_ID, eventUtcMs: T0 + 60_000, type: 'buy_limit', price: 100, quantity: 1 },
        { kind: 'cancelled', orderId: PLACE_ORDER_ID, eventUtcMs: T0 + 300_000 },
      ],
    });
    const upgraded = upgradeLegacyBacktestSessionV2(stored as never);
    expect(upgraded.orderEvents).toEqual(stored.orderEvents);
    // Nothing is working, so the frontier is PROSPECTIVE admission authority
    // only. It makes no retrospective claim about that cancelled lifetime.
    expect(upgraded.conditionalOrderFrontierUtcMs).toBe(T0 + 600_000);
    expect(validateBacktestSession(upgraded)).toBe(true);
  });

  it('upgrades a v1 record under the same prospective rule', () => {
    const v1 = {
      schemaVersion: 1, sessionId: SESSION_ID,
      series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
      status: 'active', createdAt: ISO, updatedAt: ISO,
      startedAtReplayUtcMs: T0, cursorUtcMs: T0 + 120_000, displayTimeframe: '1m', speed: 1,
      revision: 1, actions: [],
    };
    expect(validateLegacyBacktestSessionV1(v1)).toBe(true);
    const upgraded = upgradeLegacyBacktestSession(v1 as never);
    expect(upgraded.schemaVersion).toBe(5);
    expect(upgraded.orderEvents).toEqual([]);
    expect(upgraded.protectionEvents).toEqual([]);
    expect(upgraded.conditionalOrderFrontierUtcMs).toBe(T0 + 120_000);
  });
});

/**
 * B2e-e — the ATOMIC PENDING-ORDER PRICE REPLACEMENT.
 *
 * One semantic operation, one transform, one revision, one canonical byte
 * representation. These tests pin the pair, its order, its instant, what it
 * preserves, what it refuses, and the frontier equality that follows from being
 * a cancellation and a placement at once.
 */
describe('B2e-e atomic pending-order price replacement', () => {
  const REPLACEMENT_ORDER_ID = '5e000000-0000-4000-8000-0000000000e6';
  const workingSession = () => appendPendingOrderCreated(session(), placement(), progress(), ISO);
  const replacement = (overrides: Partial<PendingOrderReplacement> = {}): PendingOrderReplacement => ({
    orderId: PLACE_ORDER_ID, newOrderId: REPLACEMENT_ORDER_ID, price: 101.5,
    capturedReferencePrice: 100, ...overrides,
  });

  it('enforces the strict canonical-reference replacement matrix for all four preserved types', () => {
    const matrix = [
      ['buy_limit', 99.75, 100.25],
      ['sell_limit', 100.25, 99.75],
      ['buy_stop', 100.25, 99.75],
      ['sell_stop', 99.75, 100.25],
    ] as const;
    for (const [type, validPrice, invalidPrice] of matrix) {
      const originalPrice = type === 'buy_limit' || type === 'sell_stop' ? 99.5 : 100.5;
      const working = appendPendingOrderCreated(session(), placement({
        type, price: originalPrice, quantity: 7, capturedReferencePrice: 100,
      }), progress(), ISO);
      const valid = appendPendingOrderReplaced(working, replacement({
        price: validPrice, capturedReferencePrice: 100,
      }), progress(), ISO);
      expect(valid.orderEvents[2]).toMatchObject({ type, price: validPrice, quantity: 7 });
      for (const price of [invalidPrice, 100]) {
        expect(() => appendPendingOrderReplaced(working, replacement({
          price, capturedReferencePrice: 100,
        }), progress(), ISO), `${type} @ ${price}`).toThrow('invalid_order');
      }
    }
  });

  it('appends CANCELLED O1 then CREATED O2 at exactly the same instant', () => {
    const working = workingSession();
    const replaced = appendPendingOrderReplaced(working, replacement(), progress(), ISO);
    expect(replaced.orderEvents).toEqual([
      { kind: 'created', orderId: PLACE_ORDER_ID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2 },
      { kind: 'cancelled', orderId: PLACE_ORDER_ID, eventUtcMs: T0 },
      { kind: 'created', orderId: REPLACEMENT_ORDER_ID, eventUtcMs: T0, type: 'buy_stop', price: 101.5, quantity: 2 },
    ]);
    expect(validateBacktestSession(replaced)).toBe(true);
  });

  /*
   * THE CANONICAL ORDER, PINNED. `validatePendingOrderEvents` would accept the
   * reverse — the two events are at the same instant and belong to different
   * orders — but one semantic operation may have only ONE byte representation,
   * or exact-pair recovery would have to recognize two.
   */
  it('emits the pair in ONE canonical order, cancellation first', () => {
    const replaced = appendPendingOrderReplaced(workingSession(), replacement(), progress(), ISO);
    const appended = replaced.orderEvents.slice(1).map((event) => [event.kind, event.orderId]);
    expect(appended).toEqual([['cancelled', PLACE_ORDER_ID], ['created', REPLACEMENT_ORDER_ID]]);
    // The reverse arrangement is a legal HISTORY, which is exactly why the
    // canonical choice above has to be asserted rather than assumed.
    const reversed: PendingOrderEvent[] = [
      replaced.orderEvents[0], replaced.orderEvents[2], replaced.orderEvents[1],
    ];
    expect(validateBacktestSession({ ...replaced, orderEvents: reversed })).toBe(true);
  });

  it('burns EXACTLY ONE revision for the whole operation', () => {
    const working = workingSession();
    const replaced = appendPendingOrderReplaced(working, replacement(), progress(), ISO);
    expect(replaced.revision).toBe(working.revision + 1);
    // Composing the same outcome from the two released commands would burn two.
    const composed = appendPendingOrderCreated(
      appendPendingOrderCancelled(working, PLACE_ORDER_ID, progress(), ISO),
      { orderId: REPLACEMENT_ORDER_ID, type: 'buy_stop', price: 101.5, quantity: 2 }, progress(), ISO,
    );
    expect(composed.revision).toBe(working.revision + 2);
  });

  it('keeps the session at schema v4 and adds no field of its own', () => {
    const working = workingSession();
    const replaced = appendPendingOrderReplaced(working, replacement(), progress(), ISO);
    expect(replaced.schemaVersion).toBe(5);
    expect(Object.keys(replaced).sort()).toEqual(Object.keys(working).sort());
  });

  it('preserves the type and the quantity of ALL FOUR order types', () => {
    for (const type of ['buy_limit', 'sell_limit', 'buy_stop', 'sell_stop'] as PendingOrderType[]) {
      for (const quantity of [1, 7]) {
        const working = appendPendingOrderCreated(session(), placement({ type, quantity }), progress(), ISO);
        const price = type === 'buy_limit' || type === 'sell_stop' ? 99.5 : 101.5;
        const replaced = appendPendingOrderReplaced(working, replacement({ price }), progress(), ISO);
        expect(replaced.orderEvents[2]).toEqual({
          kind: 'created', orderId: REPLACEMENT_ORDER_ID, eventUtcMs: T0, type, price, quantity,
        });
      }
    }
  });

  it('leaves exactly ONE working order, the replacement', () => {
    const replaced = appendPendingOrderReplaced(workingSession(), replacement(), progress(), ISO);
    const working = workingPendingOrders(replaced);
    expect(working).toHaveLength(1);
    expect(working[0]).toMatchObject({ orderId: REPLACEMENT_ORDER_ID, price: 101.5, type: 'buy_stop', quantity: 2 });
  });

  it('persists the supplied progress and wall-clock metadata', () => {
    const replaced = appendPendingOrderReplaced(workingSession(), replacement(), {
      cursorUtcMs: T0, displayTimeframe: '15m', speed: 5,
    }, '2026-08-14T13:00:00.000Z');
    expect(replaced).toMatchObject({
      cursorUtcMs: T0, displayTimeframe: '15m', speed: 5, updatedAt: '2026-08-14T13:00:00.000Z',
    });
  });

  it('validates the new price without rounding or snapping it', () => {
    for (const price of [100.1, 0, -101.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => appendPendingOrderReplaced(workingSession(), replacement({ price }), progress(), ISO))
        .toThrow('invalid_order');
    }
    expect(appendPendingOrderReplaced(workingSession(), replacement({ price: 100.5 }), progress(), ISO)
      .orderEvents[2]).toMatchObject({ price: 100.5 });
  });

  it('refuses a replacement that changes nothing', () => {
    expect(() => appendPendingOrderReplaced(workingSession(), replacement({ price: 100.25 }), progress(), ISO))
      .toThrow('invalid_order');
  });

  it('rejects malformed, reused and self-referential identities', () => {
    for (const bad of [
      replacement({ orderId: 'not-a-uuid' }),
      replacement({ newOrderId: 'not-a-uuid' }),
      replacement({ newOrderId: PLACE_ORDER_ID }),
      // O2 must be genuinely new to THIS session's history.
      replacement({ newOrderId: PLACE_ORDER_ID, orderId: PLACE_ORDER_ID }),
      replacement({ orderId: OTHER_ORDER_ID }),
    ]) {
      expect(() => appendPendingOrderReplaced(workingSession(), bad, progress(), ISO)).toThrow('invalid_order');
    }
  });

  it('rejects a target that is not the durable working order', () => {
    const cancelled = appendPendingOrderCancelled(workingSession(), PLACE_ORDER_ID, progress(), ISO);
    expect(() => appendPendingOrderReplaced(cancelled, replacement(), progress(), ISO)).toThrow('invalid_order');
    const filledSession = pendingSession() as BacktestSession;
    expect(() => appendPendingOrderReplaced(filledSession, replacement({ orderId: ORDER_A }), progress(BAR_CLOSE), ISO))
      .toThrow('invalid_order');
  });

  it('rejects replacement while completed, while rewound, and on malformed metadata', () => {
    const working = workingSession();
    expect(() => appendPendingOrderReplaced({ ...working, status: 'completed' }, replacement(), progress(), ISO))
      .toThrow('completed');
    expect(() => appendPendingOrderReplaced(working, replacement(), progress(T0 - 60_000), ISO)).toThrow('rewound');
    expect(() => appendPendingOrderReplaced(working, replacement(), { ...progress(), speed: 3 as never }, ISO))
      .toThrow('invalid_order');
    expect(() => appendPendingOrderReplaced(working, replacement(), progress(), 'not-an-instant'))
      .toThrow('invalid_order');
  });

  /*
   * THE FRONTIER RULE. A replacement is a cancellation AND a placement, so it
   * inherits both released guards and only equality survives them. Certifying
   * `(F, E]` belongs to the caller, which is the only layer that reads market
   * data; this transform never rebases E and never certifies anything itself.
   */
  it('refuses an edit instant BEHIND the certified frontier', () => {
    const working = advanceConditionalOrderFrontier(workingSession(), T0 + 120_000);
    // Placed at T0, frontier now at T0+120s, so an edit at T0+60s is behind it.
    expect(() => appendPendingOrderReplaced(working, replacement(), progress(T0 + 60_000), ISO))
      .toThrow('behind_frontier');
  });

  it('refuses an edit instant BEYOND the certified frontier', () => {
    const working = workingSession();
    expect(working.conditionalOrderFrontierUtcMs).toBe(T0);
    expect(() => appendPendingOrderReplaced(working, replacement(), progress(T0 + 60_000), ISO))
      .toThrow('frontier_unresolved');
    expect(workingPendingOrders(working)).toHaveLength(1);
  });

  it('accepts exactly E === F, at the frontier wherever it stands', () => {
    const certified = advanceConditionalOrderFrontier(workingSession(), T0 + 120_000);
    const replaced = appendPendingOrderReplaced(certified, replacement(), progress(T0 + 120_000), ISO);
    expect(replaced.orderEvents.slice(1).map((event) => event.eventUtcMs)).toEqual([T0 + 120_000, T0 + 120_000]);
    expect(replaced.conditionalOrderFrontierUtcMs).toBe(T0 + 120_000);
    expect(validateBacktestSession(replaced)).toBe(true);
  });

  it('may itself be replaced again, chaining one revision at a time', () => {
    const THIRD = '5e000000-0000-4000-8000-0000000000e7';
    const once = appendPendingOrderReplaced(workingSession(), replacement(), progress(), ISO);
    const twice = appendPendingOrderReplaced(
      once, { orderId: REPLACEMENT_ORDER_ID, newOrderId: THIRD, price: 102.75 }, progress(), ISO);
    expect(twice.revision).toBe(once.revision + 1);
    expect(twice.orderEvents).toHaveLength(5);
    expect(workingPendingOrders(twice).map((order) => order.orderId)).toEqual([THIRD]);
    expect(validateBacktestSession(twice)).toBe(true);
  });

  it('never touches the actions array or the certification frontier', () => {
    const working = workingSession();
    const replaced = appendPendingOrderReplaced(working, replacement(), progress(), ISO);
    expect(replaced.actions).toEqual(working.actions);
    expect(replaced.conditionalOrderFrontierUtcMs).toBe(working.conditionalOrderFrontierUtcMs);
  });
});
