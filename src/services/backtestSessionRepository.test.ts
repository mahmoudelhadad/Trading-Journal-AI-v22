import { describe, expect, expectTypeOf, it } from 'vitest';
import repositorySource from './backtestSessionRepository.ts?raw';
import {
  appendBacktestAction, createBacktestSession, projectBacktestSession,
  validateBacktestAction, validateBacktestSession, validateLegacyBacktestSessionV1, workingPendingOrders,
  type MarketEntryWithProtection, type PendingOrderFill, type PendingOrderPlacement, type PendingOrderReplacement,
  type ProtectiveOrderCancellation, type ProtectiveOrderCreation, type ProtectiveOrderReplacement, type ProtectiveTrigger,
} from '@calculations/backtestSession.js';
import { utcDayOf, type HistoricalBar } from '@apptypes/marketData.js';
import { USER_STORAGE_LOGICAL_KEYS, createUserStorageScope, type RawStorage } from './storageNamespace.js';
import {
  BACKTEST_SESSIONS_LOCK_NAME, BACKTEST_SESSIONS_STORAGE_KEY, createBacktestSessionRepository,
  type BacktestActionResult, type BacktestRepositoryFailureCode, type BacktestSessionRepository,
  type CertifiedManualExitRequest,
} from './backtestSessionRepository.js';

describe('Auto-Bracket atomic repository command', () => {
  it('exposes a dedicated enterMarketWithProtection command instead of sequencing public commands', () => {
    const repository = setup().repository as { enterMarketWithProtection?: unknown };
    expect(repository.enterMarketWithProtection).toBeTypeOf('function');
  });
});

describe('Auto-Bracket repository atomicity and exact recovery', () => {
  const SL = 'b1000000-0000-4000-8000-000000000001';
  const TP = 'b1000000-0000-4000-8000-000000000002';
  const command = (overrides: Partial<MarketEntryWithProtection> = {}): MarketEntryWithProtection => ({
    actionId: AID, tradeId: TID, stopLossProtectiveOrderId: SL, takeProfitProtectiveOrderId: TP,
    side: 'long', quantity: 2, initialStopPrice: 99,
    fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0,
      price: 100, basis: 'revealed_1m_close' },
    clientCreatedAt: ISO, displayTimeframe: '5m', speed: 2,
    stopLossTicks: 4, takeProfitTicks: 8, ...overrides,
  });
  const enter = async (h: ReturnType<typeof setup>, value = command(), revision = 1) => {
    await h.repository.createSession(makeSession());
    return h.repository.enterMarketWithProtection(SID, revision, makeSession().series, value, ISO);
  };
  const fillProtection = async (
    h: ReturnType<typeof setup>, type: 'stop_loss' | 'take_profit',
  ) => {
    const protectiveOrderId = type === 'stop_loss' ? SL : TP;
    const siblingProtectiveOrderId = type === 'stop_loss' ? TP : SL;
    const price = type === 'stop_loss' ? 99 : 102;
    const actionId = type === 'stop_loss'
      ? 'b1000000-0000-4000-8000-000000000003'
      : 'b1000000-0000-4000-8000-000000000004';
    return h.repository.resolveProtectiveTrigger(SID, 2, {
      protectiveOrderId,
      expectedTradeId: TID,
      expectedSide: 'long',
      expectedRemainingQuantity: 2,
      expectedSiblingProtectiveOrderId: siblingProtectiveOrderId,
      bar: { t: T0, o: 100, h: type === 'stop_loss' ? 100 : 102.25,
        l: type === 'stop_loss' ? 99 : 100, c: price, v: 1 },
      decision: {
        protectiveOrderId, tradeId: TID, type, triggerPrice: price, fillPrice: price,
        sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000,
        decisionUtcMs: T0 + 60_000,
      },
      actionId,
      clientCreatedAt: ISO,
      displayTimeframe: '1m',
      speed: 1,
    }, ISO);
  };

  it('uses one lock-scoped verified envelope write and one revision for Entry + SL + TP', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    const writes = h.storage.writes;
    const result = await h.repository.enterMarketWithProtection(SID, 1, makeSession().series, command(), ISO);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(h.storage.writes).toBe(writes + 1);
    expect(result.value).toMatchObject({ revision: 2, cursorUtcMs: T0,
      conditionalOrderFrontierUtcMs: T0, displayTimeframe: '5m', speed: 2 });
    expect(result.value.actions).toHaveLength(1);
    expect(result.value.protectionEvents.map((event) => event.kind)).toEqual(['CREATED', 'CREATED']);
  });

  it('recovers an exact landed command before stale revision and adds no write or revision', async () => {
    const h = setup(); const first = await enter(h);
    expect(first.ok).toBe(true);
    const writes = h.storage.writes;
    const retry = await h.repository.enterMarketWithProtection(SID, 1, makeSession().series, command(), ISO);
    expect(retry).toMatchObject({ ok: true, idempotent: true, value: { revision: 2 } });
    expect(h.storage.writes).toBe(writes);
  });

  it('uses the captured fill for both derived prices and captured references', async () => {
    const h = setup(); const value = command({ fill: { ...command().fill, price: 101 } });
    const result = await enter(h, value);
    expect(result.ok && result.value.protectionEvents).toEqual([
      { kind: 'CREATED', protectiveOrderId: SL, tradeId: TID, eventUtcMs: T0,
        type: 'stop_loss', price: 100, capturedReferencePrice: 101 },
      { kind: 'CREATED', protectiveOrderId: TP, tradeId: TID, eventUtcMs: T0,
        type: 'take_profit', price: 103, capturedReferencePrice: 101 },
    ]);
  });

  it('rejects off-tick fill, invalid/missing offsets, behind-frontier, and pending work with no write', async () => {
    for (const value of [
      command({ fill: { ...command().fill, price: 100.1 } }),
      command({ stopLossTicks: 0 }), command({ takeProfitTicks: 0 }),
      command({ stopLossTicks: undefined as never }), command({ takeProfitTicks: undefined as never }),
    ]) {
      const h = setup(); await h.repository.createSession(makeSession()); const writes = h.storage.writes;
      expect((await h.repository.enterMarketWithProtection(SID, 1, makeSession().series, value, ISO)).ok).toBe(false);
      expect(h.storage.writes).toBe(writes);
    }
    const behind = setup(); await behind.repository.createSession({ ...makeSession(), conditionalOrderFrontierUtcMs: T0 + 1 });
    const behindWrites = behind.storage.writes;
    expect(await behind.repository.enterMarketWithProtection(SID, 1, makeSession().series, command(), ISO))
      .toMatchObject({ ok: false, code: 'behind_frontier' });
    expect(behind.storage.writes).toBe(behindWrites);

    const pending = setup(); await pending.repository.createSession(makeSession());
    await pending.repository.placePendingOrder(SID, 1, {
      orderId: PROTECTIVE_ID, type: 'buy_limit', price: 99, quantity: 1, capturedReferencePrice: 100,
    }, progress(), ISO);
    const pendingWrites = pending.storage.writes;
    expect(await pending.repository.enterMarketWithProtection(SID, 2, makeSession().series, command(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(pending.storage.writes).toBe(pendingWrites);
  });

  it('permits K > F only for fresh valid Flat state with no conditional work', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    const K = T0 + 60_000;
    const result = await h.repository.enterMarketWithProtection(SID, 1, makeSession().series, command({
      fill: { ...command().fill, decisionUtcMs: K, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: K },
    }), ISO);
    expect(result).toMatchObject({ ok: true, value: { cursorUtcMs: K, conditionalOrderFrontierUtcMs: K } });
  });

  it('classifies action, trade, SL, and TP identity reuse as collision', async () => {
    for (const kind of ['action', 'trade', 'sl', 'tp'] as const) {
      const h = setup(); await h.repository.createSession(makeSession());
      const ordinary = action({
        actionId: kind === 'action' ? AID : 'c1000000-0000-4000-8000-000000000001',
        tradeId: kind === 'trade' ? TID : 'c1000000-0000-4000-8000-000000000002',
      });
      const opened = await h.repository.appendAction(SID, 1, ordinary, progress(), ISO);
      if ((kind === 'sl' || kind === 'tp') && opened.ok) {
        await h.repository.createProtectiveOrder(SID, 2, {
          protectiveOrderId: kind === 'sl' ? SL : TP, tradeId: ordinary.tradeId,
          type: 'stop_loss', price: 99, capturedReferencePrice: 100,
        }, progress(), ISO);
      }
      const revision = kind === 'sl' || kind === 'tp' ? 3 : 2;
      expect(await h.repository.enterMarketWithProtection(SID, revision, makeSession().series, command(), ISO))
        .toMatchObject({ ok: false, code: 'id_collision' });
    }
  });

  it('rejects half, reversed, and non-adjacent creation batches without repairing them', async () => {
    for (const mutate of [
      (events: unknown[]) => events.slice(0, 1),
      (events: unknown[]) => [events[1], events[0]],
      (events: unknown[]) => [events[0], { kind: 'CANCELLED', protectiveOrderId: SL, eventUtcMs: T0 }, events[1]],
      (events: Array<Record<string, unknown>>) => [{ ...events[0], price: 98.75 }, events[1]],
      (events: Array<Record<string, unknown>>) => [events[0], { ...events[1], price: 102.25 }],
    ]) {
      const h = setup(); await enter(h); const raw = h.storage.values.get(h.key)!;
      const envelope = JSON.parse(raw); envelope.sessions[SID].protectionEvents = mutate(envelope.sessions[SID].protectionEvents);
      h.storage.values.set(h.key, JSON.stringify(envelope));
      const writes = h.storage.writes;
      expect(await h.repository.enterMarketWithProtection(SID, 1, makeSession().series, command(), ISO))
        .toMatchObject({ ok: false, code: 'id_collision' });
      expect(h.storage.writes).toBe(writes);
    }
  });

  it('allows later legal terminal history without invalidating exact recovery', async () => {
    const h = setup(); const first = await enter(h); expect(first.ok).toBe(true);
    await h.repository.cancelProtectiveOrder(SID, 2, { protectiveOrderId: SL, tradeId: TID }, progress(), ISO);
    await h.repository.cancelProtectiveOrder(SID, 3, { protectiveOrderId: TP, tradeId: TID }, progress(), ISO);
    const writes = h.storage.writes;
    expect(await h.repository.enterMarketWithProtection(SID, 1, makeSession().series, command(), ISO))
      .toMatchObject({ ok: true, idempotent: true, value: { revision: 4 } });
    expect(h.storage.writes).toBe(writes);
  });

  it.each(['stop_loss', 'take_profit'] as const)(
    'recovers the original exact compound command after a legal %s FILLED lifecycle',
    async (type) => {
      const h = setup(); const first = await enter(h); expect(first.ok).toBe(true);
      expect(await fillProtection(h, type)).toMatchObject({ ok: true });
      const stored = storedSession(h);
      expect(stored.actions).toHaveLength(2);
      expect(stored.actions[1]).toMatchObject({ kind: 'exit', tradeId: TID,
        fill: { basis: 'protective_order_trigger' } });
      expect(stored.protectionEvents).toContainEqual(expect.objectContaining({
        kind: 'FILLED', protectiveOrderId: type === 'stop_loss' ? SL : TP,
        actionId: stored.actions[1].actionId,
      }));
      expect(validateBacktestSession(stored)).toBe(true);
      const writes = h.storage.writes;
      expect(await h.repository.enterMarketWithProtection(SID, 1, makeSession().series, command(), ISO))
        .toMatchObject({ ok: true, idempotent: true, value: { revision: 3 } });
      expect(h.storage.writes).toBe(writes);
    },
  );
});
import {
  scanProtectiveOrdersForward, type ManualExitNoTriggerCertification,
} from './protectiveOrderResolver.js';
import type { BacktestAction, BacktestEntryAction, BacktestSession } from '@apptypes/backtestSession.js';

const OWNER = 'a1234567-89ab-4cde-8fab-0123456789ab';
const OTHER = 'b1234567-89ab-4cde-8fab-0123456789ab';
const SID = '11111111-1111-4111-8111-111111111111';
const AID = '22222222-2222-4222-8222-222222222222';
const TID = '33333333-3333-4333-8333-333333333333';
const T0 = 1_700_000_040_000;
const ISO = '2026-08-14T12:00:00.000Z';
const progress = (cursorUtcMs = T0) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });
const makeSession = () => createBacktestSession({ sessionId: SID, series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' }, progress: progress(), createdAt: ISO });
const action = (overrides: Partial<BacktestEntryAction> = {}): BacktestEntryAction => ({
  actionVersion: 1, actionId: AID, tradeId: TID, sessionId: SID, sequence: 1, kind: 'entry', side: 'long', quantity: 1, initialStopPrice: 99,
  fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0, price: 100, basis: 'revealed_1m_close' }, clientCreatedAt: ISO, ...overrides,
});

it('declares the exact truthful appendAction result contract', () => {
  type AppendResult = Awaited<ReturnType<BacktestSessionRepository['appendAction']>>;
  type FailureCode = Extract<AppendResult, { ok: false }>['code'];
  type SuccessValue = Extract<AppendResult, { ok: true }>['value'];

  expectTypeOf<AppendResult>().toEqualTypeOf<BacktestActionResult>();
  expectTypeOf<'protective_certification_required'>().toExtend<FailureCode>();
  expectTypeOf<'protection_working'>().toExtend<FailureCode>();
  expectTypeOf<BacktestRepositoryFailureCode>().toExtend<FailureCode>();
  expectTypeOf<SuccessValue>().toEqualTypeOf<BacktestSession>();
  expectTypeOf<string>().not.toExtend<FailureCode>();
  expectTypeOf<'random_failure_code'>().not.toExtend<FailureCode>();
  expect(repositorySource).not.toMatch(/\bas\s+unknown\s+as\b|\bas\s+any\b/);
});

const PROTECTIVE_ID = 'a2000000-0000-4000-8000-000000000001';
const PROTECTIVE_ID_2 = 'a2000000-0000-4000-8000-000000000002';
const protectiveCreation = (
  overrides: Partial<ProtectiveOrderCreation> = {},
): ProtectiveOrderCreation => ({
  protectiveOrderId: PROTECTIVE_ID, tradeId: TID, type: 'stop_loss',
  price: 99.75, capturedReferencePrice: 100.13, ...overrides,
});
const protectiveCancellation = (
  overrides: Partial<ProtectiveOrderCancellation> = {},
): ProtectiveOrderCancellation => ({ protectiveOrderId: PROTECTIVE_ID, tradeId: TID, ...overrides });
const withOpenTrade = async (h: ReturnType<typeof setup>) => {
  await h.repository.createSession(makeSession());
  await h.repository.appendAction(SID, 1, action(), progress(), ISO);
  return h;
};
const withProtectiveOrder = async (h: ReturnType<typeof setup>) => {
  await withOpenTrade(h);
  await h.repository.createProtectiveOrder(SID, 2, protectiveCreation(), progress(), ISO);
  return h;
};

const PROTECTIVE_EXIT_ID = 'a2000000-0000-4000-8000-000000000003';
const PROTECTIVE_T = T0 + 60_000;
const protectiveBar = (overrides: Partial<HistoricalBar> = {}): HistoricalBar => ({
  t: T0, o: 100, h: 101, l: 99, c: 100, v: 1, ...overrides,
});
const protectiveTrigger = (overrides: Partial<ProtectiveTrigger> = {}): ProtectiveTrigger => ({
  protectiveOrderId: PROTECTIVE_ID,
  expectedTradeId: TID,
  expectedSide: 'long',
  expectedRemainingQuantity: 1,
  expectedSiblingProtectiveOrderId: null,
  bar: protectiveBar(),
  decision: {
    protectiveOrderId: PROTECTIVE_ID, tradeId: TID, type: 'stop_loss',
    triggerPrice: 99.75, fillPrice: 99.75,
    sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: PROTECTIVE_T, decisionUtcMs: PROTECTIVE_T,
  },
  actionId: PROTECTIVE_EXIT_ID,
  clientCreatedAt: ISO,
  displayTimeframe: '1m',
  speed: 1,
  ...overrides,
});
const withProtectivePair = async (h: ReturnType<typeof setup>) => {
  await withProtectiveOrder(h);
  await h.repository.createProtectiveOrder(SID, 3, protectiveCreation({
    protectiveOrderId: PROTECTIVE_ID_2, type: 'take_profit', price: 100.25,
  }), progress(), ISO);
  return h;
};

describe('repository protective atomic replacement', () => {
  const P2 = 'a2000000-0000-4000-8000-000000000009';
  const replacement = (overrides: Partial<ProtectiveOrderReplacement> = {}): ProtectiveOrderReplacement => ({
    protectiveOrderId: PROTECTIVE_ID, newProtectiveOrderId: P2,
    price: 99.5, capturedReferencePrice: 100.13, ...overrides,
  });

  it('uses one verified envelope write and recovers the exact contiguous pair', async () => {
    const h = await withProtectiveOrder(setup());
    const writes = h.storage.writes;
    const first = await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO);
    expect(first).toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(writes + 1);
    expect(storedSession(h).protectionEvents.slice(-2)).toEqual([
      { kind: 'CANCELLED', protectiveOrderId: PROTECTIVE_ID, eventUtcMs: T0 },
      { kind: 'CREATED', protectiveOrderId: P2, tradeId: TID, eventUtcMs: T0,
        type: 'stop_loss', price: 99.5, capturedReferencePrice: 100.13 },
    ]);
    const after = h.storage.writes;
    expect(await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(after);
  });

  it('reports divergent P2 meaning as id_collision', async () => {
    const h = await withProtectiveOrder(setup());
    expect((await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO)).ok).toBe(true);
    expect(await h.repository.replaceProtectiveOrder(SID, 3,
      replacement({ price: 99.25 }), progress(), ISO)).toMatchObject({ ok: false, code: 'id_collision' });
    expect(await h.repository.replaceProtectiveOrder(SID, 3,
      replacement({ capturedReferencePrice: 100.5 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
  });

  it('requires pair adjacency rather than matching P1/P2 facts found elsewhere', async () => {
    const h = await withProtectiveOrder(setup());
    expect((await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO)).ok).toBe(true);
    expect((await h.repository.createProtectiveOrder(SID, 4, protectiveCreation({
      protectiveOrderId: PROTECTIVE_ID_2, type: 'take_profit', price: 100.25,
    }), progress(), ISO)).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    const events = envelope.sessions[SID].protectionEvents;
    envelope.sessions[SID].protectionEvents = [events[0], events[1], events[3], events[2]];
    expect(validateBacktestSession(envelope.sessions[SID])).toBe(true);
    h.storage.values.set(h.key, JSON.stringify(envelope));
    expect(await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
  });

  it.each([
    ['same price', { price: 99.75 }, 'invalid_protection'],
    ['off tick', { price: 99.6 }, 'invalid_protection'],
    ['wrong Q side', { price: 100.25, capturedReferencePrice: 100 }, 'invalid_protection'],
    ['invalid P2', { newProtectiveOrderId: 'bad' }, 'invalid_protection'],
    ['reused P1', { newProtectiveOrderId: PROTECTIVE_ID }, 'invalid_protection'],
  ] as const)('performs no write for %s', async (_label, overrides, code) => {
    const h = await withProtectiveOrder(setup());
    const writes = h.storage.writes;
    expect(await h.repository.replaceProtectiveOrder(SID, 3,
      replacement(overrides as Partial<ProtectiveOrderReplacement>), progress(), ISO))
      .toMatchObject({ ok: false, code });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(3);
  });

  it('enforces behind/equal/ahead frontier and revision ordering', async () => {
    const ahead = await withProtectiveOrder(setup());
    expect(await ahead.repository.replaceProtectiveOrder(
      SID, 3, replacement(), progress(T0 + 60_000), ISO,
    )).toMatchObject({ ok: false, code: 'frontier_unresolved' });
    expect((await ahead.repository.advanceConditionalOrderFrontier(SID, 3, T0 + 120_000)).ok).toBe(true);
    expect(await ahead.repository.replaceProtectiveOrder(
      SID, 4, replacement(), progress(T0 + 60_000), ISO,
    )).toMatchObject({ ok: false, code: 'behind_frontier' });
    expect(await ahead.repository.replaceProtectiveOrder(
      SID, 3, replacement(), progress(T0 + 120_000), ISO,
    )).toMatchObject({ ok: false, code: 'stale_revision' });
    expect(await ahead.repository.replaceProtectiveOrder(
      SID, 4, replacement(), progress(T0 + 120_000), ISO,
    )).toMatchObject({ ok: true });
  });

  it('recovers the exact pair after later legal P2 terminal history', async () => {
    const h = await withProtectiveOrder(setup());
    expect((await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO)).ok).toBe(true);
    expect((await h.repository.cancelProtectiveOrder(SID, 4,
      { protectiveOrderId: P2, tradeId: TID }, progress(), ISO)).ok).toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
  });

  it('never treats P1 terminal with P2 absent as recoverable success', async () => {
    const h = await withProtectiveOrder(setup());
    expect((await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), ISO)).ok)
      .toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.replaceProtectiveOrder(SID, 3, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
    expect(h.storage.writes).toBe(writes);
  });
});

describe('B2e-f1 A.3 — repository protective create', () => {
  it('uses the shared lock and performs one verified write with one revision bump', async () => {
    const h = await withOpenTrade(setup());
    const beforeWrites = h.storage.writes;
    const result = await h.repository.createProtectiveOrder(
      SID, 2, protectiveCreation(), progress(), '2026-08-14T12:02:00.000Z',
    );
    expect(result).toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(beforeWrites + 1);
    expect(storedSession(h)).toMatchObject({ revision: 3, updatedAt: '2026-08-14T12:02:00.000Z' });
    expect(storedSession(h).protectionEvents).toEqual([{
      kind: 'CREATED', protectiveOrderId: PROTECTIVE_ID, tradeId: TID, eventUtcMs: T0,
      type: 'stop_loss', price: 99.75, capturedReferencePrice: 100.13,
    }]);
  });

  it('recovers the exact create before frontier and revision, even after later terminal history', async () => {
    const h = await withProtectiveOrder(setup());
    expect((await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), ISO)).ok).toBe(true);
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 4, T0 + 120_000)).ok).toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.createProtectiveOrder(SID, 2, protectiveCreation(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
  });

  it('reports divergent reused identity as id_collision before stale revision', async () => {
    const h = await withProtectiveOrder(setup());
    const writes = h.storage.writes;
    expect(await h.repository.createProtectiveOrder(
      SID, 2, protectiveCreation({ price: 99.5 }), progress(), ISO,
    )).toMatchObject({ ok: false, code: 'id_collision' });
    expect(h.storage.writes).toBe(writes);
  });

  it('enforces behind/equal/forward-first/forward-sibling frontier rules and stale revision', async () => {
    const behind = await withOpenTrade(setup());
    await behind.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 60_000);
    expect(await behind.repository.createProtectiveOrder(SID, 3, protectiveCreation(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'behind_frontier' });

    const first = await withOpenTrade(setup());
    expect(await first.repository.createProtectiveOrder(
      SID, 2, protectiveCreation(), progress(T0 + 60_000), ISO,
    )).toMatchObject({ ok: true });
    expect(storedSession(first).conditionalOrderFrontierUtcMs).toBe(T0 + 60_000);
    expect(await first.repository.createProtectiveOrder(SID, 3, protectiveCreation({
      protectiveOrderId: PROTECTIVE_ID_2, type: 'take_profit', price: 100.25,
    }), progress(T0 + 120_000), ISO)).toMatchObject({ ok: false, code: 'frontier_unresolved' });
    expect(await first.repository.createProtectiveOrder(SID, 2, protectiveCreation({
      protectiveOrderId: PROTECTIVE_ID_2, type: 'take_profit', price: 100.25,
    }), progress(T0 + 60_000), ISO)).toMatchObject({ ok: false, code: 'stale_revision' });
  });

  it('preserves outcome_unknown recovery and writes a full current envelope on the first legacy mutation', async () => {
    const ambiguous = await withOpenTrade(setup());
    const original = ambiguous.storage.getItem.bind(ambiguous.storage);
    let reads = 0;
    ambiguous.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await ambiguous.repository.createProtectiveOrder(SID, 2, protectiveCreation(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    ambiguous.storage.getItem = original;
    expect(await ambiguous.repository.createProtectiveOrder(SID, 2, protectiveCreation(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });

    const legacy = setup();
    legacy.storage.values.set(legacy.key, f1Envelope(1, f1V1Session({
      cursorUtcMs: T0, actions: [action()],
    })));
    expect(await legacy.repository.createProtectiveOrder(SID, 1, protectiveCreation(), progress(), ISO))
      .toMatchObject({ ok: true });
    const envelope = JSON.parse(legacy.storage.values.get(legacy.key)!);
    expect(envelope).toMatchObject({ schemaVersion: 5, sessions: { [SID]: {
      schemaVersion: 5, revision: 2, protectionEvents: [expect.objectContaining({ protectiveOrderId: PROTECTIVE_ID })],
    } } });
    expect(envelope.sessions[SID]).not.toHaveProperty('pendingOrderFrontierUtcMs');
  });
});

describe('B2e-f1 A.3 — repository protective cancel', () => {
  it('cancels the exact identity once, leaves F unchanged, and recovers only at the exact instant', async () => {
    const h = await withProtectiveOrder(setup());
    const frontier = storedSession(h).conditionalOrderFrontierUtcMs;
    const beforeWrites = h.storage.writes;
    expect(await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), '2026-08-14T12:03:00.000Z'))
      .toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(beforeWrites + 1);
    expect(storedSession(h)).toMatchObject({ revision: 4, updatedAt: '2026-08-14T12:03:00.000Z' });
    expect(storedSession(h).conditionalOrderFrontierUtcMs).toBe(frontier);
    expect(await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(await h.repository.cancelProtectiveOrder(SID, 4, protectiveCancellation(), progress(T0 + 1), ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
  });

  it('rejects wrong identity/trade, stale revision, and E > F without target substitution', async () => {
    const h = await withProtectiveOrder(setup());
    expect(await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation({
      protectiveOrderId: PROTECTIVE_ID_2,
    }), progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_protection' });
    expect(await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation({
      tradeId: 'a2000000-0000-4000-8000-000000000099',
    }), progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_protection' });
    expect(await h.repository.cancelProtectiveOrder(SID, 2, protectiveCancellation(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'stale_revision' });
    expect(await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'frontier_unresolved' });
  });

  it('rejects filled and already-cancelled targets and cannot cancel against legacy bytes', async () => {
    const cancelled = await withProtectiveOrder(setup());
    await cancelled.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), ISO);
    expect(await cancelled.repository.cancelProtectiveOrder(SID, 4, protectiveCancellation(), progress(T0 + 1), ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });

    const filled = await withProtectiveOrder(setup());
    const envelope = JSON.parse(filled.storage.values.get(filled.key)!);
    const stored = envelope.sessions[SID];
    stored.actions.push({
      actionVersion: 1, actionId: 'a2000000-0000-4000-8000-000000000003', tradeId: TID,
      sessionId: SID, sequence: 2, kind: 'exit', quantity: 1,
      fill: { decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000,
        price: 99.75, basis: 'protective_order_trigger', protectiveOrderId: PROTECTIVE_ID },
      clientCreatedAt: ISO,
    });
    stored.protectionEvents.push({ kind: 'FILLED', protectiveOrderId: PROTECTIVE_ID,
      eventUtcMs: T0 + 60_000, actionId: 'a2000000-0000-4000-8000-000000000003' });
    stored.cursorUtcMs = T0 + 60_000;
    stored.conditionalOrderFrontierUtcMs = T0 + 60_000;
    stored.revision = 4;
    filled.storage.values.set(filled.key, JSON.stringify(envelope));
    expect(validateBacktestSession(stored)).toBe(true);
    expect(await filled.repository.cancelProtectiveOrder(SID, 4, protectiveCancellation(), progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });

    const legacy = setup();
    legacy.storage.values.set(legacy.key, f1Envelope(1, f1V1Session({ actions: [action()], cursorUtcMs: T0 })));
    expect(await legacy.repository.cancelProtectiveOrder(SID, 1, protectiveCancellation(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
    expect(JSON.parse(legacy.storage.values.get(legacy.key)!).schemaVersion).toBe(1);
  });

  it('preserves outcome_unknown and exact retry recovery without a second write', async () => {
    const h = await withProtectiveOrder(setup());
    const original = h.storage.getItem.bind(h.storage);
    let reads = 0;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.getItem = original;
    const writes = h.storage.writes;
    expect(await h.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
  });
});

describe('B2e-f3a.2 — repository durable protective trigger', () => {
  it('uses one lock/write/revision for Exit-All, FILLED, cursor and frontier', async () => {
    const h = await withProtectiveOrder(setup());
    const writes = h.storage.writes;
    const result = await h.repository.resolveProtectiveTrigger(SID, 3, protectiveTrigger(), ISO);
    expect(result).toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(writes + 1);
    expect(storedSession(h)).toMatchObject({
      revision: 4, cursorUtcMs: PROTECTIVE_T, conditionalOrderFrontierUtcMs: PROTECTIVE_T,
    });
    const stored = storedSession(h);
    expect(stored.actions[stored.actions.length - 1]).toMatchObject({
      kind: 'exit', actionId: PROTECTIVE_EXIT_ID, tradeId: TID, quantity: 1,
      fill: { basis: 'protective_order_trigger', protectiveOrderId: PROTECTIVE_ID,
        decisionUtcMs: PROTECTIVE_T, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: PROTECTIVE_T },
    });
    expect(stored.protectionEvents[stored.protectionEvents.length - 1]).toEqual({
      kind: 'FILLED', protectiveOrderId: PROTECTIVE_ID,
      eventUtcMs: PROTECTIVE_T, actionId: PROTECTIVE_EXIT_ID,
    });
  });

  it('appends FILLED before the exact sibling CANCELLED in the same write', async () => {
    const h = await withProtectivePair(setup());
    const writes = h.storage.writes;
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, protectiveTrigger({
      expectedSiblingProtectiveOrderId: PROTECTIVE_ID_2,
    }), ISO)).toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(writes + 1);
    expect(storedSession(h).protectionEvents.slice(-2)).toEqual([
      { kind: 'FILLED', protectiveOrderId: PROTECTIVE_ID,
        eventUtcMs: PROTECTIVE_T, actionId: PROTECTIVE_EXIT_ID },
      { kind: 'CANCELLED', protectiveOrderId: PROTECTIVE_ID_2, eventUtcMs: PROTECTIVE_T },
    ]);
    expect(validateBacktestSession(storedSession(h))).toBe(true);
  });

  it('rejects stale revision/frontier, changed fingerprints, and non-reproducing evidence without writes', async () => {
    const h = await withProtectiveOrder(setup());
    const cases: Array<[number, ProtectiveTrigger, string]> = [
      [2, protectiveTrigger(), 'stale_revision'],
      [3, protectiveTrigger({ expectedRemainingQuantity: 2 }), 'invalid_protection'],
      [3, protectiveTrigger({ expectedSide: 'short' }), 'invalid_protection'],
      [3, protectiveTrigger({ expectedTradeId: 'a2000000-0000-4000-8000-000000000099' }), 'invalid_protection'],
      [3, protectiveTrigger({ expectedSiblingProtectiveOrderId: PROTECTIVE_ID_2 }), 'invalid_protection'],
      [3, protectiveTrigger({ bar: protectiveBar({ l: 100 }) }), 'protective_trigger_mismatch'],
    ];
    for (const [revision, command, code] of cases) {
      const writes = h.storage.writes;
      expect(await h.repository.resolveProtectiveTrigger(SID, revision, command, ISO))
        .toMatchObject({ ok: false, code });
      expect(h.storage.writes).toBe(writes);
    }
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    envelope.sessions[SID].conditionalOrderFrontierUtcMs = PROTECTIVE_T;
    h.storage.values.set(h.key, JSON.stringify(envelope));
    const writes = h.storage.writes;
    expect(await h.repository.resolveProtectiveTrigger(SID, 3, protectiveTrigger(), ISO))
      .toMatchObject({ ok: false, code: 'stale_revision' });
    expect(h.storage.writes).toBe(writes);
  });

  it('recovers an exact landed outcome_unknown before revision/frontier guards with no duplicate write', async () => {
    const h = await withProtectivePair(setup());
    const original = h.storage.getItem.bind(h.storage);
    let reads = 0;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    const command = protectiveTrigger({ expectedSiblingProtectiveOrderId: PROTECTIVE_ID_2 });
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, command, ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.getItem = original;
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 5, PROTECTIVE_T + 120_000)).ok).toBe(true);
    expect((await h.repository.saveProgress(SID, 6, progress(PROTECTIVE_T + 120_000), ISO)).ok).toBe(true);
    expect((await h.repository.placePendingOrder(SID, 7, {
      orderId: 'a2000000-0000-4000-8000-000000000004', type: 'buy_stop', price: 101, quantity: 1,
      capturedReferencePrice: 100,
    }, progress(PROTECTIVE_T + 120_000), ISO)).ok).toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, command, ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).actions.filter((candidate) => candidate.actionId === PROTECTIVE_EXIT_ID)).toHaveLength(1);
    expect(storedSession(h).protectionEvents.filter((event) => event.kind === 'FILLED'
      && event.actionId === PROTECTIVE_EXIT_ID)).toHaveLength(1);
  });

  it('does not recover a landed action/FILLED pair when its required sibling cancellation is missing', async () => {
    const h = await withProtectivePair(setup());
    const command = protectiveTrigger({ expectedSiblingProtectiveOrderId: PROTECTIVE_ID_2 });
    expect((await h.repository.resolveProtectiveTrigger(SID, 4, command, ISO)).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    envelope.sessions[SID].protectionEvents = envelope.sessions[SID].protectionEvents
      .filter((event: { kind: string }) => event.kind !== 'CANCELLED');
    h.storage.values.set(h.key, JSON.stringify(envelope));
    const writes = h.storage.writes;
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, command, ISO))
      .toMatchObject({ ok: false, code: 'corrupt' });
    expect(h.storage.writes).toBe(writes);
  });

  it('classifies divergent stable action/protection identity as collision, never success', async () => {
    const h = await withProtectivePair(setup());
    const command = protectiveTrigger({ expectedSiblingProtectiveOrderId: PROTECTIVE_ID_2 });
    expect((await h.repository.resolveProtectiveTrigger(SID, 4, command, ISO)).ok).toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, {
      ...command, clientCreatedAt: '2026-08-14T12:00:01.000Z',
    }, ISO)).toMatchObject({ ok: false, code: 'id_collision' });
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, {
      ...command, expectedSide: 'short',
    }, ISO)).toMatchObject({ ok: false, code: 'id_collision' });
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, {
      ...command, expectedSiblingProtectiveOrderId: null,
    }, ISO)).toMatchObject({ ok: false, code: 'id_collision' });
    expect(await h.repository.resolveProtectiveTrigger(SID, 4, {
      ...command, protectiveOrderId: PROTECTIVE_ID_2,
    }, ISO)).toMatchObject({ ok: false, code: 'id_collision' });
    expect(h.storage.writes).toBe(writes);
  });

  it('retries an unchanged not-landed outcome_unknown as one real write and rejects concurrent semantic change', async () => {
    const notLanded = await withProtectiveOrder(setup());
    const original = notLanded.storage.getItem.bind(notLanded.storage);
    let reads = 0;
    notLanded.storage.dropWrite = true;
    notLanded.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await notLanded.repository.resolveProtectiveTrigger(SID, 3, protectiveTrigger(), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    notLanded.storage.dropWrite = false;
    notLanded.storage.getItem = original;
    const beforeRetry = notLanded.storage.writes;
    expect(await notLanded.repository.resolveProtectiveTrigger(SID, 3, protectiveTrigger(), ISO))
      .toMatchObject({ ok: true });
    expect(notLanded.storage.writes).toBe(beforeRetry + 1);

    const changed = await withProtectiveOrder(setup());
    const changedOriginal = changed.storage.getItem.bind(changed.storage);
    let changedReads = 0;
    changed.storage.dropWrite = true;
    changed.storage.getItem = (key: string) => {
      changedReads += 1; if (changedReads === 2) throw new Error('read'); return changedOriginal(key);
    };
    expect(await changed.repository.resolveProtectiveTrigger(SID, 3, protectiveTrigger(), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    changed.storage.dropWrite = false;
    changed.storage.getItem = changedOriginal;
    expect((await changed.repository.cancelProtectiveOrder(SID, 3, protectiveCancellation(), progress(), ISO)).ok)
      .toBe(true);
    expect(await changed.repository.resolveProtectiveTrigger(SID, 3, protectiveTrigger(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
  });
});

class MemoryStorage implements RawStorage {
  values = new Map<string, string>();
  writes = 0;
  failRead = false; failWrite: Error | null = null; dropWrite = false;
  /** Stores these bytes instead of the supplied ones, to model a divergent readback. */
  substituteWrite: string | null = null;
  getItem(key: string) { if (this.failRead) throw new Error('read'); return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.writes += 1; if (this.failWrite) throw this.failWrite; if (!this.dropWrite) this.values.set(key, this.substituteWrite ?? value); }
  removeItem(key: string) { this.values.delete(key); }
}
const immediate = async <T>(_name: string, task: () => Promise<T>) => task();
const setup = (owner = OWNER) => {
  const storage = new MemoryStorage();
  const scope = createUserStorageScope(owner, storage);
  return { storage, scope, key: scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY), repository: createBacktestSessionRepository(scope, { runExclusive: immediate }) };
};

describe('BacktestSessionRepository', () => {
  it('treats a missing key as empty without eager creation', async () => {
    const h = setup();
    expect(await h.repository.listSessions()).toEqual({ ok: true, value: [] });
    expect(h.storage.values.size).toBe(0);
  });

  it('creates the exact owner-scoped key only on explicit creation and lists it', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    expect([...h.storage.values.keys()]).toEqual([`fxj:user:v1:${OWNER}:${BACKTEST_SESSIONS_STORAGE_KEY}`]);
    const listed = await h.repository.listSessions();
    expect(listed.ok && listed.value[0].sessionId).toBe(SID);
  });

  it('isolates exact captured owners', async () => {
    const storage = new MemoryStorage();
    const a = createBacktestSessionRepository(createUserStorageScope(OWNER, storage), { runExclusive: immediate });
    const b = createBacktestSessionRepository(createUserStorageScope(OTHER, storage), { runExclusive: immediate });
    await a.createSession(makeSession());
    expect(await b.listSessions()).toEqual({ ok: true, value: [] });
  });

  it('changes only B2b bytes across representative session and trading mutations', async () => {
    const storage = new MemoryStorage();
    const scope = createUserStorageScope(OWNER, storage);
    for (const key of USER_STORAGE_LOGICAL_KEYS.filter((key) => key !== BACKTEST_SESSIONS_STORAGE_KEY)) {
      storage.values.set(scope.physicalKey(key), `scoped:${key}:\u0000preserved`);
      storage.values.set(key, `legacy:${key}:\r\npreserved`);
    }
    const protectedBefore = new Map(storage.values);
    const repository = createBacktestSessionRepository(scope, { runExclusive: immediate });

    expect((await repository.createSession(makeSession())).ok).toBe(true);
    expect((await repository.saveProgress(SID, 1, progress(), '2026-08-14T12:00:00.500Z')).ok).toBe(true);
    expect((await repository.appendAction(SID, 2, action(), progress(), '2026-08-14T12:00:01.000Z')).ok).toBe(true);
    const exitAction = {
      actionVersion: 1 as const, actionId: '44444444-4444-4444-8444-444444444444', tradeId: TID,
      sessionId: SID, sequence: 2, kind: 'exit' as const, quantity: 1,
      fill: {
        decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0,
        sourceBarCloseUtcMs: T0 + 60_000, price: 101.25, basis: 'revealed_1m_close' as const,
      },
      clientCreatedAt: '2026-08-14T12:01:00.000Z',
    };
    expect((await repository.appendAction(SID, 3, exitAction,
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z')).ok).toBe(true);
    expect((await repository.completeSession(SID, 4,
      progress(T0 + 60_000), '2026-08-14T12:01:01.000Z')).ok).toBe(true);

    const b2bPhysicalKey = scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);
    expect([...storage.values.keys()].sort()).toEqual([...protectedBefore.keys(), b2bPhysicalKey].sort());
    for (const [key, raw] of protectedBefore) expect(storage.values.get(key)).toBe(raw);
    expect(storage.values.get(b2bPhysicalKey)).toContain(`"sessionId":"${SID}"`);
    expect([...storage.values.keys()].filter((key) => !protectedBefore.has(key))).toEqual([b2bPhysicalKey]);
  });

  it('uses the frozen exclusive lock name and re-reads inside it', async () => {
    const h = setup(); const names: string[] = [];
    const repo = createBacktestSessionRepository(h.scope, { runExclusive: async (name, task) => { names.push(name); return task(); } });
    await repo.createSession(makeSession());
    expect(names).toEqual([BACKTEST_SESSIONS_LOCK_NAME]);
  });

  it('observes a competing committed revision injected at lock acquisition', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    const repo = createBacktestSessionRepository(h.scope, { runExclusive: async (_name, task) => {
      const envelope = JSON.parse(h.storage.values.get(h.key)!);
      envelope.sessions[SID].revision = 2;
      envelope.sessions[SID].updatedAt = '2026-08-14T12:00:01.000Z';
      h.storage.values.set(h.key, JSON.stringify(envelope));
      return task();
    } });
    expect(await repo.saveProgress(SID, 1, progress(T0 + 2), '2026-08-14T12:00:02.000Z'))
      .toMatchObject({ ok: false, code: 'stale_revision' });
  });

  it('fails closed without Web Locks and writes nothing', async () => {
    const h = setup();
    const repo = createBacktestSessionRepository(h.scope, { runExclusive: async () => { throw new Error('lock_unavailable'); } });
    expect(await repo.createSession(makeSession())).toMatchObject({ ok: false, code: 'lock_unavailable' });
    expect(h.storage.values.size).toBe(0);
  });

  it('increments revision once for verified progress and rejects stale revision', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    const saved = await h.repository.saveProgress(SID, 1, progress(T0 + 1), '2026-08-14T12:00:01.000Z');
    expect(saved.ok && saved.value.revision).toBe(2);
    expect(await h.repository.saveProgress(SID, 1, progress(T0 + 2), '2026-08-14T12:00:02.000Z')).toMatchObject({ ok: false, code: 'stale_revision' });
  });

  it('resolves identical duplicate action before stale revision with byte-identical no-op', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    const first = await h.repository.appendAction(SID, 1, action(), progress(), ISO);
    expect(first.ok).toBe(true);
    const before = h.storage.values.get(h.key);
    const duplicate = await h.repository.appendAction(SID, 1, action(), progress(T0 + 999), '2026-08-14T12:01:00.000Z');
    expect(duplicate).toMatchObject({ ok: true, idempotent: true });
    expect(duplicate.ok && duplicate.value.revision).toBe(2);
    expect(duplicate.ok && duplicate.value.updatedAt).toBe(ISO);
    expect(h.storage.values.get(h.key)).toBe(before);
  });

  it('resolves same-ID different canonical content as collision before stale revision', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    await h.repository.appendAction(SID, 1, action(), progress(), ISO);
    await h.repository.saveProgress(SID, 2, progress(T0 + 1), '2026-08-14T12:00:01.000Z');
    const beforeRaw = h.storage.values.get(h.key);
    const beforeList = await h.repository.listSessions();
    expect(beforeList.ok).toBe(true);
    if (!beforeList.ok) return;
    const beforeSession = beforeList.value[0];
    const writesBeforeCollision = h.storage.writes;

    expect(await h.repository.appendAction(SID, 2, action({ quantity: 2 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });

    const afterList = await h.repository.listSessions();
    expect(afterList.ok).toBe(true);
    if (!afterList.ok) return;
    expect(h.storage.writes).toBe(writesBeforeCollision);
    expect(h.storage.values.get(h.key)).toBe(beforeRaw);
    expect(afterList.value[0]).toEqual(beforeSession);
    expect(afterList.value[0]).toMatchObject({ revision: 3, updatedAt: '2026-08-14T12:00:01.000Z' });
    expect(afterList.value[0].actions).toEqual([action()]);
  });

  it('keeps repeated New York wall-clock actions distinct by canonical UTC fill identity', async () => {
    const firstUtcMs = Date.parse('2024-11-03T05:30:00.000Z');
    const secondUtcMs = Date.parse('2024-11-03T06:30:00.000Z');
    const h = setup();
    const initial = createBacktestSession({
      sessionId: SID, series: makeSession().series, progress: progress(firstUtcMs), createdAt: ISO,
    });
    const firstAction = action({ fill: {
      decisionUtcMs: firstUtcMs, sourceBarStartUtcMs: firstUtcMs - 60_000,
      sourceBarCloseUtcMs: firstUtcMs, price: 100, basis: 'revealed_1m_close',
    } });
    const repeatedWallClockAction = action({ fill: {
      decisionUtcMs: secondUtcMs, sourceBarStartUtcMs: secondUtcMs - 60_000,
      sourceBarCloseUtcMs: secondUtcMs, price: 100, basis: 'revealed_1m_close',
    } });
    await h.repository.createSession(initial);
    expect((await h.repository.appendAction(SID, 1, firstAction, progress(firstUtcMs), ISO)).ok).toBe(true);
    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;

    expect(await h.repository.appendAction(SID, 1, repeatedWallClockAction, progress(secondUtcMs), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
    expect(firstUtcMs).not.toBe(secondUtcMs);
    expect(firstAction.fill.sourceBarStartUtcMs).not.toBe(repeatedWallClockAction.fill.sourceBarStartUtcMs);
    expect(firstAction.fill.sourceBarCloseUtcMs).not.toBe(repeatedWallClockAction.fill.sourceBarCloseUtcMs);
    expect(firstAction.fill.decisionUtcMs).not.toBe(repeatedWallClockAction.fill.decisionUtcMs);
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);
  });

  it('rejects an absent action at stale revision without renumbering or writing', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    await h.repository.saveProgress(SID, 1, progress(T0 + 1), '2026-08-14T12:00:01.000Z');
    const before = h.storage.values.get(h.key);
    expect(await h.repository.appendAction(SID, 1, action(), progress(), ISO)).toMatchObject({ ok: false, code: 'stale_revision' });
    expect(h.storage.values.get(h.key)).toBe(before);
  });

  it('preserves and reports malformed, unknown-schema, and owner-mismatched raw bytes', async () => {
    for (const [raw, code] of [
      ['{broken', 'corrupt'],
      [JSON.stringify({ schemaVersion: 6, ownerUserId: OWNER, sessions: {} }), 'unsupported_schema'],
      [JSON.stringify({ schemaVersion: 1, ownerUserId: OTHER, sessions: {} }), 'owner_mismatch'],
    ] as const) {
      const h = setup(); h.storage.values.set(h.key, raw);
      expect(await h.repository.listSessions()).toMatchObject({ ok: false, code });
      expect(h.storage.values.get(h.key)).toBe(raw);
    }
  });

  it('reports read, write, quota, and read-back verification failures', async () => {
    const read = setup(); read.storage.failRead = true;
    expect(await read.repository.listSessions()).toMatchObject({ ok: false, code: 'read_failed' });
    const write = setup(); write.storage.failWrite = new Error('write');
    expect(await write.repository.createSession(makeSession())).toMatchObject({ ok: false, code: 'write_failed' });
    const quota = setup(); quota.storage.failWrite = new DOMException('full', 'QuotaExceededError');
    expect(await quota.repository.createSession(makeSession())).toMatchObject({ ok: false, code: 'quota_exceeded' });
    const dropped = setup(); dropped.storage.dropWrite = true;
    expect(await dropped.repository.createSession(makeSession())).toMatchObject({ ok: false, code: 'verification_failed' });
  });

  it('reports outcome_unknown when post-write read-back throws', async () => {
    const h = setup(); let reads = 0;
    const scope = { ...h.scope, getRaw: (key: Parameters<typeof h.scope.getRaw>[0]) => { reads += 1; if (reads > 1) throw new Error('verify'); return h.scope.getRaw(key); } };
    const repo = createBacktestSessionRepository(scope, { runExclusive: immediate });
    expect(await repo.createSession(makeSession())).toMatchObject({ ok: false, code: 'outcome_unknown' });
    expect(h.storage.values.has(h.key)).toBe(true);
  });

  it('reloads one exact open Entry identity and refuses completion until flat', async () => {
    const h = setup();
    const persistedEntry = action({
      side: 'short', quantity: 7, initialStopPrice: 101.25,
      fill: {
        decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0,
        price: 100.25, basis: 'revealed_1m_close',
      },
      clientCreatedAt: '2026-08-14T11:59:59.123Z',
    });
    await h.repository.createSession(makeSession());
    await h.repository.appendAction(SID, 1, persistedEntry, progress(), ISO);
    const listed = await h.repository.listSessions();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const reloaded = listed.value[0];
    expect(reloaded.actions).toEqual([persistedEntry]);
    expect(reloaded.actions[0]).toEqual({
      actionVersion: 1, actionId: AID, tradeId: TID, sessionId: SID, sequence: 1,
      kind: 'entry', side: 'short', quantity: 7, initialStopPrice: 101.25,
      fill: {
        decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0,
        price: 100.25, basis: 'revealed_1m_close',
      },
      clientCreatedAt: '2026-08-14T11:59:59.123Z',
    });
    expect(projectBacktestSession(reloaded).openPosition).toEqual(persistedEntry);
    expect(reloaded).toMatchObject({ status: 'active', revision: 2 });
    expect(await h.repository.completeSession(SID, 2, progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_session' });
    const afterRejectedCompletion = await h.repository.listSessions();
    expect(afterRejectedCompletion.ok).toBe(true);
    if (!afterRejectedCompletion.ok) return;
    expect(afterRejectedCompletion.value[0].actions).toEqual([persistedEntry]);
  });

  it('completes a flat session once and makes it terminal', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    const completed = await h.repository.completeSession(SID, 1, progress(), '2026-08-14T12:00:01.000Z');
    expect(completed.ok && completed.value).toMatchObject({ status: 'completed', revision: 2 });
    const bytes = h.storage.values.get(h.key);
    const reloaded = await h.repository.listSessions();
    expect(reloaded.ok).toBe(true);
    if (!reloaded.ok) return;
    expect(reloaded.value[0]).toEqual(completed.ok ? completed.value : undefined);
    expect(projectBacktestSession(reloaded.value[0]).openPosition).toBeNull();
    expect(await h.repository.saveProgress(SID, 2, progress(T0 + 1), ISO)).toMatchObject({ ok: false, code: 'invalid_session' });
    expect((await h.repository.appendAction(SID, 2, action(), progress(), ISO)).ok).toBe(false);
    expect(await h.repository.completeSession(SID, 2, progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_session' });
    expect(h.storage.values.get(h.key)).toBe(bytes);
    const terminal = await h.repository.listSessions();
    expect(terminal).toEqual(reloaded);
    expect(terminal.ok && terminal.value[0]).toMatchObject({
      status: 'completed', revision: 2, updatedAt: '2026-08-14T12:00:01.000Z', actions: [],
    });
  });

  it('validates the whole envelope, including open-position transition history', async () => {
    const h = setup();
    const invalid = appendBacktestAction(makeSession(), action(), progress(), ISO);
    invalid.actions[0] = { ...invalid.actions[0], sequence: 2 } as BacktestEntryAction;
    h.storage.values.set(h.key, JSON.stringify({ schemaVersion: 1, ownerUserId: OWNER, sessions: { [SID]: invalid } }));
    expect(await h.repository.listSessions()).toMatchObject({ ok: false, code: 'corrupt' });
  });

  it('rejects an unknown envelope property as corrupt without changing raw bytes', async () => {
    const h = setup();
    const raw = JSON.stringify({ schemaVersion: 1, ownerUserId: OWNER, sessions: {}, unknown: true });
    h.storage.values.set(h.key, raw);
    expect(await h.repository.listSessions()).toMatchObject({ ok: false, code: 'corrupt' });
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('does not classify a same-ID action carrying an unknown property as idempotent', async () => {
    const h = setup(); await h.repository.createSession(makeSession()); await h.repository.appendAction(SID, 1, action(), progress(), ISO);
    const before = h.storage.values.get(h.key);
    expect(await h.repository.appendAction(SID, 1, { ...action(), unknown: true } as BacktestEntryAction, progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_action' });
    expect(h.storage.values.get(h.key)).toBe(before);
  });

  it('rejects direct repository mutation when progress is below canonical action history', async () => {
    const h = setup(); await h.repository.createSession(makeSession()); await h.repository.appendAction(SID, 1, action(), progress(), ISO);
    const exitAtHighWater = {
      actionVersion: 1 as const, actionId: '44444444-4444-4444-8444-444444444444', tradeId: TID,
      sessionId: SID, sequence: 2, kind: 'exit' as const, quantity: 1, fill: action().fill, clientCreatedAt: ISO,
    };
    const before = h.storage.values.get(h.key);
    expect(await h.repository.appendAction(SID, 2, exitAtHighWater, progress(T0 - 1), ISO))
      .toMatchObject({ ok: false, code: 'invalid_action' });
    expect(h.storage.values.get(h.key)).toBe(before);
  });
});

const V18_PRECISE_EXIT_ID = '6a000000-0000-4000-8000-000000000001';
const V18_SCALE_IN_ENTRY_ID = '7a000000-0000-4000-8000-000000000001';
const V18_PARTIAL_EXIT_ID = '7a000000-0000-4000-8000-000000000002';
const V18_NON_TICK_PRICE = 100.123456789;
const V18_FROZEN_UPDATED_AT = '2026-08-14T12:05:00.000Z';

const futureShapedEnvelope = (actions: readonly unknown[]) => JSON.stringify({
  schemaVersion: 1,
  ownerUserId: OWNER,
  sessions: {
    [SID]: {
      schemaVersion: 1, sessionId: SID,
      series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
      status: 'active', createdAt: ISO, updatedAt: V18_FROZEN_UPDATED_AT,
      startedAtReplayUtcMs: T0, cursorUtcMs: T0 + 60_000, displayTimeframe: '1m', speed: 1,
      revision: 3, actions,
    },
  },
});

describe('Released v1.8.0 repository characterization (B2c Phase 0)', () => {
  it('hydrates a persisted non-tick fill Number with exact IEEE-754 identity and no normalization', async () => {
    const h = setup();
    const preciseExit = {
      actionVersion: 1 as const, actionId: V18_PRECISE_EXIT_ID, tradeId: TID, sessionId: SID,
      sequence: 2, kind: 'exit' as const, quantity: 1,
      fill: {
        decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000,
        price: V18_NON_TICK_PRICE, basis: 'revealed_1m_close' as const,
      },
      clientCreatedAt: '2026-08-14T12:01:00.000Z',
    };
    expect(Number.isSafeInteger(V18_NON_TICK_PRICE / 0.25)).toBe(false);

    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    expect((await h.repository.appendAction(SID, 1, action(), progress(), ISO)).ok).toBe(true);
    const appended = await h.repository.appendAction(
      SID, 2, preciseExit, progress(T0 + 60_000), '2026-08-14T12:01:00.000Z',
    );
    expect(appended.ok).toBe(true);
    if (!appended.ok) return;

    const raw = h.storage.values.get(h.key);
    expect(raw).toContain('"price":100.123456789');
    expect(JSON.parse(raw!).sessions[SID].actions[1].fill.price).toBe(V18_NON_TICK_PRICE);

    const writesAfterAppend = h.storage.writes;
    const listed = await h.repository.listSessions();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const reloaded = listed.value[0];

    expect(h.storage.writes).toBe(writesAfterAppend);
    expect(h.storage.values.get(h.key)).toBe(raw);
    expect(reloaded).toEqual(appended.value);
    expect(reloaded.actions[1].fill.price).toBe(V18_NON_TICK_PRICE);
    expect(Object.is(reloaded.actions[1].fill.price, V18_NON_TICK_PRICE)).toBe(true);
    expect(reloaded.actions[1].fill.price).not.toBe(100.12345679);

    const [trade] = projectBacktestSession(reloaded).closedTrades;
    expect(Object.is(trade.points, 0.12345678900000223)).toBe(true);
    expect(Object.is(trade.entry.fill.price, 100)).toBe(true);
    expect(Object.is(trade.exit.fill.price, V18_NON_TICK_PRICE)).toBe(true);
  });

  /**
   * FROZEN HISTORICAL FIXTURE — TEST ONLY.
   *
   * This is a verbatim copy of the RELEASED v1.8.0 transition predicate (the
   * entry/exit arm of `validateBacktestSession` at tag v1.8.0). It characterizes
   * what an OLD v1.8.0 client does when handed schema-v1 bytes written by a B2c
   * client: it fails closed. It is deliberately NOT the current B2c validator,
   * is never exported from production, and must not be used as one.
   */
  const releasedV18TransitionSemanticsAccept = (actions: readonly BacktestAction[]): boolean => {
    let open: { tradeId: string; quantity: number } | null = null;
    const tradeIds = new Set<string>();
    for (const candidate of actions) {
      if (candidate.kind === 'entry') {
        if (open !== null || tradeIds.has(candidate.tradeId)) return false;
        tradeIds.add(candidate.tradeId);
        open = { tradeId: candidate.tradeId, quantity: candidate.quantity };
      } else {
        if (open === null || open.tradeId !== candidate.tradeId || open.quantity !== candidate.quantity) return false;
        open = null;
      }
    }
    return true;
  };

  it('characterizes released v1.8.0 semantics failing closed on B2c-shaped schema-v1 bytes', async () => {
    const scaleInEntryA = action();
    const scaleInEntryB = action({
      actionId: V18_SCALE_IN_ENTRY_ID, sequence: 2, quantity: 2,
      fill: {
        decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000,
        price: 101, basis: 'revealed_1m_close',
      },
      clientCreatedAt: V18_FROZEN_UPDATED_AT,
    });
    const partialEntry = action({ quantity: 2 });
    const partialExit = {
      actionVersion: 1 as const, actionId: V18_PARTIAL_EXIT_ID, tradeId: TID, sessionId: SID,
      sequence: 2, kind: 'exit' as const, quantity: 1,
      fill: {
        decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000,
        price: 101.5, basis: 'revealed_1m_close' as const,
      },
      clientCreatedAt: V18_FROZEN_UPDATED_AT,
    };

    for (const history of [[scaleInEntryA, scaleInEntryB], [partialEntry, partialExit]] as const) {
      // Each action is individually well formed, so the released rejection is
      // purely a transition-language decision.
      for (const candidate of history) expect(validateBacktestAction(candidate, 'NQ')).toBe(true);
      const raw = futureShapedEnvelope(history);
      const persistedSession = JSON.parse(raw).sessions[SID];

      const h = setup();
      h.storage.values.set(h.key, raw);
      expect(h.storage.writes).toBe(0);

      // Released v1.8.0 fails closed on these bytes and never rewrites them.
      expect(releasedV18TransitionSemanticsAccept(persistedSession.actions)).toBe(false);
      expect(h.storage.writes).toBe(0);
      expect(h.storage.values.size).toBe(1);
      expect(h.storage.values.get(h.key)).toBe(raw);
      const stillPersisted = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
      expect(stillPersisted.revision).toBe(3);
      expect(stillPersisted.updatedAt).toBe(V18_FROZEN_UPDATED_AT);
      expect(stillPersisted.actions).toEqual(JSON.parse(JSON.stringify(history)));

      // The current B2c validator intentionally diverges and accepts them, under
      // the frozen v1 byte language these bytes were written in.
      expect(validateLegacyBacktestSessionV1(persistedSession)).toBe(true);
    }
  });

  it('accepts the same B2c-shaped schema-v1 bytes through the current repository read path', async () => {
    const scaleIn = [
      action(),
      action({
        actionId: V18_SCALE_IN_ENTRY_ID, sequence: 2, quantity: 2,
        fill: {
          decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000,
          price: 101, basis: 'revealed_1m_close',
        },
        clientCreatedAt: V18_FROZEN_UPDATED_AT,
      }),
    ] as const;
    const raw = futureShapedEnvelope(scaleIn);
    const h = setup();
    h.storage.values.set(h.key, raw);
    const writesBefore = h.storage.writes;

    const listed = await h.repository.listSessions();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const reloaded = listed.value[0];
    expect(reloaded.schemaVersion).toBe(5);
    expect(reloaded.orderEvents).toEqual([]);
    expect(reloaded.actions.map((entry) => entry.actionVersion)).toEqual([1, 1]);
    expect(reloaded.actions).toEqual(JSON.parse(JSON.stringify(scaleIn)));
    expect(projectBacktestSession(reloaded, Number.MAX_SAFE_INTEGER).openAggregate).toMatchObject({
      tradeId: TID, side: 'long', totalEntryQuantity: 3, totalExitedQuantity: 0,
      remainingQuantity: 3, weightedAverageEntryPrice: 302 / 3,
    });
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });
});

const P2_EXIT_A = '5b000000-0000-4000-8000-000000000001';
const P2_EXIT_B = '5b000000-0000-4000-8000-000000000002';
const P2_SCALE_A = '5b000000-0000-4000-8000-000000000003';
const P2_OTHER_TRADE = '5b000000-0000-4000-8000-00000000000b';

const scaleEntry = (actionId: string, sequence: number, quantity: number, price: number, decisionUtcMs: number,
  overrides: Partial<BacktestEntryAction> = {}): BacktestEntryAction => ({
  actionVersion: 1, actionId, tradeId: TID, sessionId: SID, sequence, kind: 'entry', side: 'long',
  quantity, initialStopPrice: 99,
  fill: {
    decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000, sourceBarCloseUtcMs: decisionUtcMs,
    price, basis: 'revealed_1m_close',
  },
  clientCreatedAt: ISO, ...overrides,
});
const scaleExit = (actionId: string, sequence: number, quantity: number, price: number, decisionUtcMs: number,
  tradeId = TID) => ({
  actionVersion: 1 as const, actionId, tradeId, sessionId: SID, sequence, kind: 'exit' as const, quantity,
  fill: {
    decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000, sourceBarCloseUtcMs: decisionUtcMs,
    price, basis: 'revealed_1m_close' as const,
  },
  clientCreatedAt: ISO,
});

describe('B2c Phase 2 — repository accepts legal scaled histories unchanged', () => {
  it('persists Entry 2 → Scale In 1 → partial Exit 1 → final Exit 2 exactly once each', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    expect((await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO)).ok).toBe(true);
    expect((await h.repository.appendAction(SID, 2, scaleEntry(P2_SCALE_A, 2, 1, 101, T0 + 60_000),
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z')).ok).toBe(true);
    expect((await h.repository.appendAction(SID, 3, scaleExit(P2_EXIT_A, 3, 1, 102, T0 + 120_000),
      progress(T0 + 120_000), '2026-08-14T12:02:00.000Z')).ok).toBe(true);
    const final = await h.repository.appendAction(SID, 4, scaleExit(P2_EXIT_B, 4, 2, 103, T0 + 180_000),
      progress(T0 + 180_000), '2026-08-14T12:03:00.000Z');
    expect(final.ok).toBe(true);
    if (!final.ok) return;

    expect(final.value.revision).toBe(5);
    expect(final.value.actions).toHaveLength(4);
    expect(final.value.actions.map((entry) => entry.sequence)).toEqual([1, 2, 3, 4]);
    expect(new Set(final.value.actions.map((entry) => entry.tradeId))).toEqual(new Set([TID]));
    expect(new Set(final.value.actions.map((entry) => entry.actionId)).size).toBe(4);

    const listed = await h.repository.listSessions();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value[0]).toEqual(final.value);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(envelope.schemaVersion).toBe(5);
    expect(Object.keys(envelope).sort()).toEqual(['ownerUserId', 'schemaVersion', 'sessions']);
    expect(envelope.sessions[SID].actions.map((entry: BacktestAction) => entry.actionVersion)).toEqual([1, 1, 1, 1]);

    const projection = projectBacktestSession(listed.value[0], Number.MAX_SAFE_INTEGER);
    expect(projection.openAggregate).toBeNull();
    expect(projection.closedTrades).toHaveLength(1);
    expect(projection.closedTrades[0]).toMatchObject({
      tradeId: TID, side: 'long', quantity: 3,
      weightedEntryPrice: 301 / 3, weightedExitPrice: 308 / 3,
    });
    expect((await h.repository.completeSession(SID, 5, progress(T0 + 180_000), '2026-08-14T12:04:00.000Z')).ok).toBe(true);
  });

  it('reloads a partially exited session as still active with the remaining quantity', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO);
    expect((await h.repository.appendAction(SID, 2, scaleExit(P2_EXIT_A, 2, 1, 102, T0 + 60_000),
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z')).ok).toBe(true);

    const listed = await h.repository.listSessions();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value[0].status).toBe('active');
    expect(listed.value[0].revision).toBe(3);
    expect(projectBacktestSession(listed.value[0], Number.MAX_SAFE_INTEGER).openAggregate).toMatchObject({
      tradeId: TID, totalEntryQuantity: 2, totalExitedQuantity: 1, remainingQuantity: 1,
      weightedAverageEntryPrice: 100, realizedGrossPL: 40,
    });
    expect(await h.repository.completeSession(SID, 3, progress(T0 + 60_000), '2026-08-14T12:02:00.000Z'))
      .toMatchObject({ ok: false, code: 'invalid_session' });
  });

  it('leaves raw bytes untouched for every rejected scaled transition category', async () => {
    const rejected: readonly [string, BacktestAction][] = [
      // Setup below leaves remaining quantity 3, so 4 is an over-Exit by one.
      ['over-exit by one', scaleExit(P2_EXIT_A, 3, 4, 102, T0 + 120_000)],
      ['different tradeId exit', scaleExit(P2_EXIT_A, 3, 1, 102, T0 + 120_000, P2_OTHER_TRADE)],
      ['opposite-side scale in', scaleEntry(P2_SCALE_A, 3, 1, 102, T0 + 120_000, { side: 'short', initialStopPrice: 103 })],
      ['different tradeId entry', scaleEntry(P2_SCALE_A, 3, 1, 102, T0 + 120_000, { tradeId: P2_OTHER_TRADE })],
      ['changed common stop', scaleEntry(P2_SCALE_A, 3, 1, 102, T0 + 120_000, { initialStopPrice: 98 })],
      ['removed common stop', scaleEntry(P2_SCALE_A, 3, 1, 102, T0 + 120_000, { initialStopPrice: null })],
      ['entry through the stop', scaleEntry(P2_SCALE_A, 3, 1, 98.5, T0 + 120_000)],
      ['zero quantity', scaleEntry(P2_SCALE_A, 3, 0, 102, T0 + 120_000)],
      ['fractional quantity', scaleExit(P2_EXIT_A, 3, 1.5, 102, T0 + 120_000)],
    ];

    for (const [label, candidate] of rejected) {
      const h = setup();
      await h.repository.createSession(makeSession());
      await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO);
      await h.repository.appendAction(SID, 2, scaleEntry(P2_SCALE_A, 2, 1, 101, T0 + 60_000),
        progress(T0 + 60_000), '2026-08-14T12:01:00.000Z');
      const rawBefore = h.storage.values.get(h.key);
      const writesBefore = h.storage.writes;
      const before = JSON.parse(rawBefore!).sessions[SID];

      const result = await h.repository.appendAction(SID, 3, candidate,
        progress(T0 + 120_000), '2026-08-14T12:02:00.000Z');
      expect(result.ok, label).toBe(false);

      expect(h.storage.writes, label).toBe(writesBefore);
      expect(h.storage.values.get(h.key), label).toBe(rawBefore);
      const after = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
      expect(after.revision, label).toBe(before.revision);
      expect(after.updatedAt, label).toBe(before.updatedAt);
      expect(after.actions, label).toEqual(before.actions);
      expect(after.actions, label).toHaveLength(2);
    }
  });

  it('rejects an over-Exit measured against the quantity remaining after a prior partial Exit', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO);
    await h.repository.appendAction(SID, 2, scaleEntry(P2_SCALE_A, 2, 1, 101, T0 + 60_000),
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z');
    await h.repository.appendAction(SID, 3, scaleExit(P2_EXIT_A, 3, 1, 102, T0 + 120_000),
      progress(T0 + 120_000), '2026-08-14T12:02:00.000Z');
    const listed = await h.repository.listSessions();
    expect(listed.ok && projectBacktestSession(listed.value[0], Number.MAX_SAFE_INTEGER)
      .openAggregate?.remainingQuantity).toBe(2);

    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;
    expect((await h.repository.appendAction(SID, 4, scaleExit(P2_EXIT_B, 4, 3, 103, T0 + 180_000),
      progress(T0 + 180_000), '2026-08-14T12:03:00.000Z')).ok).toBe(false);
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);

    // The exact remaining quantity is still accepted afterwards.
    expect((await h.repository.appendAction(SID, 4, scaleExit(P2_EXIT_B, 4, 2, 103, T0 + 180_000),
      progress(T0 + 180_000), '2026-08-14T12:03:00.000Z')).ok).toBe(true);
  });

  it('rejects reuse of a permanently closed tradeId without touching stored bytes', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO);
    await h.repository.appendAction(SID, 2, scaleExit(P2_EXIT_A, 2, 2, 102, T0 + 60_000),
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z');
    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;

    expect((await h.repository.appendAction(SID, 3, scaleEntry(P2_SCALE_A, 3, 1, 103, T0 + 120_000),
      progress(T0 + 120_000), '2026-08-14T12:02:00.000Z')).ok).toBe(false);
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);

    const reopened = await h.repository.appendAction(SID, 3,
      scaleEntry(P2_SCALE_A, 3, 1, 103, T0 + 120_000, { tradeId: P2_OTHER_TRADE }),
      progress(T0 + 120_000), '2026-08-14T12:02:00.000Z');
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(projectBacktestSession(reopened.value, Number.MAX_SAFE_INTEGER).openAggregate?.tradeId).toBe(P2_OTHER_TRADE);
  });
});

const P5_SCALE = '9d000000-0000-4000-8000-000000000001';
const P5_EXIT = '9d000000-0000-4000-8000-000000000002';
const P5_OTHER_TRADE = '9d000000-0000-4000-8000-00000000000b';

/** Create → Entry 2 @100 → Scale In 1 @101 → Partial Exit 1 @102. Revision 4. */
async function p5OpenScaled(h: ReturnType<typeof setup>) {
  await h.repository.createSession(makeSession());
  await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO);
  await h.repository.appendAction(SID, 2, scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000),
    progress(T0 + 60_000), '2026-08-14T12:01:00.000Z');
  await h.repository.appendAction(SID, 3, scaleExit(P5_EXIT, 3, 1, 102, T0 + 120_000),
    progress(T0 + 120_000), '2026-08-14T12:02:00.000Z');
}

describe('B2c Phase 5 — idempotency and collision for scaled actions', () => {
  it('resolves an identical Scale-In retry idempotently even at a stale revision', async () => {
    const h = setup();
    await p5OpenScaled(h);
    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;

    const retry = await h.repository.appendAction(SID, 1,
      scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000), progress(T0 + 999), '2026-08-14T12:09:00.000Z');
    expect(retry).toMatchObject({ ok: true, idempotent: true });
    if (!retry.ok) return;
    expect(retry.value.revision).toBe(4);
    expect(retry.value.actions).toHaveLength(3);
    expect(retry.value.actions.filter((item) => item.actionId === P5_SCALE)).toHaveLength(1);
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);
  });

  it('resolves an identical Partial-Exit retry idempotently even at a stale revision', async () => {
    const h = setup();
    await p5OpenScaled(h);
    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;

    const retry = await h.repository.appendAction(SID, 1,
      scaleExit(P5_EXIT, 3, 1, 102, T0 + 120_000), progress(T0 + 999), '2026-08-14T12:09:00.000Z');
    expect(retry).toMatchObject({ ok: true, idempotent: true });
    if (!retry.ok) return;
    expect(retry.value.revision).toBe(4);
    expect(retry.value.actions.filter((item) => item.actionId === P5_EXIT)).toHaveLength(1);
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);
  });

  it('classifies a same-id Scale In with different canonical content as a collision', async () => {
    const variants: ReadonlyArray<readonly [string, BacktestAction]> = [
      ['quantity', scaleEntry(P5_SCALE, 2, 2, 101, T0 + 60_000)],
      ['fill price', scaleEntry(P5_SCALE, 2, 1, 101.5, T0 + 60_000)],
      ['tradeId', scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000, { tradeId: P5_OTHER_TRADE })],
      ['stop', scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000, { initialStopPrice: 98 })],
    ];
    for (const [label, candidate] of variants) {
      const h = setup();
      await p5OpenScaled(h);
      const rawBefore = h.storage.values.get(h.key);
      const writesBefore = h.storage.writes;

      expect(await h.repository.appendAction(SID, 4, candidate, progress(T0 + 120_000), ISO), label)
        .toMatchObject({ ok: false, code: 'id_collision' });
      expect(h.storage.writes, label).toBe(writesBefore);
      expect(h.storage.values.get(h.key), label).toBe(rawBefore);
    }
  });

  it('classifies a same-id Exit with different canonical content as a collision', async () => {
    const variants: ReadonlyArray<readonly [string, BacktestAction]> = [
      ['quantity', scaleExit(P5_EXIT, 3, 2, 102, T0 + 120_000)],
      ['fill price', scaleExit(P5_EXIT, 3, 1, 102.5, T0 + 120_000)],
      ['tradeId', scaleExit(P5_EXIT, 3, 1, 102, T0 + 120_000, P5_OTHER_TRADE)],
    ];
    for (const [label, candidate] of variants) {
      const h = setup();
      await p5OpenScaled(h);
      const rawBefore = h.storage.values.get(h.key);
      const writesBefore = h.storage.writes;

      expect(await h.repository.appendAction(SID, 4, candidate, progress(T0 + 120_000), ISO), label)
        .toMatchObject({ ok: false, code: 'id_collision' });
      expect(h.storage.writes, label).toBe(writesBefore);
      expect(h.storage.values.get(h.key), label).toBe(rawBefore);
    }
  });

  it('resolves an identical duplicate before evaluating stale revision, and collision regardless of revision', async () => {
    const h = setup();
    await p5OpenScaled(h);
    // Identical content + stale revision → idempotent success (duplicate wins).
    expect(await h.repository.appendAction(SID, 1, scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000),
      progress(T0 + 60_000), ISO)).toMatchObject({ ok: true, idempotent: true });
    // Different content + correct revision → still a collision, never an append.
    expect(await h.repository.appendAction(SID, 4, scaleEntry(P5_SCALE, 2, 9, 101, T0 + 60_000),
      progress(T0 + 120_000), ISO)).toMatchObject({ ok: false, code: 'id_collision' });
    const listed = await h.repository.listSessions();
    expect(listed.ok && listed.value[0].actions).toHaveLength(3);
  });
});

describe('B2c Phase 5 — repository rejects invalid B2c operations without touching bytes', () => {
  it('refuses Complete while remaining quantity is above zero', async () => {
    const h = setup();
    await p5OpenScaled(h);
    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;
    const before = JSON.parse(rawBefore!).sessions[SID];
    expect(projectBacktestSession(before, Number.MAX_SAFE_INTEGER).openAggregate?.remainingQuantity).toBe(2);

    expect(await h.repository.completeSession(SID, 4, progress(T0 + 120_000), '2026-08-14T12:05:00.000Z'))
      .toMatchObject({ ok: false, code: 'invalid_session' });

    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);
    const after = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
    expect(after.revision).toBe(before.revision);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.status).toBe('active');
  });

  it('rejects every invalid scaled candidate category with byte and revision invariance', async () => {
    const candidates: ReadonlyArray<readonly [string, BacktestAction]> = [
      ['over-exit', scaleExit('9d000000-0000-4000-8000-000000000101', 4, 3, 103, T0 + 180_000)],
      ['wrong-side scale in', scaleEntry('9d000000-0000-4000-8000-000000000102', 4, 1, 103, T0 + 180_000,
        { side: 'short', initialStopPrice: 104 })],
      ['foreign tradeId entry', scaleEntry('9d000000-0000-4000-8000-000000000103', 4, 1, 103, T0 + 180_000,
        { tradeId: P5_OTHER_TRADE })],
      ['foreign tradeId exit', scaleExit('9d000000-0000-4000-8000-000000000104', 4, 1, 103, T0 + 180_000, P5_OTHER_TRADE)],
      ['changed stop', scaleEntry('9d000000-0000-4000-8000-000000000105', 4, 1, 103, T0 + 180_000,
        { initialStopPrice: 98 })],
      ['entry through the stop', scaleEntry('9d000000-0000-4000-8000-000000000106', 4, 1, 98.5, T0 + 180_000)],
    ];
    for (const [label, candidate] of candidates) {
      const h = setup();
      await p5OpenScaled(h);
      const rawBefore = h.storage.values.get(h.key);
      const writesBefore = h.storage.writes;
      const before = JSON.parse(rawBefore!).sessions[SID];

      const result = await h.repository.appendAction(SID, 4, candidate, progress(T0 + 180_000), '2026-08-14T12:03:00.000Z');
      expect(result.ok, label).toBe(false);
      expect(h.storage.writes, label).toBe(writesBefore);
      expect(h.storage.values.get(h.key), label).toBe(rawBefore);
      const after = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
      expect(after.revision, label).toBe(before.revision);
      expect(after.updatedAt, label).toBe(before.updatedAt);
      expect(after.actions, label).toHaveLength(3);
    }
  });

  it('rejects a no-stop episode having a stop introduced by a later Scale In', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0, { initialStopPrice: null }), progress(T0), ISO);
    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;

    expect((await h.repository.appendAction(SID, 2,
      scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000, { initialStopPrice: 99 }),
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z')).ok).toBe(false);
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);
  });

  it('rejects reuse of a closed tradeId after a scaled episode returns flat', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    await h.repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO);
    await h.repository.appendAction(SID, 2, scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000),
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z');
    await h.repository.appendAction(SID, 3, scaleExit(P5_EXIT, 3, 3, 102, T0 + 120_000),
      progress(T0 + 120_000), '2026-08-14T12:02:00.000Z');
    const rawBefore = h.storage.values.get(h.key);
    const writesBefore = h.storage.writes;

    expect((await h.repository.appendAction(SID, 4,
      scaleEntry('9d000000-0000-4000-8000-000000000201', 4, 1, 103, T0 + 180_000),
      progress(T0 + 180_000), '2026-08-14T12:03:00.000Z')).ok).toBe(false);
    expect(h.storage.writes).toBe(writesBefore);
    expect(h.storage.values.get(h.key)).toBe(rawBefore);
  });
});

describe('B2c Phase 5 — corrupt scaled envelopes stay fail-closed', () => {
  it('never normalizes or rewrites structurally invalid stored scaled histories', async () => {
    const validEntry = action({ quantity: 2 });
    const cases: ReadonlyArray<readonly [string, readonly unknown[]]> = [
      ['over-exit', [validEntry, {
        actionVersion: 1, actionId: P5_EXIT, tradeId: TID, sessionId: SID, sequence: 2, kind: 'exit', quantity: 3,
        fill: {
          decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000,
          price: 101, basis: 'revealed_1m_close',
        },
        clientCreatedAt: ISO,
      }]],
      ['duplicate action identity', [validEntry, { ...validEntry, sequence: 2 }]],
      ['invalid sequence', [validEntry, {
        ...scaleEntry(P5_SCALE, 3, 1, 101, T0 + 60_000), sequence: 3,
      }]],
    ];
    for (const [label, actions] of cases) {
      const raw = futureShapedEnvelope(actions);
      expect(validateBacktestSession(JSON.parse(raw).sessions[SID]), label).toBe(false);

      const h = setup();
      h.storage.values.set(h.key, raw);
      expect(await h.repository.listSessions(), label).toMatchObject({ ok: false, code: 'corrupt' });
      expect(await h.repository.saveProgress(SID, 3, progress(T0 + 60_000), ISO), label)
        .toMatchObject({ ok: false, code: 'corrupt' });
      expect(await h.repository.appendAction(SID, 3, scaleExit(P5_EXIT, 3, 1, 102, T0 + 120_000),
        progress(T0 + 120_000), ISO), label).toMatchObject({ ok: false, code: 'corrupt' });
      expect(await h.repository.completeSession(SID, 3, progress(T0 + 60_000), ISO), label)
        .toMatchObject({ ok: false, code: 'corrupt' });

      expect(h.storage.writes, label).toBe(0);
      expect(h.storage.values.get(h.key), label).toBe(raw);
      expect(h.storage.values.size, label).toBe(1);
    }
  });
});

describe('B2c Phase 5 — scaled workflows touch only B2b-owned bytes', () => {
  it('leaves Journal and historical-market-data keys byte-identical across a scaled episode', async () => {
    const storage = new MemoryStorage();
    const scope = createUserStorageScope(OWNER, storage);
    for (const key of USER_STORAGE_LOGICAL_KEYS.filter((item) => item !== BACKTEST_SESSIONS_STORAGE_KEY)) {
      storage.values.set(scope.physicalKey(key), `scoped:${key}:\u0000preserved`);
      storage.values.set(key, `legacy:${key}:\r\npreserved`);
    }
    const protectedBefore = new Map(storage.values);
    const repository = createBacktestSessionRepository(scope, { runExclusive: immediate });
    const b2bKey = scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);

    expect((await repository.createSession(makeSession())).ok).toBe(true);
    expect((await repository.appendAction(SID, 1, scaleEntry(AID, 1, 2, 100, T0), progress(T0), ISO)).ok).toBe(true);
    expect((await repository.appendAction(SID, 2, scaleEntry(P5_SCALE, 2, 1, 101, T0 + 60_000),
      progress(T0 + 60_000), '2026-08-14T12:01:00.000Z')).ok).toBe(true);
    expect((await repository.appendAction(SID, 3, scaleExit(P5_EXIT, 3, 1, 102, T0 + 120_000),
      progress(T0 + 120_000), '2026-08-14T12:02:00.000Z')).ok).toBe(true);
    expect((await repository.appendAction(SID, 4,
      scaleExit('9d000000-0000-4000-8000-000000000301', 4, 2, 103, T0 + 180_000),
      progress(T0 + 180_000), '2026-08-14T12:03:00.000Z')).ok).toBe(true);
    expect((await repository.completeSession(SID, 5, progress(T0 + 180_000), '2026-08-14T12:04:00.000Z')).ok).toBe(true);

    for (const [key, raw] of protectedBefore) expect(storage.values.get(key), key).toBe(raw);
    expect([...storage.values.keys()].filter((key) => !protectedBefore.has(key))).toEqual([b2bKey]);
    expect([...storage.values.keys()].sort()).toEqual([...protectedBefore.keys(), b2bKey].sort());
  });
});

// ─── B2e-b1 — versioned persistence reader ────────────────────

const OTHER_SID = '1a111111-1111-4111-8111-111111111111';
const V1_UPDATED_AT = '2026-08-14T12:09:00.000Z';
const B1_ORDER_A = '9c000000-0000-4000-8000-0000000000a1';

/** Raw released v1 envelope bytes, exactly as a pre-B2e-b1 bundle wrote them. */
const legacyV1Envelope = (
  sessions: Readonly<Record<string, unknown>>, schemaVersion: unknown = 1,
) => JSON.stringify({ schemaVersion, ownerUserId: OWNER, sessions });

const legacyV1Session = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1, sessionId: SID,
  series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  status: 'active', createdAt: ISO, updatedAt: V1_UPDATED_AT,
  startedAtReplayUtcMs: T0, cursorUtcMs: T0, displayTimeframe: '1m', speed: 1,
  revision: 2, actions: [action()], ...overrides,
});

describe('B2e-b1 — versioned reader', () => {
  it('upgrades a valid v1 envelope in memory without writing a single byte', async () => {
    const h = setup();
    const raw = legacyV1Envelope({ [SID]: legacyV1Session() });
    h.storage.values.set(h.key, raw);

    const listed = await h.repository.listSessions();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value[0].schemaVersion).toBe(5);
    expect(listed.value[0].orderEvents).toEqual([]);
    // Representation only: every released trading fact survives untouched.
    expect(listed.value[0].revision).toBe(2);
    expect(listed.value[0].updatedAt).toBe(V1_UPDATED_AT);
    expect(listed.value[0].actions).toEqual(JSON.parse(JSON.stringify([action()])));
    // The stored bytes are still v1: reading never rewrites.
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('reports a malformed v1 session as corrupt rather than upgrading it into validity', async () => {
    for (const broken of [
      { revision: 0 }, { sessionId: 'not-a-uuid' }, { status: 'archived' },
      { actions: [{ ...action(), sequence: 2 }] },
      // orderEvents does not exist in the frozen v1 language.
      { orderEvents: [] },
    ]) {
      const h = setup();
      const raw = legacyV1Envelope({ [SID]: legacyV1Session(broken) });
      h.storage.values.set(h.key, raw);
      expect(await h.repository.listSessions(), JSON.stringify(broken)).toMatchObject({ ok: false, code: 'corrupt' });
      expect(h.storage.values.get(h.key)).toBe(raw);
      expect(h.storage.writes).toBe(0);
    }
  });

  it('rejects a v1 session carrying a pending fill, which that language cannot express', async () => {
    const h = setup();
    const pendingEntry = {
      ...action(),
      initialStopPrice: null,
      fill: {
        decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0,
        price: 100, basis: 'pending_order_trigger', orderId: B1_ORDER_A,
      },
    };
    const raw = legacyV1Envelope({ [SID]: legacyV1Session({ actions: [pendingEntry] }) });
    h.storage.values.set(h.key, raw);
    expect(await h.repository.listSessions()).toMatchObject({ ok: false, code: 'corrupt' });
    expect(h.storage.writes).toBe(0);
  });

  it('treats a null session value as corrupt instead of throwing', async () => {
    const h = setup();
    const raw = legacyV1Envelope({ [SID]: null });
    h.storage.values.set(h.key, raw);
    await expect(h.repository.listSessions()).resolves.toMatchObject({ ok: false, code: 'corrupt' });
    expect(await h.repository.saveProgress(SID, 2, progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'corrupt' });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('classifies an unknown version as unsupported and a versionless root as corrupt', async () => {
    for (const [schemaVersion, code] of [[6, 'unsupported_schema'], [0, 'unsupported_schema'],
      ['2', 'corrupt'], [undefined, 'corrupt']] as const) {
      const h = setup();
      // An unknown version is reported before its key set is judged, so a future
      // schema is never mistaken for corruption.
      const raw = JSON.stringify({ schemaVersion, ownerUserId: OWNER, sessions: {}, future: true });
      h.storage.values.set(h.key, raw);
      expect(await h.repository.listSessions(), String(schemaVersion)).toMatchObject({ ok: false, code });
      expect(h.storage.values.get(h.key)).toBe(raw);
      expect(h.storage.writes).toBe(0);
    }
  });

  it('rejects a v2 envelope holding a v1-shaped session, and the reverse', async () => {
    const v2WithV1Session = setup();
    v2WithV1Session.storage.values.set(v2WithV1Session.key,
      JSON.stringify({ schemaVersion: 2, ownerUserId: OWNER, sessions: { [SID]: legacyV1Session() } }));
    expect(await v2WithV1Session.repository.listSessions()).toMatchObject({ ok: false, code: 'corrupt' });

    const v1WithV2Session = setup();
    v1WithV2Session.storage.values.set(v1WithV2Session.key,
      legacyV1Envelope({ [SID]: { ...legacyV1Session(), schemaVersion: 2, orderEvents: [] } }));
    expect(await v1WithV2Session.repository.listSessions()).toMatchObject({ ok: false, code: 'corrupt' });
  });
});

describe('B2e-b1 — first mutation upgrades the whole envelope', () => {
  it('rewrites every stored session as v2 on an ordinary progress checkpoint', async () => {
    const h = setup();
    const raw = legacyV1Envelope({
      [SID]: legacyV1Session(),
      [OTHER_SID]: legacyV1Session({ sessionId: OTHER_SID, revision: 7, actions: [] }),
    });
    h.storage.values.set(h.key, raw);
    expect(h.storage.writes).toBe(0);

    // The user never placed an order; a normal checkpoint is the first mutation.
    const saved = await h.repository.saveProgress(SID, 2, progress(T0 + 60_000), '2026-08-14T12:10:00.000Z');
    expect(saved.ok).toBe(true);

    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(envelope.schemaVersion).toBe(5);
    expect(Object.keys(envelope).sort()).toEqual(['ownerUserId', 'schemaVersion', 'sessions']);
    for (const stored of Object.values<Record<string, unknown>>(envelope.sessions)) {
      expect(stored.schemaVersion).toBe(5);
      expect(stored.orderEvents).toEqual([]);
      expect(stored.protectionEvents).toEqual([]);
    }
    // Only the mutated session advances; representation upgrade is not a change.
    expect(envelope.sessions[SID].revision).toBe(3);
    expect(envelope.sessions[OTHER_SID].revision).toBe(7);
    expect(envelope.sessions[OTHER_SID].updatedAt).toBe(V1_UPDATED_AT);
  });

  it('writes a v2 envelope when creating the very first session', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(envelope.schemaVersion).toBe(5);
    expect(envelope.sessions[SID].orderEvents).toEqual([]);
  });

  it('merges a new session into legacy storage as one all-v2 envelope', async () => {
    const h = setup();
    h.storage.values.set(h.key, legacyV1Envelope({ [OTHER_SID]: legacyV1Session({ sessionId: OTHER_SID, actions: [] }) }));
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(envelope.schemaVersion).toBe(5);
    expect(Object.keys(envelope.sessions).sort()).toEqual([SID, OTHER_SID].sort());
    for (const stored of Object.values<Record<string, unknown>>(envelope.sessions)) expect(stored.schemaVersion).toBe(5);
  });
});

describe('B2e-b1 — strict v2 write verification', () => {
  it('refuses to accept a v1 readback as proof that the intended v2 was stored', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    // The general reader would happily upgrade these bytes into a valid-looking
    // envelope. This asserts the contract; in practice the byte comparison in
    // verifiedWrite rejects them first, and the strict-v2 parse stands behind it.
    const substituted = legacyV1Envelope({ [SID]: legacyV1Session() });
    h.storage.substituteWrite = substituted;
    expect(await h.repository.saveProgress(SID, 1, progress(T0 + 60_000), '2026-08-14T12:11:00.000Z'))
      .toMatchObject({ ok: false, code: 'verification_failed' });
  });

  it('preserves the original v1 bytes when the upgrading write hits quota', async () => {
    const h = setup();
    const raw = legacyV1Envelope({ [SID]: legacyV1Session() });
    h.storage.values.set(h.key, raw);
    h.storage.failWrite = new DOMException('full', 'QuotaExceededError');
    expect(await h.repository.saveProgress(SID, 2, progress(T0 + 60_000), '2026-08-14T12:12:00.000Z'))
      .toMatchObject({ ok: false, code: 'quota_exceeded' });
    expect(h.storage.values.get(h.key)).toBe(raw);
  });
});

describe('B2e-b1 — cross-bundle storage contract', () => {
  it('keeps the shared lock name byte-identical across the schema change', () => {
    expect(BACKTEST_SESSIONS_LOCK_NAME).toBe('trading-journal-ai-backtest-sessions:mutation:v1');
  });

  it('stamps the current envelope version so a v1/v2/v3-only bundle fails closed on it', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    const stored = JSON.parse(h.storage.values.get(h.key)!);
    // A released v1 bundle rejects any envelope whose version is not 1, before
    // it inspects a session and before it can write.
    expect(stored.schemaVersion).not.toBe(1);
    expect(stored.schemaVersion).toBe(5);
  });
});

// ─── B2e-b2 — pending order commands ──────────────────────────

const OID = '5e000000-0000-4000-8000-0000000000e5';
const OID_2 = '5e000000-0000-4000-8000-0000000000f6';
const order = (overrides: Partial<PendingOrderPlacement> = {}): PendingOrderPlacement => {
  const terms = { orderId: OID, type: 'buy_stop' as PendingOrderPlacement['type'], price: 100.25, quantity: 2, ...overrides };
  return {
    ...terms,
    capturedReferencePrice: overrides.capturedReferencePrice
      ?? (terms.type === 'buy_limit' || terms.type === 'sell_stop' ? terms.price + 1 : terms.price - 1),
  };
};
/** A stored active session with exactly one working pending order. */
const withWorkingOrder = async (h: ReturnType<typeof setup>) => {
  expect((await h.repository.createSession(makeSession())).ok).toBe(true);
  expect((await h.repository.placePendingOrder(SID, 1, order(), progress(), ISO)).ok).toBe(true);
  return h;
};
const storedSession = (h: ReturnType<typeof setup>) =>
  JSON.parse(h.storage.values.get(h.key)!).sessions[SID] as BacktestSession;

describe('B2e-b2 — repository place command', () => {
  it('enforces the full strict-side matrix and semantic refusals write no bytes or revision', async () => {
    const matrix = [
      ['buy_limit', 99.75, 100.25],
      ['sell_limit', 100.25, 99.75],
      ['buy_stop', 100.25, 99.75],
      ['sell_stop', 99.75, 100.25],
    ] as const;
    for (const [type, validPrice, invalidPrice] of matrix) {
      const valid = setup(); await valid.repository.createSession(makeSession());
      expect((await valid.repository.placePendingOrder(SID, 1, order({
        type, price: validPrice, capturedReferencePrice: 100,
      }), progress(), ISO)).ok).toBe(true);
      for (const price of [invalidPrice, 100]) {
        const h = setup(); await h.repository.createSession(makeSession());
        const beforeBytes = h.storage.values.get(h.key);
        const beforeWrites = h.storage.writes;
        expect(await h.repository.placePendingOrder(SID, 1, order({
          type, price, capturedReferencePrice: 100,
        }), progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_order' });
        expect(h.storage.values.get(h.key), `${type} @ ${price}`).toBe(beforeBytes);
        expect(h.storage.writes).toBe(beforeWrites);
        expect(storedSession(h).revision).toBe(1);
      }
    }
  });

  it('recovers only semantically equivalent placement evidence and never persists the reference', async () => {
    const h = setup(); await h.repository.createSession(makeSession());
    const command = order({ type: 'buy_stop', price: 100.25, capturedReferencePrice: 100 });
    expect((await h.repository.placePendingOrder(SID, 1, command, progress(), ISO)).ok).toBe(true);
    const bytes = h.storage.values.get(h.key); const writes = h.storage.writes;
    expect(await h.repository.placePendingOrder(SID, 1, command, progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(await h.repository.placePendingOrder(SID, 1, {
      ...command, capturedReferencePrice: 101,
    }, progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_order' });
    expect(h.storage.values.get(h.key)).toBe(bytes);
    expect(h.storage.writes).toBe(writes);
    expect(JSON.parse(bytes!).sessions[SID].orderEvents[0]).not.toHaveProperty('capturedReferencePrice');
  });

  it('persists exactly one CREATED event, one revision and the supplied progress', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    const placed = await h.repository.placePendingOrder(SID, 1, order(),
      { cursorUtcMs: T0, displayTimeframe: '5m', speed: 2 }, '2026-08-14T12:05:00.000Z');
    expect(placed.ok && placed.value.revision).toBe(2);
    const stored = storedSession(h);
    expect(stored.orderEvents).toEqual([{ kind: 'created', orderId: OID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2 }]);
    // No execution action is written and no action sequence is consumed.
    expect(stored.actions).toEqual([]);
    expect(stored).toMatchObject({ cursorUtcMs: T0, displayTimeframe: '5m', speed: 2, updatedAt: '2026-08-14T12:05:00.000Z' });
    expect(validateBacktestSession(stored)).toBe(true);
  });

  it('rejects a domain-invalid placement as invalid_order without touching bytes', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    const before = h.storage.values.get(h.key)!;
    const writes = h.storage.writes;
    for (const candidate of [order({ price: 100.1 }), order({ price: 0 }), order({ quantity: 0 }),
      order({ quantity: 1.5 }), order({ orderId: 'nope' })]) {
      expect(await h.repository.placePendingOrder(SID, 1, candidate, progress(), ISO))
        .toMatchObject({ ok: false, code: 'invalid_order' });
    }
    expect(h.storage.values.get(h.key)).toBe(before);
    expect(h.storage.writes).toBe(writes);
  });

  it('rejects a second working order, an open position, a completed session and a rewind', async () => {
    const h = await withWorkingOrder(setup());
    expect(await h.repository.placePendingOrder(SID, 2, order({ orderId: OID_2 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    // B2e-c4 supersedes the released code for this one case. The cursor is both
    // rewound under the combined authority AND behind the certified frontier,
    // and the repository decides the frontier BEFORE the revision check, so the
    // narrower, more specific placement code is what the caller sees. It is not
    // 'stale_revision' — the revision matches exactly — and not 'invalid_order',
    // because the order's own terms are perfectly valid.
    expect(await h.repository.placePendingOrder(SID, 2, order({ orderId: OID_2 }), progress(T0 - 60_000), ISO))
      .toMatchObject({ ok: false, code: 'behind_frontier' });
    expect(storedSession(h).revision).toBe(2);

    const open = setup();
    await open.repository.createSession(makeSession());
    expect((await open.repository.appendAction(SID, 1, action(), progress(), ISO)).ok).toBe(true);
    expect(await open.repository.placePendingOrder(SID, 2, order(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });

    const done = setup();
    await done.repository.createSession(makeSession());
    expect((await done.repository.completeSession(SID, 1, progress(), ISO)).ok).toBe(true);
    expect(await done.repository.placePendingOrder(SID, 2, order(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
  });

  it('reports not_found and stale_revision through the released codes', async () => {
    const h = setup();
    expect(await h.repository.placePendingOrder(SID, 1, order(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'not_found' });
    await h.repository.createSession(makeSession());
    expect(await h.repository.placePendingOrder(SID, 9, order(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'stale_revision' });
  });

  it('recovers an outcome_unknown place retry idempotently, without a second revision', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    // The write lands, but the verifying read-back throws: the caller learns
    // only 'outcome_unknown' while the session has already advanced.
    const original = h.storage.getItem.bind(h.storage);
    let reads = 0;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await h.repository.placePendingOrder(SID, 1, order(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.getItem = original;
    expect(storedSession(h).revision).toBe(2);
    const writes = h.storage.writes;

    // The caller reuses the SAME minted order id, terms and captured progress,
    // and still believes the stale revision 1 — recovery must be decided before
    // the revision check or the retry would falsely report stale_revision.
    const retry = await h.repository.placePendingOrder(SID, 1, order(), progress(), ISO);
    expect(retry).toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(2);
    expect(storedSession(h).orderEvents).toHaveLength(1);
  });

  it('reports id_collision when the same order id carries different terms', async () => {
    const h = await withWorkingOrder(setup());
    const writes = h.storage.writes;
    for (const candidate of [order({ price: 100.5 }), order({ quantity: 3 }), order({ type: 'sell_stop' })]) {
      expect(await h.repository.placePendingOrder(SID, 2, candidate, progress(), ISO))
        .toMatchObject({ ok: false, code: 'id_collision' });
    }
    // A different captured cursor is a different command, not this retry.
    expect(await h.repository.placePendingOrder(SID, 2, order(), progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
    expect(h.storage.writes).toBe(writes);
  });

  it('recognises a conflicting order id BEFORE rejecting a stale revision', async () => {
    const h = await withWorkingOrder(setup());
    const writes = h.storage.writes;
    // Stored revision is 2; the caller still believes 1 AND supplies different
    // canonical terms. Revision-first ordering would report stale_revision and
    // hide the identity conflict, so the code is what pins the ordering.
    expect(await h.repository.placePendingOrder(SID, 1, order({ quantity: 3 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(2);
    expect(storedSession(h).orderEvents).toHaveLength(1);
  });
});

describe('B2e-b2 — repository cancel command', () => {
  it('appends one CANCELLED event, one revision and the supplied progress', async () => {
    const h = await withWorkingOrder(setup());
    // B2e-c4: terminalizing forward of the frontier must be certified first, so
    // the caller advances it through the cancellation instant and only then
    // cancels. Both writes are ordinary revisions of the same session.
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 60_000)).ok).toBe(true);
    const cancelled = await h.repository.cancelPendingOrder(SID, 3, OID, progress(T0 + 60_000), '2026-08-14T12:06:00.000Z');
    expect(cancelled.ok && cancelled.value.revision).toBe(4);
    const stored = storedSession(h);
    expect(stored.orderEvents).toEqual([
      { kind: 'created', orderId: OID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2 },
      { kind: 'cancelled', orderId: OID, eventUtcMs: T0 + 60_000 },
    ]);
    expect(stored.actions).toEqual([]);
    expect(stored).toMatchObject({ cursorUtcMs: T0 + 60_000, updatedAt: '2026-08-14T12:06:00.000Z' });
    expect(validateBacktestSession(stored)).toBe(true);
  });

  it('cancels at the exact creation cursor and allows a replacement there', async () => {
    const h = await withWorkingOrder(setup());
    expect((await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
    expect((await h.repository.placePendingOrder(SID, 3, order({ orderId: OID_2 }), progress(), ISO)).ok).toBe(true);
    expect(storedSession(h).orderEvents.map((event) => [event.kind, event.eventUtcMs]))
      .toEqual([['created', T0], ['cancelled', T0], ['created', T0]]);
    expect(storedSession(h).revision).toBe(4);
  });

  it('rejects unknown orders and rewinds without touching stored bytes', async () => {
    const h = await withWorkingOrder(setup());
    expect(await h.repository.cancelPendingOrder(SID, 2, OID_2, progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(await h.repository.cancelPendingOrder(SID, 2, 'nope', progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(await h.repository.cancelPendingOrder(SID, 2, OID, progress(T0 - 60_000), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(await h.repository.cancelPendingOrder('11111111-1111-4111-8111-11111111ffff', 2, OID, progress(), ISO))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(storedSession(h).revision).toBe(2);
    expect(storedSession(h).orderEvents).toHaveLength(1);
  });

  it('recovers an outcome_unknown cancel retry only at its own captured cursor', async () => {
    const h = await withWorkingOrder(setup());
    // Certify through the cancellation instant first, so the cancel itself is
    // eligible and this test measures recovery ordering rather than the fence.
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 120_000)).ok).toBe(true);
    const original = h.storage.getItem.bind(h.storage);
    let reads = 0;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await h.repository.cancelPendingOrder(SID, 3, OID, progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.getItem = original;
    expect(storedSession(h).revision).toBe(4);
    const writes = h.storage.writes;

    // Recovery precedes the revision check, exactly as for place.
    const retry = await h.repository.cancelPendingOrder(SID, 3, OID, progress(T0 + 60_000), ISO);
    expect(retry).toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(4);
    expect(storedSession(h).orderEvents).toHaveLength(2);

    // A cancellation that exists at ANOTHER instant is a different outcome and
    // is never reported as this caller's success. Recovery classification still
    // precedes the frontier guard, so this is 'invalid_order' rather than
    // anything the frontier has to say.
    expect(await h.repository.cancelPendingOrder(SID, 4, OID, progress(T0 + 120_000), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(storedSession(h).revision).toBe(4);

    // The same non-matching terminal, now with a STALE revision too: the
    // terminal-state determination precedes both the frontier guard and the
    // revision check, exactly as the exact-retry recognition above does.
    expect(await h.repository.cancelPendingOrder(SID, 2, OID, progress(T0 + 120_000), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(storedSession(h).revision).toBe(4);
  });

  it('rejects mismatched and unknown cancels on a completed session, while honouring an exact recovery', async () => {
    const h = await withWorkingOrder(setup());
    expect((await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
    expect((await h.repository.completeSession(SID, 3, progress(), ISO)).ok).toBe(true);
    const before = h.storage.values.get(h.key)!;
    const writes = h.storage.writes;
    // The only order history a COMPLETED session can legally hold is resolved,
    // so the terminal-state branch — never the status precondition — decides
    // every cancel that reaches valid completed storage.
    //
    // An exact recovery replay stays truthful after completion: the command it
    // recovers really did land, and reporting so writes nothing.
    expect(await h.repository.cancelPendingOrder(SID, 4, OID, progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    // Anything that is not that recovery is rejected.
    expect(await h.repository.cancelPendingOrder(SID, 4, OID, progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(await h.repository.cancelPendingOrder(SID, 4, OID_2, progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(h.storage.values.get(h.key)).toBe(before);
    expect(h.storage.writes).toBe(writes);
  });

  it('never reaches a pending command on a completed session that still holds a working order', async () => {
    // That combination is UNREPRESENTABLE in valid storage: the frozen b1 byte
    // language forbids a completed session from freezing an unresolved order, so
    // such bytes are corrupt and are rejected by the reader before any command
    // domain precondition runs. The status precondition is therefore proven at
    // the pure-transform level instead (see the calculation-layer suite).
    const h = await withWorkingOrder(setup());
    const frozen = { ...storedSession(h), status: 'completed' };
    expect(validateBacktestSession(frozen)).toBe(false);
    const raw = JSON.stringify({ schemaVersion: 2, ownerUserId: OWNER, sessions: { [SID]: frozen } });
    h.storage.values.set(h.key, raw);
    const writes = h.storage.writes;
    expect(await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO))
      .toMatchObject({ ok: false, code: 'corrupt' });
    expect(await h.repository.placePendingOrder(SID, 2, order({ orderId: OID_2 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'corrupt' });
    expect(h.storage.values.get(h.key)).toBe(raw);
    expect(h.storage.writes).toBe(writes);
  });
});

describe('B2e-b2 — Market commands and completion under a working order', () => {
  it('blocks Market Entry while an order works and allows it after a same-cursor cancel', async () => {
    const h = await withWorkingOrder(setup());
    expect(await h.repository.appendAction(SID, 2, action(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_action' });
    expect(storedSession(h).actions).toEqual([]);
    expect((await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
    expect((await h.repository.appendAction(SID, 3, action(), progress(), ISO)).ok).toBe(true);
    expect(storedSession(h).actions).toHaveLength(1);
  });

  it('rejects completion while an order works, leaving the stored bytes untouched', async () => {
    const h = await withWorkingOrder(setup());
    const before = h.storage.values.get(h.key)!;
    const writes = h.storage.writes;
    expect(await h.repository.completeSession(SID, 2, progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_session' });
    expect(h.storage.values.get(h.key)).toBe(before);
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(2);
    // No CANCELLED event is ever appended implicitly.
    expect(storedSession(h).orderEvents).toHaveLength(1);
  });

  it('completes a session whose order history is cancelled', async () => {
    const h = await withWorkingOrder(setup());
    expect((await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
    const completed = await h.repository.completeSession(SID, 3, progress(), ISO);
    expect(completed.ok && completed.value.status).toBe('completed');
    expect(storedSession(h).orderEvents).toHaveLength(2);
  });

  it('keeps Market-only sessions order-event free and saveProgress legal while rewound', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    expect((await h.repository.appendAction(SID, 1, action(), progress(), ISO)).ok).toBe(true);
    expect((await h.repository.saveProgress(SID, 2, progress(T0 - 60_000), ISO)).ok).toBe(true);
    // saveProgress stays legal behind the canonical mutation high-water.
    expect(storedSession(h).cursorUtcMs).toBe(T0 - 60_000);
    expect(projectBacktestSession(storedSession(h)).rewound).toBe(true);
    expect(storedSession(h).orderEvents).toEqual([]);
  });
});

// ─── B2e-b3 — atomic pending fill ─────────────────────────────

const FAID = '5e000000-0000-4000-8000-00000000a001';
const FTID = '5e000000-0000-4000-8000-00000000a002';
const FXID = '5e000000-0000-4000-8000-00000000a003';
const FILL_BAR_START = T0 + 60_000;
const FILL_BAR_CLOSE = FILL_BAR_START + 60_000;
const EXIT_AT = FILL_BAR_CLOSE + 60_000;

const fillBar = (overrides: Partial<HistoricalBar> = {}): HistoricalBar =>
  ({ t: FILL_BAR_START, o: 100, h: 101, l: 99.5, c: 100.75, v: 500, ...overrides });
const fill = (overrides: Partial<PendingOrderFill> = {}): PendingOrderFill => ({
  orderId: OID, bar: fillBar(), actionId: FAID, tradeId: FTID, clientCreatedAt: ISO,
  displayTimeframe: '1m', speed: 1, ...overrides,
});
/** The canonical Entry the command above must produce, byte for byte. */
const expectedPendingEntry = {
  actionVersion: 1, actionId: FAID, tradeId: FTID, sessionId: SID, sequence: 1,
  kind: 'entry', side: 'long', quantity: 2, initialStopPrice: null,
  fill: {
    decisionUtcMs: FILL_BAR_CLOSE, sourceBarStartUtcMs: FILL_BAR_START, sourceBarCloseUtcMs: FILL_BAR_CLOSE,
    price: 100.25, basis: 'pending_order_trigger', orderId: OID,
  },
  clientCreatedAt: ISO,
};
/** A legal Market Exit that closes the position the pending fill opened. */
const closingExit = {
  actionVersion: 1 as const, actionId: FXID, tradeId: FTID, sessionId: SID, sequence: 2,
  kind: 'exit' as const, quantity: 2,
  fill: {
    decisionUtcMs: EXIT_AT, sourceBarStartUtcMs: FILL_BAR_CLOSE,
    sourceBarCloseUtcMs: EXIT_AT, price: 101, basis: 'revealed_1m_close' as const,
  },
  clientCreatedAt: ISO,
};

describe('B2e-b3 — repository pending fill command', () => {
  it('stores both halves of the fill in ONE verified write, with one revision and a derived cursor', async () => {
    const h = await withWorkingOrder(setup());
    const writes = h.storage.writes;
    const filled = await h.repository.appendPendingFill(SID, 2, fill(), '2026-08-14T12:07:00.000Z');
    expect(filled.ok && filled.value.revision).toBe(3);
    expect(h.storage.writes).toBe(writes + 1);
    const stored = storedSession(h);
    expect(stored.actions).toEqual([expectedPendingEntry]);
    expect(stored.orderEvents).toEqual([
      { kind: 'created', orderId: OID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2 },
      { kind: 'filled', orderId: OID, eventUtcMs: FILL_BAR_CLOSE, actionId: FAID },
    ]);
    // The cursor is derived from the trigger, never supplied by the caller.
    expect(stored).toMatchObject({ cursorUtcMs: FILL_BAR_CLOSE, updatedAt: '2026-08-14T12:07:00.000Z' });
    expect(validateBacktestSession(stored)).toBe(true);
    expect(projectBacktestSession(stored).openAggregate).toMatchObject({ tradeId: FTID, remainingQuantity: 2 });
  });

  it('persists a gapped stop fill at the imported off-tick bar open, unrounded, in the stored bytes', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    expect((await h.repository.placePendingOrder(SID, 1, order({ price: 4200 }), progress(), ISO)).ok).toBe(true);
    const gapped = fill({ bar: fillBar({ o: 4203.13, h: 4203.5, l: 4203, c: 4203.25 }) });
    expect((await h.repository.appendPendingFill(SID, 2, gapped, ISO)).ok).toBe(true);
    // The raw bytes, not just the parsed view: nothing snapped it to 4203.00 or 4203.25.
    expect(h.storage.values.get(h.key)).toContain('"price":4203.13');
    expect(storedSession(h).actions[0].fill).toEqual({
      decisionUtcMs: FILL_BAR_CLOSE, sourceBarStartUtcMs: FILL_BAR_START, sourceBarCloseUtcMs: FILL_BAR_CLOSE,
      price: 4203.13, basis: 'pending_order_trigger', orderId: OID,
    });
    expect(storedSession(h).orderEvents[0]).toMatchObject({ price: 4200 });
    expect(validateBacktestSession(storedSession(h))).toBe(true);
  });

  it('recovers an outcome_unknown fill retry idempotently, leaving exactly one durable pair', async () => {
    const h = await withWorkingOrder(setup());
    const original = h.storage.getItem.bind(h.storage);
    let reads = 0;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await h.repository.appendPendingFill(SID, 2, fill(), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.getItem = original;
    // The write really landed: one Entry, one FILLED, one revision increment.
    expect(storedSession(h).revision).toBe(3);
    expect(storedSession(h).actions).toEqual([expectedPendingEntry]);
    expect(storedSession(h).orderEvents).toHaveLength(2);
    const writes = h.storage.writes;

    // The caller still believes revision 2, so recovery must precede the
    // revision check or the retry would falsely report stale_revision.
    expect(await h.repository.appendPendingFill(SID, 2, fill(), ISO)).toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(3);
    expect(storedSession(h).actions).toHaveLength(1);
    expect(storedSession(h).orderEvents).toHaveLength(2);
  });

  it('recovers exactly after LATER actions, using the stored sequence rather than actions.length', async () => {
    const h = await withWorkingOrder(setup());
    expect((await h.repository.appendPendingFill(SID, 2, fill(), ISO)).ok).toBe(true);
    expect((await h.repository.appendAction(SID, 3, closingExit, progress(EXIT_AT), ISO)).ok).toBe(true);
    // The stored pending Entry keeps sequence 1 while actions.length is now 2:
    // a probe that recomputed the sequence would build sequence 3 and report a
    // spurious id_collision instead of recovering.
    expect(storedSession(h).actions.map((a) => a.sequence)).toEqual([1, 2]);
    expect(storedSession(h).actions.length).toBeGreaterThan(storedSession(h).actions[0].sequence);
    const writes = h.storage.writes;
    const retry = await h.repository.appendPendingFill(SID, 2, fill(), ISO);
    expect(retry).toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(4);
    expect(storedSession(h).actions).toHaveLength(2);
  });

  it('honours an exact recovery after the session has legally completed', async () => {
    const h = await withWorkingOrder(setup());
    expect((await h.repository.appendPendingFill(SID, 2, fill(), ISO)).ok).toBe(true);
    expect((await h.repository.appendAction(SID, 3, closingExit, progress(EXIT_AT), ISO)).ok).toBe(true);
    expect((await h.repository.completeSession(SID, 4, progress(EXIT_AT), ISO)).ok).toBe(true);
    const before = h.storage.values.get(h.key)!;
    const writes = h.storage.writes;
    // The command being replayed really did land; saying so writes nothing and
    // never reopens the session.
    expect(await h.repository.appendPendingFill(SID, 2, fill(), ISO)).toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.values.get(h.key)).toBe(before);
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).status).toBe('completed');
  });

  it('separates a wrong recovery bar from divergent caller identity', async () => {
    const h = await withWorkingOrder(setup());
    expect((await h.repository.appendPendingFill(SID, 2, fill(), ISO)).ok).toBe(true);
    const writes = h.storage.writes;
    // Right actionId, a bar that triggers nothing: never idempotent success.
    expect(await h.repository.appendPendingFill(SID, 3, fill({ bar: fillBar({ h: 100, c: 100 }) }), ISO))
      .toMatchObject({ ok: false, code: 'pending_trigger_mismatch' });
    // Right actionId, a bar that triggers at a DIFFERENT instant.
    expect(await h.repository.appendPendingFill(SID, 3, fill({ bar: fillBar({ t: FILL_BAR_CLOSE }) }), ISO))
      .toMatchObject({ ok: false, code: 'pending_trigger_mismatch' });
    // The stored bar reproduces the fill exactly, but the identity differs.
    expect(await h.repository.appendPendingFill(SID, 3, fill({ tradeId: TID }), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
    expect(await h.repository.appendPendingFill(SID, 3, fill({ clientCreatedAt: '2026-08-14T12:00:01.000Z' }), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).actions).toHaveLength(1);
  });

  it('reports a legitimate non-trigger bar as pending_trigger_mismatch without touching bytes', async () => {
    const h = await withWorkingOrder(setup());
    const before = h.storage.values.get(h.key)!;
    const writes = h.storage.writes;
    expect(await h.repository.appendPendingFill(SID, 2, fill({ bar: fillBar({ h: 100, c: 100 }) }), ISO))
      .toMatchObject({ ok: false, code: 'pending_trigger_mismatch' });
    // Creation-bar exclusion is temporal, and is the same code.
    expect(await h.repository.appendPendingFill(SID, 2, fill({ bar: fillBar({ t: T0 - 60_000 }) }), ISO))
      .toMatchObject({ ok: false, code: 'pending_trigger_mismatch' });
    expect(h.storage.values.get(h.key)).toBe(before);
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(2);
  });

  it('rejects a reused actionId or tradeId BEFORE the revision check', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    expect((await h.repository.appendAction(SID, 1, action({ quantity: 2 }), progress(), ISO)).ok).toBe(true);
    const marketExit = {
      ...closingExit, actionId: '44444444-4444-4444-8444-444444444444', tradeId: TID,
      fill: { ...closingExit.fill, decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000 },
    };
    expect((await h.repository.appendAction(SID, 2, marketExit, progress(T0 + 60_000), ISO)).ok).toBe(true);
    expect((await h.repository.placePendingOrder(SID, 3, order(), progress(T0 + 60_000), ISO)).ok).toBe(true);
    const writes = h.storage.writes;
    // Stored revision is 4 and the caller believes 1: revision-first ordering
    // would hide both identity conflicts behind stale_revision.
    expect(await h.repository.appendPendingFill(SID, 1, fill({ actionId: AID }), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
    expect(await h.repository.appendPendingFill(SID, 1, fill({ tradeId: TID }), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).actions).toHaveLength(2);
  });

  it('refuses cancelled, unknown and foreign-identity filled orders without resurrecting them', async () => {
    const cancelled = await withWorkingOrder(setup());
    // The cancel race: a scanner saw the order working, another writer cancelled
    // it, and the re-read inside the lock is what decides.
    expect((await cancelled.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
    const before = cancelled.storage.values.get(cancelled.key)!;
    const writes = cancelled.storage.writes;
    expect(await cancelled.repository.appendPendingFill(SID, 2, fill(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(await cancelled.repository.appendPendingFill(SID, 3, fill({ orderId: OID_2 }), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(cancelled.storage.values.get(cancelled.key)).toBe(before);
    expect(cancelled.storage.writes).toBe(writes);

    // The concurrent-fill race: the same order already filled under ANOTHER
    // action identity is a different outcome, never this caller's success.
    const raced = await withWorkingOrder(setup());
    expect((await raced.repository.appendPendingFill(SID, 2, fill(), ISO)).ok).toBe(true);
    const racedWrites = raced.storage.writes;
    expect(await raced.repository.appendPendingFill(SID, 3, fill({
      actionId: '5e000000-0000-4000-8000-00000000b001', tradeId: '5e000000-0000-4000-8000-00000000b002',
    }), ISO)).toMatchObject({ ok: false, code: 'invalid_order' });
    expect(raced.storage.writes).toBe(racedWrites);
    expect(raced.storage.values.get(raced.key)).toContain('"kind":"filled"');
    expect(storedSession(raced).actions).toHaveLength(1);
  });

  it('rejects a stale revision once no exact pair exists, including after saveProgress', async () => {
    const h = await withWorkingOrder(setup());
    expect((await h.repository.saveProgress(SID, 2, progress(T0), ISO)).ok).toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.appendPendingFill(SID, 2, fill(), ISO))
      .toMatchObject({ ok: false, code: 'stale_revision' });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).actions).toEqual([]);
    // The very same command at the current revision succeeds: nothing about the
    // bar or the order was the reason.
    expect((await h.repository.appendPendingFill(SID, 3, fill(), ISO)).ok).toBe(true);
    expect(storedSession(h).actions).toHaveLength(1);
  });

  it('reports not_found and malformed caller identity or metadata without touching bytes', async () => {
    const h = await withWorkingOrder(setup());
    const before = h.storage.values.get(h.key)!;
    const writes = h.storage.writes;
    expect(await h.repository.appendPendingFill('11111111-1111-4111-8111-11111111ffff', 2, fill(), ISO))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(await h.repository.appendPendingFill(SID, 2, fill({ orderId: 'nope' }), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    for (const candidate of [fill({ actionId: 'nope' }), fill({ tradeId: 'nope' })]) {
      expect(await h.repository.appendPendingFill(SID, 2, candidate, ISO))
        .toMatchObject({ ok: false, code: 'invalid_action' });
    }
    for (const candidate of [fill({ clientCreatedAt: 'nope' }), fill({ speed: 3 as never }),
      fill({ displayTimeframe: '4h' as never }), fill({ bar: fillBar({ o: 0 }) })]) {
      expect(await h.repository.appendPendingFill(SID, 2, candidate, ISO))
        .toMatchObject({ ok: false, code: 'invalid_order' });
    }
    expect(h.storage.values.get(h.key)).toBe(before);
    expect(h.storage.writes).toBe(writes);
  });

  it('fails closed on half-state stored bytes and never repairs them', async () => {
    const h = await withWorkingOrder(setup());
    const orphaned = {
      ...storedSession(h),
      orderEvents: [...storedSession(h).orderEvents, { kind: 'filled', orderId: OID, eventUtcMs: FILL_BAR_CLOSE, actionId: FAID }],
    };
    // A FILLED event with no Entry cannot be a valid session at all.
    expect(validateBacktestSession(orphaned)).toBe(false);
    const raw = JSON.stringify({ schemaVersion: 2, ownerUserId: OWNER, sessions: { [SID]: orphaned } });
    h.storage.values.set(h.key, raw);
    const writes = h.storage.writes;
    expect(await h.repository.appendPendingFill(SID, 2, fill(), ISO)).toMatchObject({ ok: false, code: 'corrupt' });
    expect(h.storage.values.get(h.key)).toBe(raw);
    expect(h.storage.writes).toBe(writes);
  });

  it('preserves the original bytes when the write or its verification fails', async () => {
    const quota = await withWorkingOrder(setup());
    const before = quota.storage.values.get(quota.key)!;
    quota.storage.failWrite = new DOMException('full', 'QuotaExceededError');
    expect(await quota.repository.appendPendingFill(SID, 2, fill(), ISO))
      .toMatchObject({ ok: false, code: 'quota_exceeded' });
    expect(quota.storage.values.get(quota.key)).toBe(before);

    const dropped = await withWorkingOrder(setup());
    const droppedBefore = dropped.storage.values.get(dropped.key)!;
    dropped.storage.dropWrite = true;
    expect(await dropped.repository.appendPendingFill(SID, 2, fill(), ISO))
      .toMatchObject({ ok: false, code: 'verification_failed' });
    expect(dropped.storage.values.get(dropped.key)).toBe(droppedBefore);
  });

  it('decides on bytes re-read INSIDE the lock, so a cancel that lands while it waits wins', async () => {
    const storage = new MemoryStorage();
    const scope = createUserStorageScope(OWNER, storage);
    const key = scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);
    const other = createBacktestSessionRepository(scope, { runExclusive: immediate });
    expect((await other.createSession(makeSession())).ok).toBe(true);
    expect((await other.placePendingOrder(SID, 1, order(), progress(), ISO)).ok).toBe(true);
    // The competing cancel lands AFTER this command was issued against a working
    // order at revision 2, and before its own task body runs. Only a read taken
    // inside the lock can see it.
    const contended = createBacktestSessionRepository(scope, {
      runExclusive: async <T>(_name: string, task: () => Promise<T>): Promise<T> => {
        expect((await other.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
        return task();
      },
    });
    const writes = storage.writes;
    expect(await contended.appendPendingFill(SID, 2, fill(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    // Exactly the competing cancel's single write; this command adds none,
    // so nothing is resurrected or overwritten and no FILLED or Entry appears.
    expect(storage.writes).toBe(writes + 1);
    const stored = JSON.parse(storage.values.get(key)!).sessions[SID] as BacktestSession;
    expect(stored.actions).toEqual([]);
    expect(stored.orderEvents.map((event) => event.kind)).toEqual(['created', 'cancelled']);
    expect(stored.revision).toBe(3);
  });

  it('recovers when another writer lands the exact same pair while the lock is contended', async () => {
    const storage = new MemoryStorage();
    const scope = createUserStorageScope(OWNER, storage);
    const key = scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);
    const other = createBacktestSessionRepository(scope, { runExclusive: immediate });
    expect((await other.createSession(makeSession())).ok).toBe(true);
    expect((await other.placePendingOrder(SID, 1, order(), progress(), ISO)).ok).toBe(true);
    const contended = createBacktestSessionRepository(scope, {
      runExclusive: async <T>(_name: string, task: () => Promise<T>): Promise<T> => {
        expect((await other.appendPendingFill(SID, 2, fill(), ISO)).ok).toBe(true);
        return task();
      },
    });
    const writes = storage.writes;
    expect(await contended.appendPendingFill(SID, 2, fill(), ISO)).toMatchObject({ ok: true, idempotent: true });
    // Exactly the competing writer's single write; this command adds none.
    expect(storage.writes).toBe(writes + 1);
    const stored = JSON.parse(storage.values.get(key)!).sessions[SID] as BacktestSession;
    expect(stored.revision).toBe(3);
    expect(stored.actions).toHaveLength(1);
    expect(stored.orderEvents.filter((event) => event.kind === 'filled')).toHaveLength(1);
  });

  it('leaves the released Market command coupling and its guard untouched', async () => {
    const h = await withWorkingOrder(setup());
    // The b2 rule still holds: a working order owns the next Entry, and the
    // pending fill is not a way around it.
    expect(await h.repository.appendAction(SID, 2, action(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_action' });
    expect((await h.repository.appendPendingFill(SID, 2, fill(), ISO)).ok).toBe(true);
    // A position is now open, so a Market Entry is refused for the released
    // B2c reason instead, and the filled order is never reusable.
    expect(await h.repository.placePendingOrder(SID, 3, order({ orderId: OID_2 }), progress(FILL_BAR_CLOSE), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(await h.repository.completeSession(SID, 3, progress(FILL_BAR_CLOSE), ISO))
      .toMatchObject({ ok: false, code: 'invalid_session' });
    expect(storedSession(h).revision).toBe(3);
  });
});

describe('B2e-c4 — frontier command', () => {
  it('advances once, bumping the CAS token while preserving recency and every other field', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    const before = storedSession(h);
    const advanced = await h.repository.advanceConditionalOrderFrontier(SID, 1, T0 + 120_000);
    expect(advanced).toMatchObject({ ok: true });
    const after = storedSession(h);
    expect(after.conditionalOrderFrontierUtcMs).toBe(T0 + 120_000);
    // revision moves because these bytes changed and a concurrent writer must
    // be able to detect that; updatedAt does NOT, because background
    // certification is not user-visible content recency.
    expect(after.revision).toBe(before.revision + 1);
    expect(after.updatedAt).toBe(before.updatedAt);
    // Nothing else moves: no cursor, no action, no order event, no sequence.
    expect(after.cursorUtcMs).toBe(before.cursorUtcMs);
    expect(after.displayTimeframe).toBe(before.displayTimeframe);
    expect(after.speed).toBe(before.speed);
    expect(after.actions).toEqual(before.actions);
    expect(after.orderEvents).toEqual(before.orderEvents);
    expect(after.status).toBe(before.status);
    expect(after.startedAtReplayUtcMs).toBe(before.startedAtReplayUtcMs);
  });

  it('is idempotent when the frontier already covers the target, with no write at all', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 1, T0 + 120_000)).ok).toBe(true);
    const raw = h.storage.values.get(h.key);
    const writes = h.storage.writes;

    // Equal and lower targets are both already satisfied. The postcondition
    // holds, so this is a truthful success — recovered from, not repeated.
    for (const target of [T0 + 120_000, T0 + 60_000, 0]) {
      const result = await h.repository.advanceConditionalOrderFrontier(SID, 999, target);
      expect(result, String(target)).toMatchObject({ ok: true, idempotent: true });
    }
    // Decided BEFORE the revision check, so an ambiguous write that actually
    // landed is still recognizable by a caller holding a stale revision.
    expect(h.storage.writes).toBe(writes);
    expect(h.storage.values.get(h.key)).toBe(raw);
    expect(storedSession(h).revision).toBe(2);
  });

  it('rejects a real advance on a stale revision, a completed session and a bad target', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    const raw = h.storage.values.get(h.key);
    expect(await h.repository.advanceConditionalOrderFrontier(SID, 99, T0 + 60_000))
      .toMatchObject({ ok: false, code: 'stale_revision' });
    for (const target of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(await h.repository.advanceConditionalOrderFrontier(SID, 1, target), String(target))
        .toMatchObject({ ok: false, code: 'invalid_session' });
    }
    expect(await h.repository.advanceConditionalOrderFrontier('11111111-1111-4111-8111-11111111ffff', 1, T0))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(h.storage.values.get(h.key)).toBe(raw);

    expect((await h.repository.completeSession(SID, 1, progress(), ISO)).ok).toBe(true);
    expect(await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 60_000))
      .toMatchObject({ ok: false, code: 'invalid_session' });
  });
});

// ─── B2e-f1 A.1 — v3 characterization and executable v4 RED contracts ──────

const f1V1Session = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1, sessionId: SID,
  series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  status: 'active', createdAt: ISO, updatedAt: ISO,
  startedAtReplayUtcMs: T0, cursorUtcMs: T0 + 120_000, displayTimeframe: '1m', speed: 1,
  revision: 1, actions: [], ...overrides,
});

const f1V2Session = (overrides: Record<string, unknown> = {}) => ({
  ...f1V1Session(), schemaVersion: 2, orderEvents: [], ...overrides,
});

const f1V3Session = (overrides: Record<string, unknown> = {}) => ({
  ...f1V2Session(), schemaVersion: 3, pendingOrderFrontierUtcMs: T0 + 120_000, ...overrides,
});

const f1V4Session = (overrides: Record<string, unknown> = {}) => ({
  ...f1V2Session(), schemaVersion: 4, protectionEvents: [],
  conditionalOrderFrontierUtcMs: T0 + 120_000, ...overrides,
});

const f1VerifiedCreationV4 = () => f1V4Session({
  cursorUtcMs: T0, conditionalOrderFrontierUtcMs: T0,
});

const f1VerifiedLegacyReadback = (schemaVersion: 1 | 2 | 3) => {
  if (schemaVersion === 1) return f1V1Session({ cursorUtcMs: T0 });
  if (schemaVersion === 2) return f1V2Session({ cursorUtcMs: T0 });
  return f1V3Session({ cursorUtcMs: T0, pendingOrderFrontierUtcMs: T0 });
};

const expectOnlyLegacySchemaLanguageDiffers = (schemaVersion: 1 | 2 | 3) => {
  const canonical = f1VerifiedCreationV4();
  const legacy = f1VerifiedLegacyReadback(schemaVersion);
  const versionKeys = new Set([
    'schemaVersion', 'orderEvents', 'protectionEvents',
    'conditionalOrderFrontierUtcMs', 'pendingOrderFrontierUtcMs',
  ]);
  const commonCanonical = Object.fromEntries(
    Object.entries(canonical).filter(([key]) => !versionKeys.has(key)),
  );
  const commonLegacy = Object.fromEntries(
    Object.entries(legacy).filter(([key]) => !versionKeys.has(key)),
  );
  expect(commonLegacy).toEqual(commonCanonical);
  expect(legacy).toMatchObject({
    schemaVersion, sessionId: canonical.sessionId, cursorUtcMs: canonical.cursorUtcMs,
    revision: canonical.revision, actions: canonical.actions,
  });
};

const f1Envelope = (schemaVersion: number, stored: Record<string, unknown>) => JSON.stringify({
  schemaVersion, ownerUserId: OWNER, sessions: { [SID]: stored },
});

describe('B2e-f1 GREEN characterization — released v3 storage boundary', () => {
  it('pins the shared LocalStorage key and Web Lock name as literal cross-bundle bytes', () => {
    expect(BACKTEST_SESSIONS_STORAGE_KEY).toBe('fxj_v4_backtest_sessions');
    expect(BACKTEST_SESSIONS_LOCK_NAME).toBe('trading-journal-ai-backtest-sessions:mutation:v1');
  });

  it('normally reads exact v3 bytes without rewriting them', async () => {
    const h = setup();
    const raw = f1Envelope(3, f1V3Session());
    h.storage.values.set(h.key, raw);
    const listed = await h.repository.listSessions();
    expect(listed).toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('leaves corrupt known-schema bytes untouched', async () => {
    const h = setup();
    const raw = f1Envelope(3, f1V3Session({ unknown: true }));
    h.storage.values.set(h.key, raw);
    expect(await h.repository.listSessions()).toMatchObject({ ok: false, code: 'corrupt' });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });
});

describe('B2e-f1 RED — v4 repository read and migration language', () => {
  it('accepts an exact v4 envelope on normal read without rewriting it', async () => {
    const h = setup();
    const raw = f1Envelope(4, f1V4Session());
    h.storage.values.set(h.key, raw);
    const listed = await h.repository.listSessions();
    expect.soft(listed).toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('upgrades stored v3 to canonical memory and preserves the old frontier value without a read rewrite', async () => {
    const h = setup();
    const raw = f1Envelope(3, f1V3Session());
    h.storage.values.set(h.key, raw);
    const listed = await h.repository.listSessions();
    expect(listed).toMatchObject({ ok: true });
    if (!listed.ok) return;
    const loaded = listed.value[0] as unknown as Record<string, unknown>;
    expect(loaded).toMatchObject({
      schemaVersion: 5, protectionEvents: [], conditionalOrderFrontierUtcMs: T0 + 120_000,
    });
    expect(loaded).not.toHaveProperty('pendingOrderFrontierUtcMs');
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it.each([
    ['v1', 1, f1V1Session()],
    ['v2', 2, f1V2Session()],
  ])('upgrades stored %s to canonical memory under the released bootstrap rule', async (_label, version, stored) => {
    const h = setup();
    const raw = f1Envelope(version as number, stored);
    h.storage.values.set(h.key, raw);
    const listed = await h.repository.listSessions();
    expect(listed).toMatchObject({ ok: true });
    if (!listed.ok) return;
    const loaded = listed.value[0] as unknown as Record<string, unknown>;
    expect(loaded).toMatchObject({
      schemaVersion: 5,
      orderEvents: [],
      protectionEvents: [],
      conditionalOrderFrontierUtcMs: T0 + 120_000,
    });
    expect(loaded).not.toHaveProperty('pendingOrderFrontierUtcMs');
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });
});

describe('B2e-f1 preserved semantics under the current verified-write language', () => {
  it('writes the exact current envelope and session shape on first creation', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(envelope.schemaVersion).toBe(5);
    expect(envelope.sessions[SID]).toMatchObject({
      schemaVersion: 5,
      protectionEvents: [],
      conditionalOrderFrontierUtcMs: T0,
    });
    expect(envelope.sessions[SID]).not.toHaveProperty('pendingOrderFrontierUtcMs');
  });

  it('turns the first real legacy mutation into one complete current envelope', async () => {
    const h = setup();
    h.storage.values.set(h.key, f1Envelope(1, f1V1Session()));
    expect((await h.repository.saveProgress(SID, 1, progress(T0 + 180_000), ISO)).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(envelope.schemaVersion).toBe(5);
    expect(envelope.sessions[SID]).toMatchObject({
      schemaVersion: 5,
      protectionEvents: [],
      conditionalOrderFrontierUtcMs: T0 + 120_000,
    });
    expect(envelope.sessions[SID]).not.toHaveProperty('pendingOrderFrontierUtcMs');
  });
});

describe('B2e-f1 verified-write rejection matrix', () => {
  it('rejects a v1 readback in verified-write mode', async () => {
    const h = setup();
    const observed = f1VerifiedLegacyReadback(1);
    expectOnlyLegacySchemaLanguageDiffers(1);
    h.storage.substituteWrite = f1Envelope(1, observed);
    expect(await h.repository.createSession(makeSession()))
      .toMatchObject({ ok: false, code: 'verification_failed' });
  });

  it('rejects a v2 readback in verified-write mode', async () => {
    const h = setup();
    const observed = f1VerifiedLegacyReadback(2);
    expectOnlyLegacySchemaLanguageDiffers(2);
    h.storage.substituteWrite = f1Envelope(2, observed);
    expect(await h.repository.createSession(makeSession()))
      .toMatchObject({ ok: false, code: 'verification_failed' });
  });

  it('RED v4 contract — rejects a version-isolated v3 readback in verified-write mode', async () => {
    const h = setup();
    const observed = f1VerifiedLegacyReadback(3);
    expectOnlyLegacySchemaLanguageDiffers(3);
    h.storage.substituteWrite = f1Envelope(3, observed);
    expect(await h.repository.createSession(makeSession()))
      .toMatchObject({ ok: false, code: 'verification_failed' });
  });

  it('rejects an unknown-future readback in verified-write mode', async () => {
    const h = setup();
    h.storage.substituteWrite = f1Envelope(6, f1V4Session({ schemaVersion: 6 }));
    expect(await h.repository.createSession(makeSession()))
      .toMatchObject({ ok: false, code: 'verification_failed' });
  });

  it('prevents a stale v3 writer from overwriting a stored v4 envelope', async () => {
    const h = setup();
    const raw = f1Envelope(4, f1V4Session());
    h.storage.values.set(h.key, raw);
    const staleV3Writer = () => {
      const observed = JSON.parse(h.storage.values.get(h.key)!);
      return observed.schemaVersion > 3
        ? { ok: false as const, code: 'unsupported_schema' as const }
        : { ok: true as const };
    };
    expect(staleV3Writer()).toMatchObject({ ok: false, code: 'unsupported_schema' });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });
});

// B2e-f3a.1 freezes v4 as an independent decode-only language. This fixture is
// deliberately not implemented with the current repository/parser: it models
// the released v4 bundle's own version gate and write ordering.
const runStaleV4ProgressWriter = (
  storage: Pick<RawStorage, 'getItem' | 'setItem'>, key: string,
): { ok: true } | { ok: false; code: 'unsupported_schema' } => {
  const raw = storage.getItem(key);
  if (raw === null) return { ok: true };
  const observed = JSON.parse(raw) as { schemaVersion?: unknown };
  if (typeof observed.schemaVersion !== 'number' || observed.schemaVersion > 4) {
    return { ok: false, code: 'unsupported_schema' };
  }
  storage.setItem(key, raw);
  return { ok: true };
};

describe('B2e-f3a.1 RED — writable schema v5 capability fence', () => {
  it('writes the exact same-shape v5 language', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    const stored = envelope.sessions[SID];
    expect(envelope.schemaVersion).toBe(5);
    expect(stored.schemaVersion).toBe(5);
    expect(Object.keys(stored).sort()).toEqual([
      'actions', 'conditionalOrderFrontierUtcMs', 'createdAt', 'cursorUtcMs', 'displayTimeframe',
      'orderEvents', 'protectionEvents', 'revision', 'schemaVersion', 'series', 'sessionId', 'speed',
      'startedAtReplayUtcMs', 'status', 'updatedAt',
    ]);
  });

  it('round-trips exact v5 bytes without a read write', async () => {
    const h = setup();
    expect((await h.repository.createSession(makeSession())).ok).toBe(true);
    const raw = h.storage.values.get(h.key)!;
    const stored = JSON.parse(raw).sessions[SID];
    const writes = h.storage.writes;
    const listed = await h.repository.listSessions();
    expect(listed.ok && listed.value[0]).toEqual(stored);
    expect(h.storage.writes).toBe(writes);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it.each([
    ['v1', 1, f1V1Session()],
    ['v2', 2, f1V2Session()],
    ['v3', 3, f1V3Session()],
    ['v4', 4, f1V4Session()],
  ])('decodes %s to canonical v5 memory without rewriting storage', async (_label, version, stored) => {
    const h = setup();
    const raw = f1Envelope(version as number, stored);
    h.storage.values.set(h.key, raw);
    const listed = await h.repository.listSessions();
    expect(listed.ok && listed.value[0].schemaVersion).toBe(5);
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('preserves every accepted v4 durable field while changing only schemaVersion in memory', async () => {
    const h = setup();
    const stored = f1V4Session({
      actions: [action()],
      protectionEvents: [{
        kind: 'CREATED', protectiveOrderId: PROTECTIVE_ID, tradeId: TID,
        eventUtcMs: T0, type: 'stop_loss', price: 99.75, capturedReferencePrice: 100.13,
      }],
    });
    const raw = f1Envelope(4, stored);
    h.storage.values.set(h.key, raw);
    const listed = await h.repository.listSessions();
    expect(listed.ok && listed.value[0]).toEqual({ ...stored, schemaVersion: 5 });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('keeps a no-op v4 command read-only', async () => {
    const h = setup();
    const raw = f1Envelope(4, f1V4Session());
    h.storage.values.set(h.key, raw);
    const result = await h.repository.advanceConditionalOrderFrontier(SID, 1, T0 + 60_000);
    expect(result).toMatchObject({ ok: true, idempotent: true, value: { schemaVersion: 5, revision: 1 } });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it.each([
    ['v1', 1, f1V1Session()],
    ['v2', 2, f1V2Session()],
    ['v3', 3, f1V3Session()],
    ['v4', 4, f1V4Session()],
  ])('writes one complete v5 envelope on the first real %s mutation', async (_label, version, stored) => {
    const h = setup();
    h.storage.values.set(h.key, f1Envelope(version as number, stored));
    expect((await h.repository.saveProgress(SID, 1, progress(T0 + 180_000), ISO)).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(h.storage.writes).toBe(1);
    expect(envelope.schemaVersion).toBe(5);
    expect(envelope.sessions[SID]).toMatchObject({
      schemaVersion: 5, revision: 2, protectionEvents: [],
      conditionalOrderFrontierUtcMs: T0 + 120_000,
    });
  });

  it('rejects a byte-equivalent v4 readback in verified-write mode', async () => {
    const h = setup();
    h.storage.substituteWrite = f1Envelope(4, f1V4Session({
      cursorUtcMs: T0, conditionalOrderFrontierUtcMs: T0,
    }));
    expect(await h.repository.createSession(makeSession()))
      .toMatchObject({ ok: false, code: 'verification_failed' });
  });

  it('keeps stale v4 writer logic outside the v5 parser and preserves v5 bytes exactly', async () => {
    const h = setup();
    const raw = f1Envelope(5, { ...f1V4Session(), schemaVersion: 5 });
    h.storage.values.set(h.key, raw);
    expect(runStaleV4ProgressWriter(h.storage, h.key))
      .toEqual({ ok: false, code: 'unsupported_schema' });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });
});

describe('B2e-f1 RED — generalized conditional frontier', () => {
  it('persists the generalized frontier as the sole authority while preserving released advancement semantics', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    const before = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
    const advanced = await h.repository.advanceConditionalOrderFrontier(SID, 1, T0 + 180_000);
    expect(advanced).toMatchObject({ ok: true });
    const after = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
    expect(after.conditionalOrderFrontierUtcMs).toBe(T0 + 180_000);
    expect(after).not.toHaveProperty('pendingOrderFrontierUtcMs');
    expect(after.revision).toBe(before.revision + 1);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.cursorUtcMs).toBe(before.cursorUtcMs);
  });
});

describe('B2e-c4 — placement admission and cancellation certification', () => {
  it('refuses placement behind the frontier and admits it exactly at the frontier', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 1, T0 + 120_000)).ok).toBe(true);
    const raw = h.storage.values.get(h.key);

    // Behind: neither 'stale_revision' (the revision matches exactly) nor
    // 'invalid_order' (these terms are canonical) would be truthful.
    expect(await h.repository.placePendingOrder(SID, 2, order(), progress(T0 + 119_999), ISO))
      .toMatchObject({ ok: false, code: 'behind_frontier' });
    expect(h.storage.values.get(h.key)).toBe(raw);
    expect(storedSession(h).orderEvents).toEqual([]);

    // Exactly AT the frontier is legal, and the creation instant is stored as
    // issued — never rebased forward to hide the conflict.
    expect((await h.repository.placePendingOrder(SID, 2, order(), progress(T0 + 120_000), ISO)).ok).toBe(true);
    expect(storedSession(h).orderEvents[0]).toMatchObject({ kind: 'created', eventUtcMs: T0 + 120_000 });
  });

  it('recovers an exact placement retry even after the frontier moved past its cursor', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    expect((await h.repository.placePendingOrder(SID, 1, order(), progress(), ISO)).ok).toBe(true);
    // The order landed at T0; certification then carried the frontier well past
    // it, which is exactly what a no-trigger scan of its lifetime does.
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 600_000)).ok).toBe(true);
    const raw = h.storage.values.get(h.key);

    // A caller retrying an ambiguous placement must still be recognized: exact
    // duplicate recovery is decided BEFORE the frontier guard and before the
    // revision check, so a landed write is never re-reported as a conflict.
    expect(await h.repository.placePendingOrder(SID, 1, order(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.values.get(h.key)).toBe(raw);
    // A DIVERGENT command under the same id is still a collision, not a
    // frontier verdict and never an idempotent success.
    expect(await h.repository.placePendingOrder(SID, 1, order({ price: 100.5 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'id_collision' });
  });

  it('refuses to terminalize a lifetime beyond the certified frontier', async () => {
    const h = await withWorkingOrder(setup());
    const raw = h.storage.values.get(h.key);
    const writes = h.storage.writes;

    // The order was created at T0 with the frontier still there, so the closes
    // inside `(T0, T0+60s]` were never resolved. CANCELLED is terminal, so a
    // bare cancellation there could bury a real trigger permanently.
    expect(await h.repository.cancelPendingOrder(SID, 2, OID, progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'frontier_unresolved' });
    expect(h.storage.writes).toBe(writes);
    expect(h.storage.values.get(h.key)).toBe(raw);
    expect(storedSession(h).orderEvents).toHaveLength(1);
    expect(storedSession(h).revision).toBe(2);

    // Certified through K, the very same command is eligible.
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 60_000)).ok).toBe(true);
    expect((await h.repository.cancelPendingOrder(SID, 3, OID, progress(T0 + 60_000), ISO)).ok).toBe(true);
    expect(storedSession(h).orderEvents[1]).toMatchObject({ kind: 'cancelled', eventUtcMs: T0 + 60_000 });
  });
});

describe('B2e-c4 — v1/v2/v3 byte language', () => {
  const v2Session = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 2, sessionId: SID,
    series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
    status: 'active', createdAt: ISO, updatedAt: V1_UPDATED_AT,
    startedAtReplayUtcMs: T0, cursorUtcMs: T0, displayTimeframe: '1m', speed: 1,
    revision: 1, actions: [], orderEvents: [], ...overrides,
  });
  const envelope = (sessions: Readonly<Record<string, unknown>>, schemaVersion: unknown) =>
    JSON.stringify({ schemaVersion, ownerUserId: OWNER, sessions });

  it('reads a v2 envelope and upgrades it in memory without writing a byte', async () => {
    const h = setup();
    const raw = envelope({ [SID]: v2Session({ cursorUtcMs: T0 + 300_000 }) }, 2);
    h.storage.values.set(h.key, raw);
    const writes = h.storage.writes;

    const listed = await h.repository.listSessions();
    expect(listed.ok && listed.value[0].schemaVersion).toBe(5);
    expect(listed.ok && listed.value[0].conditionalOrderFrontierUtcMs).toBe(T0 + 300_000);
    // Reading NEVER rewrites: the stored bytes are still exactly v2.
    expect(h.storage.writes).toBe(writes);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('rewrites the WHOLE envelope as current on the first real mutation, from either legacy version', async () => {
    for (const [version, session, revision] of [[1, legacyV1Session(), 2], [2, v2Session(), 1]] as const) {
      const h = setup();
      const other = '22222222-2222-4222-8222-222222222222';
      h.storage.values.set(h.key, envelope({
        [SID]: session, [other]: { ...session, sessionId: other, revision: 1, actions: [] },
      }, version));

      expect((await h.repository.saveProgress(SID, revision, progress(T0 + 60_000), '2026-08-14T12:09:00.000Z')).ok, String(version)).toBe(true);
      const written = JSON.parse(h.storage.values.get(h.key)!);
      expect(written.schemaVersion, String(version)).toBe(5);
      expect(Object.keys(written).sort()).toEqual(['ownerUserId', 'schemaVersion', 'sessions']);
      // EVERY session becomes exact v4 bytes, including the untouched one —
      // whose revision and recency are preserved exactly as stored.
      for (const stored of Object.values<Record<string, unknown>>(written.sessions)) {
        expect(stored.schemaVersion, String(version)).toBe(5);
        expect(typeof stored.conditionalOrderFrontierUtcMs).toBe('number');
        expect(stored.protectionEvents).toEqual([]);
      }
      expect(written.sessions[other]).toMatchObject({ revision: 1, updatedAt: V1_UPDATED_AT, cursorUtcMs: T0, actions: [] });
    }
  });

  it('never reinterprets malformed legacy bytes as the current language', async () => {
    // A v2 record carrying a frontier is not v2, and a v3 record missing one is
    // not v3. Each version is judged only in its own exact language.
    for (const [version, session] of [
      [2, v2Session({ pendingOrderFrontierUtcMs: T0 })],
      [3, v2Session({ schemaVersion: 3 })],
      [3, { ...v2Session({ schemaVersion: 3 }), pendingOrderFrontierUtcMs: -1 }],
      [1, { ...legacyV1Session(), orderEvents: [] }],
    ] as const) {
      const h = setup();
      h.storage.values.set(h.key, envelope({ [SID]: session }, version));
      expect(await h.repository.listSessions(), JSON.stringify(session).slice(0, 40))
        .toMatchObject({ ok: false, code: 'corrupt' });
    }
  });

  it('fails a stale reader closed on future bytes rather than letting it clobber them', async () => {
    const h = setup();
    await h.repository.createSession(makeSession());
    const currentRaw = h.storage.values.get(h.key)!;
    // A bundle that predates v4 recognizes only its own versions, so the shared
    // storage key and Web Lock leave it able to see the newer language and stop.
    expect(JSON.parse(currentRaw).schemaVersion).toBe(5);
    const stale = createBacktestSessionRepository(h.scope, {
      runExclusive: async (_name, task) => task(),
    });
    // Same repository, but proving the reader's own contract: an unknown FUTURE
    // version is unsupported rather than corrupt, so nothing overwrites it.
    h.storage.values.set(h.key, envelope({}, 6));
    expect(await stale.listSessions()).toMatchObject({ ok: false, code: 'unsupported_schema' });
    expect(await stale.saveProgress(SID, 1, progress(), ISO)).toMatchObject({ ok: false, code: 'unsupported_schema' });
    expect(h.storage.values.get(h.key)).toBe(envelope({}, 6));
  });
});

/**
 * B2e-e — the repository REPLACE command.
 *
 * ONE lock, ONE verified write, ONE revision, and an exact-pair recovery
 * predicate that is decided before both frontier guards and the revision check.
 */
describe('B2e-e — repository replace command', () => {
  const OID_3 = '5e000000-0000-4000-8000-0000000000a7';
  const replacement = (overrides: Partial<PendingOrderReplacement> = {}): PendingOrderReplacement => ({
    orderId: OID, newOrderId: OID_2, price: 101.5,
    capturedReferencePrice: 100, ...overrides,
  });
  /** A stored working order whose frontier already equals the edit instant. */
  const readyToReplace = async (h: ReturnType<typeof setup>) => {
    await withWorkingOrder(h);
    return h;
  };

  it('enforces the full replacement matrix and invalid/equal commands write no bytes or revision', async () => {
    const matrix = [
      ['buy_limit', 99.75, 100.25],
      ['sell_limit', 100.25, 99.75],
      ['buy_stop', 100.25, 99.75],
      ['sell_stop', 99.75, 100.25],
    ] as const;
    for (const [type, validPrice, invalidPrice] of matrix) {
      const originalPrice = type === 'buy_limit' || type === 'sell_stop' ? 99.5 : 100.5;
      const valid = setup(); await valid.repository.createSession(makeSession());
      expect((await valid.repository.placePendingOrder(SID, 1, order({
        type, price: originalPrice, capturedReferencePrice: 100,
      }), progress(), ISO)).ok).toBe(true);
      expect((await valid.repository.replacePendingOrder(SID, 2, replacement({
        price: validPrice, capturedReferencePrice: 100,
      }), progress(), ISO)).ok).toBe(true);
      for (const price of [invalidPrice, 100]) {
        const h = setup(); await h.repository.createSession(makeSession());
        expect((await h.repository.placePendingOrder(SID, 1, order({
          type, price: originalPrice, capturedReferencePrice: 100,
        }), progress(), ISO)).ok).toBe(true);
        const beforeBytes = h.storage.values.get(h.key); const beforeWrites = h.storage.writes;
        expect(await h.repository.replacePendingOrder(SID, 2, replacement({
          price, capturedReferencePrice: 100,
        }), progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_order' });
        expect(h.storage.values.get(h.key), `${type} @ ${price}`).toBe(beforeBytes);
        expect(h.storage.writes).toBe(beforeWrites);
        expect(storedSession(h).revision).toBe(2);
      }
    }
  });

  it('writes the atomic pair once, burning exactly one revision', async () => {
    const h = await readyToReplace(setup());
    const before = h.storage.writes;
    const replaced = await h.repository.replacePendingOrder(SID, 2, replacement(),
      { cursorUtcMs: T0, displayTimeframe: '5m', speed: 2 }, '2026-08-14T12:07:00.000Z');
    expect(replaced.ok && replaced.value.revision).toBe(3);
    expect(h.storage.writes).toBe(before + 1);
    const stored = storedSession(h);
    expect(stored.orderEvents).toEqual([
      { kind: 'created', orderId: OID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2 },
      { kind: 'cancelled', orderId: OID, eventUtcMs: T0 },
      { kind: 'created', orderId: OID_2, eventUtcMs: T0, type: 'buy_stop', price: 101.5, quantity: 2 },
    ]);
    expect(stored.actions).toEqual([]);
    expect(stored).toMatchObject({ cursorUtcMs: T0, displayTimeframe: '5m', speed: 2, updatedAt: '2026-08-14T12:07:00.000Z' });
    expect(stored.schemaVersion).toBe(5);
    expect(validateBacktestSession(stored)).toBe(true);
  });

  it('preserves the type and quantity of each of the four order types', async () => {
    for (const type of ['buy_limit', 'sell_limit', 'buy_stop', 'sell_stop'] as const) {
      const h = setup();
      expect((await h.repository.createSession(makeSession())).ok).toBe(true);
      expect((await h.repository.placePendingOrder(SID, 1,
        order({ type, quantity: 5, price: type.endsWith('limit') ? 99.5 : 100.25 }), progress(), ISO)).ok).toBe(true);
      const price = type === 'buy_limit' || type === 'sell_stop' ? 99.25 : 101.5;
      expect((await h.repository.replacePendingOrder(
        SID, 2, replacement({ price }), progress(), ISO)).ok).toBe(true);
      expect(storedSession(h).orderEvents[2]).toMatchObject({ type, quantity: 5, price });
    }
  });

  it('rejects malformed identity, an off-tick or non-positive price, and an unchanged price', async () => {
    const h = await readyToReplace(setup());
    const before = h.storage.values.get(h.key)!;
    const writes = h.storage.writes;
    for (const candidate of [
      replacement({ orderId: 'nope' }), replacement({ newOrderId: 'nope' }),
      replacement({ newOrderId: OID }), replacement({ price: 101.1 }),
      replacement({ price: 0 }), replacement({ price: -101.5 }),
      // A "replacement" onto the price it already carries is not a command.
      replacement({ price: 100.25 }),
    ]) {
      expect(await h.repository.replacePendingOrder(SID, 2, candidate, progress(), ISO))
        .toMatchObject({ ok: false, code: 'invalid_order' });
    }
    expect(h.storage.values.get(h.key)).toBe(before);
    expect(h.storage.writes).toBe(writes);
  });

  it('never substitutes another order for an unknown or terminal target', async () => {
    const h = await readyToReplace(setup());
    // An unknown O1 is never redirected onto the order that IS working.
    expect(await h.repository.replacePendingOrder(SID, 2, replacement({ orderId: OID_3 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect((await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
    expect(await h.repository.replacePendingOrder(SID, 3, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
    expect(storedSession(h).orderEvents).toHaveLength(2);
  });

  it('reports not_found and stale_revision through the released codes', async () => {
    const h = setup();
    expect(await h.repository.replacePendingOrder(SID, 1, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'not_found' });
    await readyToReplace(h);
    expect(await h.repository.replacePendingOrder(SID, 9, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'stale_revision' });
  });

  /*
   * THE FRONTIER, BOTH WAYS. A replacement is a cancellation and a placement at
   * once, so it is the only command that can emit either code, and only
   * equality survives them.
   */
  it('refuses an edit instant BEHIND the certified frontier', async () => {
    const h = await readyToReplace(setup());
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 120_000)).ok).toBe(true);
    expect(await h.repository.replacePendingOrder(SID, 3, replacement(), progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'behind_frontier' });
    expect(storedSession(h).orderEvents).toHaveLength(1);
  });

  it('refuses an edit instant BEYOND the certified frontier', async () => {
    const h = await readyToReplace(setup());
    expect(storedSession(h).conditionalOrderFrontierUtcMs).toBe(T0);
    expect(await h.repository.replacePendingOrder(SID, 2, replacement(), progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'frontier_unresolved' });
    expect(storedSession(h).orderEvents).toHaveLength(1);
  });

  it('accepts exactly E === F once the frontier has been certified through it', async () => {
    const h = await readyToReplace(setup());
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 60_000)).ok).toBe(true);
    const replaced = await h.repository.replacePendingOrder(SID, 3, replacement(), progress(T0 + 60_000), ISO);
    expect(replaced.ok).toBe(true);
    expect(storedSession(h).orderEvents.slice(1).map((event) => event.eventUtcMs))
      .toEqual([T0 + 60_000, T0 + 60_000]);
  });

  it('never leaves a second working order behind', async () => {
    const h = await readyToReplace(setup());
    expect((await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO)).ok).toBe(true);
    expect(workingPendingOrders(storedSession(h)).map((working) => working.orderId)).toEqual([OID_2]);
    // And the freed slot is still not open to a THIRD order under the old id.
    expect(await h.repository.placePendingOrder(SID, 3, order({ orderId: OID_3 }), progress(), ISO))
      .toMatchObject({ ok: false, code: 'invalid_order' });
  });

  /*
   * EXACT REPLACEMENT RECOVERY. Ordering is load-bearing: it is decided AFTER
   * basic identity validity and BEFORE the frontier guards and the revision
   * check alike, because a write that landed but reported 'outcome_unknown' has
   * already advanced the revision and may have moved the frontier since.
   */
  it('recovers an outcome_unknown replacement that actually landed', async () => {
    const h = await readyToReplace(setup());
    const original = h.storage.getItem.bind(h.storage);
    let reads = 0;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.getItem = original;
    expect(storedSession(h).revision).toBe(3);
    const writes = h.storage.writes;

    // The IDENTICAL command, carrying the SAME O2 uuid, recognizes its own pair.
    const retry = await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO);
    expect(retry).toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
    expect(storedSession(h).revision).toBe(3);
    expect(storedSession(h).orderEvents).toHaveLength(3);
  });

  it('does not classify a landed replacement as exact recovery under divergent invalid reference evidence', async () => {
    const h = await readyToReplace(setup());
    const command = replacement({ price: 101.5, capturedReferencePrice: 100 });
    expect((await h.repository.replacePendingOrder(SID, 2, command, progress(), ISO)).ok).toBe(true);
    const bytes = h.storage.values.get(h.key); const writes = h.storage.writes;
    expect(await h.repository.replacePendingOrder(SID, 2, {
      ...command, capturedReferencePrice: 102,
    }, progress(), ISO)).toMatchObject({ ok: false, code: 'invalid_order' });
    expect(h.storage.values.get(h.key)).toBe(bytes);
    expect(h.storage.writes).toBe(writes);
    expect(JSON.parse(bytes!).sessions[SID].orderEvents[2]).not.toHaveProperty('capturedReferencePrice');
  });

  it('recovers BEFORE the revision check and BEFORE both frontier guards', async () => {
    const h = await readyToReplace(setup());
    expect((await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO)).ok).toBe(true);
    // The frontier has since moved far past the edit instant, and the caller
    // still holds the stale revision it wrote with. Neither may reject its own
    // landed pair.
    expect((await h.repository.advanceConditionalOrderFrontier(SID, 3, T0 + 600_000)).ok).toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
  });

  it('still recognizes the landed pair after O2 has itself become terminal', async () => {
    const h = await readyToReplace(setup());
    expect((await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO)).ok).toBe(true);
    // O2 cancelled afterwards. That is LATER history and cannot unmake the pair.
    expect((await h.repository.cancelPendingOrder(SID, 3, OID_2, progress(), ISO)).ok).toBe(true);
    const writes = h.storage.writes;
    expect(await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
  });

  it('reports id_collision for OUR uuid under terms we did not command', async () => {
    /*
     * Four near-misses, each differing from the landed pair in exactly one of
     * the five proven facts, plus one where the pair is absent entirely. None
     * may be reported as this caller's success.
     */
    const divergent: Array<[string, () => Promise<ReturnType<typeof setup>>, PendingOrderReplacement, ReturnType<typeof progress>]> = [
      ['a different O2 price', async () => {
        const h = await readyToReplace(setup());
        expect((await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO)).ok).toBe(true);
        return h;
      }, replacement({ price: 102.75 }), progress()],
      ['a different edit instant', async () => {
        const h = await readyToReplace(setup());
        expect((await h.repository.advanceConditionalOrderFrontier(SID, 2, T0 + 60_000)).ok).toBe(true);
        expect((await h.repository.replacePendingOrder(SID, 3, replacement(), progress(T0 + 60_000), ISO)).ok).toBe(true);
        return h;
      }, replacement(), progress(T0 + 120_000)],
      ['our uuid used by an unrelated placement', async () => {
        const h = await readyToReplace(setup());
        expect((await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
        // O2's id exists, but O1's terminal is a plain cancel that no
        // replacement produced: quantity diverges from O1's stored terms.
        expect((await h.repository.placePendingOrder(SID, 3,
          order({ orderId: OID_2, price: 101.5, quantity: 9 }), progress(), ISO)).ok).toBe(true);
        return h;
      }, replacement(), progress()],
    ];
    for (const [, build, command, at] of divergent) {
      const h = await build();
      const writes = h.storage.writes;
      expect(await h.repository.replacePendingOrder(SID, 99, command, at, ISO))
        .toMatchObject({ ok: false, code: 'id_collision' });
      expect(h.storage.writes).toBe(writes);
    }
  });

  it('touches no bytes when the read or the parse fails', async () => {
    const h = await readyToReplace(setup());
    h.storage.failRead = true;
    expect(await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'read_failed' });
    h.storage.failRead = false;
    h.storage.values.set(h.key, '{ not json');
    expect(await h.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'corrupt' });
  });

  it('reports a failed verification and a dropped write truthfully', async () => {
    const dropped = await readyToReplace(setup());
    dropped.storage.dropWrite = true;
    expect(await dropped.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'verification_failed' });
    const quota = await readyToReplace(setup());
    quota.storage.failWrite = new Error('nope');
    expect(await quota.repository.replacePendingOrder(SID, 2, replacement(), progress(), ISO))
      .toMatchObject({ ok: false, code: 'write_failed' });
  });
});

const MANUAL_EXIT_ID = 'a3000000-0000-4000-8000-000000000001';
const SCALE_ID = 'a3000000-0000-4000-8000-000000000002';
const withManualProtection = async (h: ReturnType<typeof setup>, pair = false) => {
  await h.repository.createSession(makeSession());
  await h.repository.appendAction(SID, 1, action({ quantity: 2 }), progress(), ISO);
  await h.repository.createProtectiveOrder(SID, 2, protectiveCreation(), progress(), ISO);
  if (pair) await h.repository.createProtectiveOrder(SID, 3, protectiveCreation({
    protectiveOrderId: PROTECTIVE_ID_2, type: 'take_profit', price: 100.25,
  }), progress(), ISO);
  return h;
};
const manualCertification = async (
  before: BacktestSession, fromUtcMs: number, throughUtcMs: number,
): Promise<ManualExitNoTriggerCertification> => {
  const result = await scanProtectiveOrdersForward({
    async getLocalAvailability() {
      return { available: true as const, observedFirstUtcMs: 0,
        observedLastUtcMs: throughUtcMs, observedDays: [utcDayOf(throughUtcMs)] };
    },
    async readBars() {
      return { ok: true as const, bars: [], returnedFirstUtcMs: null, returnedLastUtcMs: null };
    },
  }, { session: before, previousCursorUtcMs: fromUtcMs, targetCursorUtcMs: throughUtcMs });
  if (result.kind !== 'no_trigger' || result.certification === undefined) {
    throw new Error('test certification failed');
  }
  return result.certification;
};
const certifiedManualCommand = async (
  before: BacktestSession, decisionUtcMs: number, exitQuantity: number,
  overrides: Partial<CertifiedManualExitRequest> = {},
): Promise<CertifiedManualExitRequest> => {
  const certification = decisionUtcMs > before.conditionalOrderFrontierUtcMs
    ? await manualCertification(before, before.conditionalOrderFrontierUtcMs, decisionUtcMs) : null;
  return {
  actionId: MANUAL_EXIT_ID, expectedTradeId: TID, expectedSide: 'long',
  expectedRemainingQuantity: 2, exitQuantity, decisionUtcMs,
  fill: { decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000,
    sourceBarCloseUtcMs: decisionUtcMs, price: 101, basis: 'revealed_1m_close' },
  clientCreatedAt: ISO, displayTimeframe: '5m', speed: 2,
  expectedProtectionEventCount: before.protectionEvents.length,
  expectedWorkingProtectiveOrderIds: before.protectionEvents
    .filter((event) => event.kind === 'CREATED').map((event) => event.protectiveOrderId),
  certification,
  ...overrides,
  };
};

describe('B2e-f3a.3 durable certified manual Exit repository', () => {
  it('requires an authentic resolver capability for E > F and performs no repository market-data scan', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const E = T0 + 60_000;
    const absent = await certifiedManualCommand(before, E, 1, { certification: null });
    const forged = await certifiedManualCommand(before, E, 1, {
      certification: {} as ManualExitNoTriggerCertification,
    });
    expect(await h.repository.certifiedManualExit(SID, before.revision, absent, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
    expect(await h.repository.certifiedManualExit(SID, before.revision, forged, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
    expect(repositorySource).not.toMatch(/HistoricalBarReader|getLocalAvailability|readBars/);
  });

  it('rejects capability from another session, wrong target E, and wrong scan floor F', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const E = T0 + 60_000;
    const otherSession: BacktestSession = {
      ...before, sessionId: OTHER,
      actions: before.actions.map((candidate) => ({ ...candidate, sessionId: OTHER })),
    };
    expect(validateBacktestSession(otherSession)).toBe(true);
    const other = await certifiedManualCommand(otherSession, E, 1);
    expect(await h.repository.certifiedManualExit(SID, before.revision, other, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });

    const valid = await certifiedManualCommand(before, E, 1);
    const wrongTarget = { ...valid, decisionUtcMs: E + 60_000,
      fill: { ...valid.fill, decisionUtcMs: E + 60_000, sourceBarStartUtcMs: E,
        sourceBarCloseUtcMs: E + 60_000 } };
    expect(await h.repository.certifiedManualExit(SID, before.revision, wrongTarget, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });

    const wrongFloor = { ...valid,
      certification: await manualCertification(before, before.conditionalOrderFrontierUtcMs + 1, E) };
    expect(await h.repository.certifiedManualExit(SID, before.revision, wrongFloor, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
  });

  it('rejects same-revision fabricated relevant protection state, not merely revision drift', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const E = T0 + 60_000;
    const command = await certifiedManualCommand(before, E, 1);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    envelope.sessions[SID].protectionEvents[0].price = 99.5;
    h.storage.values.set(h.key, JSON.stringify(envelope));
    expect(storedSession(h).revision).toBe(before.revision);
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
  });

  it.each([false, true])('blocks generic Exit and Scale-In against fresh protection (pair=%s)', async (pair) => {
    const h = await withManualProtection(setup(), pair);
    const revision = storedSession(h).revision;
    const genericExit = {
      actionVersion: 1 as const, actionId: MANUAL_EXIT_ID, tradeId: TID, sessionId: SID,
      sequence: 2, kind: 'exit' as const, quantity: 1,
      fill: { decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0,
        sourceBarCloseUtcMs: T0 + 60_000, price: 101, basis: 'revealed_1m_close' as const },
      clientCreatedAt: ISO,
    };
    expect(await h.repository.appendAction(SID, revision, genericExit, progress(T0 + 60_000), ISO))
      .toMatchObject({ ok: false, code: 'protective_certification_required' });
    expect(await h.repository.appendAction(
      SID, revision, action({ actionId: SCALE_ID, sequence: 2 }), progress(), ISO,
    )).toMatchObject({ ok: false, code: 'protection_working' });
  });

  it('uses fresh locked truth so a stale no-protection Scale-In cannot bypass the gate', async () => {
    const h = await withOpenTrade(setup());
    const staleScale = action({ actionId: SCALE_ID, sequence: 2 });
    await h.repository.createProtectiveOrder(SID, 2, protectiveCreation(), progress(), ISO);
    expect(await h.repository.appendAction(SID, 3, staleScale, progress(), ISO))
      .toMatchObject({ ok: false, code: 'protection_working' });
  });

  it.each([
    ['E < F', T0 + 180_000, T0 + 60_000], ['E == F', T0 + 60_000, T0 + 60_000],
    ['E > F', T0, T0 + 60_000],
  ] as const)('partial %s writes once, preserves protection and applies max(F,E)', async (_label, frontier, E) => {
    const h = await withManualProtection(setup());
    if (frontier > T0) await h.repository.advanceConditionalOrderFrontier(SID, 3, frontier);
    const before = storedSession(h); const writes = h.storage.writes;
    expect(await h.repository.certifiedManualExit(
      SID, before.revision, await certifiedManualCommand(before, E, 1), ISO,
    )).toMatchObject({ ok: true, value: { revision: before.revision + 1, cursorUtcMs: E,
      conditionalOrderFrontierUtcMs: Math.max(frontier, E) } });
    expect(h.storage.writes).toBe(writes + 1);
    expect(storedSession(h).protectionEvents).toEqual(before.protectionEvents);
  });

  it('full Exit writes the action and canonical two-leg cancellation batch once', async () => {
    const h = await withManualProtection(setup(), true);
    const before = storedSession(h); const E = T0 + 60_000; const writes = h.storage.writes;
    expect(await h.repository.certifiedManualExit(
      SID, before.revision, await certifiedManualCommand(before, E, 2), ISO,
    )).toMatchObject({ ok: true });
    const after = storedSession(h);
    expect(h.storage.writes).toBe(writes + 1);
    expect(after.protectionEvents.slice(-2)).toEqual([
      { kind: 'CANCELLED', protectiveOrderId: PROTECTIVE_ID, eventUtcMs: E },
      { kind: 'CANCELLED', protectiveOrderId: PROTECTIVE_ID_2, eventUtcMs: E },
    ]);
    expect(projectBacktestSession(after, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
  });

  it('rejects changed fresh frontier, working set, quantity, side and stale certification', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const stale = await certifiedManualCommand(before, T0 + 60_000, 1);
    await h.repository.advanceConditionalOrderFrontier(SID, before.revision, T0 + 30_000);
    const current = storedSession(h);
    expect(await h.repository.certifiedManualExit(SID, current.revision, stale, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
    for (const overrides of [{ expectedRemainingQuantity: 1 }, { expectedSide: 'short' as const },
      { expectedWorkingProtectiveOrderIds: [PROTECTIVE_ID_2] }]) {
      expect(await h.repository.certifiedManualExit(SID, current.revision,
        await certifiedManualCommand(current, T0 + 90_000, 1, overrides), ISO))
        .toMatchObject({ ok: false, code: 'invalid_protection' });
    }
  });

  it('uses fresh frontier races monotonically: below E invalidates, at/above E supersedes capability', async () => {
    const below = await withManualProtection(setup());
    const beforeBelow = storedSession(below); const E = T0 + 60_000;
    const stale = await certifiedManualCommand(beforeBelow, E, 1);
    await below.repository.advanceConditionalOrderFrontier(SID, beforeBelow.revision, T0 + 30_000);
    const freshBelow = storedSession(below);
    expect(await below.repository.certifiedManualExit(SID, freshBelow.revision, stale, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });

    const covered = await withManualProtection(setup());
    const beforeCovered = storedSession(covered);
    await covered.repository.advanceConditionalOrderFrontier(SID, beforeCovered.revision, E);
    const freshCovered = storedSession(covered);
    const noCapability = await certifiedManualCommand(freshCovered, E, 1, { certification: null });
    const result = await covered.repository.certifiedManualExit(SID, freshCovered.revision, noCapability, ISO);
    expect(result).toMatchObject({ ok: true, value: { conditionalOrderFrontierUtcMs: E } });
    expect(storedSession(covered).conditionalOrderFrontierUtcMs).toBe(E);
  });

  it('rejects stale revision before capability reclassification and old capability after a successful mutation', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const E = T0 + 60_000;
    const command = await certifiedManualCommand(before, E, 1);
    await h.repository.advanceConditionalOrderFrontier(SID, before.revision, T0 + 1);
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: false, code: 'stale_revision' });

    const applied = await withManualProtection(setup());
    const appliedBefore = storedSession(applied);
    const first = await certifiedManualCommand(appliedBefore, E, 1);
    expect((await applied.repository.certifiedManualExit(SID, appliedBefore.revision, first, ISO)).ok).toBe(true);
    const after = storedSession(applied);
    const later = E + 60_000;
    const reused = { ...first, actionId: 'a3000000-0000-4000-8000-000000000099',
      expectedRemainingQuantity: 1, decisionUtcMs: later,
      fill: { ...first.fill, decisionUtcMs: later, sourceBarStartUtcMs: E, sourceBarCloseUtcMs: later } };
    expect(await applied.repository.certifiedManualExit(SID, after.revision, reused, ISO))
      .toMatchObject({ ok: false, code: 'invalid_protection' });
  });

  it('recovers partial after later cursor/frontier/protective history and writes no duplicate', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const E = T0 + 60_000;
    const command = await certifiedManualCommand(before, E, 1);
    expect((await h.repository.certifiedManualExit(SID, before.revision, command, ISO)).ok).toBe(true);
    await h.repository.advanceConditionalOrderFrontier(SID, before.revision + 1, T0 + 180_000);
    await h.repository.saveProgress(SID, before.revision + 2, progress(T0 + 120_000), ISO);
    await h.repository.cancelProtectiveOrder(SID, before.revision + 3,
      protectiveCancellation(), progress(T0 + 120_000), ISO);
    const writes = h.storage.writes;
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
  });

  it('recovers full after frontier advance/completion and preserves exact batch proof', async () => {
    const h = await withManualProtection(setup(), true);
    const before = storedSession(h); const E = T0 + 60_000;
    const command = await certifiedManualCommand(before, E, 2);
    expect((await h.repository.certifiedManualExit(SID, before.revision, command, ISO)).ok).toBe(true);
    await h.repository.advanceConditionalOrderFrontier(SID, before.revision + 1, T0 + 180_000);
    await h.repository.completeSession(SID, before.revision + 2, progress(E), ISO);
    const writes = h.storage.writes;
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(h.storage.writes).toBe(writes);
  });

  it('recovers landed outcome_unknown and rejects divergent stable identity', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const command = await certifiedManualCommand(before, T0 + 60_000, 1);
    const original = h.storage.getItem.bind(h.storage); let reads = 0;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.getItem = original; const writes = h.storage.writes;
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(await h.repository.certifiedManualExit(SID, before.revision,
      { ...command, certification: {} as ManualExitNoTriggerCertification }, ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(await h.repository.certifiedManualExit(SID, before.revision,
      { ...command, certification: null }, ISO))
      .toMatchObject({ ok: true, idempotent: true });
    expect(await h.repository.certifiedManualExit(SID, before.revision,
      { ...command, exitQuantity: 2 }, ISO)).toMatchObject({ ok: false, code: 'id_collision' });
    expect(h.storage.writes).toBe(writes);
  });

  it('retries outcome_unknown that did not land as one real compound write', async () => {
    const h = await withManualProtection(setup());
    const before = storedSession(h); const command = await certifiedManualCommand(before, T0 + 60_000, 1);
    const original = h.storage.getItem.bind(h.storage); let reads = 0;
    h.storage.dropWrite = true;
    h.storage.getItem = (key: string) => { reads += 1; if (reads === 2) throw new Error('read'); return original(key); };
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: false, code: 'outcome_unknown' });
    h.storage.dropWrite = false; h.storage.getItem = original;
    const writes = h.storage.writes;
    expect(await h.repository.certifiedManualExit(SID, before.revision, command, ISO))
      .toMatchObject({ ok: true });
    expect(h.storage.writes).toBe(writes + 1);
  });
});

// ─── Gate A — Replay v5 forward-only persistence / roll-forward recovery ───

/**
 * released-v1.10 characterization
 *
 * This deliberately small harness is derived from released v1.10.0 commit
 * 875a4729c991f5a156893ba5de621c1cdfd6bd8c. It preserves that bundle's
 * parse-before-write ordering, exact schema-1 capability gate, shared key and
 * shared lock. It is intentionally not implemented with the current decoder
 * and does not copy the old repository, hook, or UI subsystem.
 */
const releasedV110ProgressWriter = (
  storage: Pick<RawStorage, 'getItem' | 'setItem'>,
  key: string,
  ownerUserId: string,
  sessionId: string,
  expectedRevision: number,
  nextCursorUtcMs: number,
): { ok: true } | { ok: false; code: 'corrupt' | 'unsupported_schema' | 'owner_mismatch' | 'stale_revision' } => {
  const raw = storage.getItem(key);
  if (raw === null) return { ok: false, code: 'corrupt' };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, code: 'corrupt' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, code: 'corrupt' };
  const envelope = parsed as { schemaVersion?: unknown; ownerUserId?: unknown; sessions?: unknown };
  if (envelope.schemaVersion !== 1) return { ok: false, code: 'unsupported_schema' };
  if (envelope.ownerUserId !== ownerUserId) return { ok: false, code: 'owner_mismatch' };
  if (!envelope.sessions || typeof envelope.sessions !== 'object' || Array.isArray(envelope.sessions)) {
    return { ok: false, code: 'corrupt' };
  }
  const sessions = envelope.sessions as Record<string, Record<string, unknown>>;
  const session = sessions[sessionId];
  if (!session || session.schemaVersion !== 1 || session.sessionId !== sessionId) return { ok: false, code: 'corrupt' };
  if (session.revision !== expectedRevision) return { ok: false, code: 'stale_revision' };
  sessions[sessionId] = {
    ...session,
    cursorUtcMs: nextCursorUtcMs,
    displayTimeframe: '5m',
    speed: 2,
    updatedAt: '2026-08-14T12:10:00.000Z',
    revision: expectedRevision + 1,
  };
  storage.setItem(key, JSON.stringify(envelope));
  return { ok: true };
};

const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

const serializedExclusiveLock = () => {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(_name: string, task: () => Promise<T>): Promise<T> => {
    const predecessor = tail;
    const release = gate();
    tail = release.promise;
    await predecessor;
    try { return await task(); } finally { release.resolve(); }
  };
};

const gateAVersionSession = (version: 1 | 2 | 3 | 4 | 5) => {
  if (version === 1) return f1V1Session({ cursorUtcMs: T0, revision: 1 });
  if (version === 2) return f1V2Session({ cursorUtcMs: T0, revision: 1 });
  if (version === 3) return f1V3Session({ cursorUtcMs: T0, pendingOrderFrontierUtcMs: T0, revision: 1 });
  return { ...f1V4Session({ cursorUtcMs: T0, conditionalOrderFrontierUtcMs: T0, revision: 1 }), schemaVersion: version };
};

const installGateAEnvelope = (h: ReturnType<typeof setup>, version: 1 | 2 | 3 | 4 | 5) => {
  const raw = f1Envelope(version, gateAVersionSession(version));
  h.storage.values.set(h.key, raw);
  return raw;
};

const createRichGateALegacy = async () => {
  const h = setup();
  expect((await h.repository.createSession(makeSession())).ok).toBe(true);
  expect((await h.repository.createSession({
    ...makeSession(), sessionId: OTHER_SID,
    series: { ...makeSession().series, root: 'ES' },
  })).ok).toBe(true);
  expect((await h.repository.placePendingOrder(SID, 1, order(), progress(), ISO)).ok).toBe(true);
  expect((await h.repository.cancelPendingOrder(SID, 2, OID, progress(), ISO)).ok).toBe(true);
  expect((await h.repository.appendAction(SID, 3, action(), progress(), ISO)).ok).toBe(true);
  expect((await h.repository.createProtectiveOrder(SID, 4, protectiveCreation(), progress(), ISO)).ok).toBe(true);
  expect((await h.repository.advanceConditionalOrderFrontier(SID, 5, T0 + 60_000)).ok).toBe(true);
  const current = JSON.parse(h.storage.values.get(h.key)!) as {
    schemaVersion: number; ownerUserId: string; sessions: Record<string, Record<string, unknown>>;
  };
  const legacy: {
    schemaVersion: number; ownerUserId: string; sessions: Record<string, Record<string, unknown>>;
  } = {
    ...current,
    schemaVersion: 4,
    sessions: Object.fromEntries(Object.entries(current.sessions).map(([id, value]) => [id, { ...value, schemaVersion: 4 }])),
  };
  const raw = JSON.stringify(legacy);
  h.storage.values.set(h.key, raw);
  h.storage.writes = 0;
  return { h, raw, legacy };
};

describe('Gate A — Replay v5 forward-only persistence and roll-forward recovery', () => {
  it('Gate A 01 — released-v1.10 characterization accepts the frozen source-proven v1 envelope fixture', () => {
    const h = setup();
    const raw = installGateAEnvelope(h, 1);
    expect(raw).toBe(JSON.stringify({
      schemaVersion: 1, ownerUserId: OWNER, sessions: { [SID]: gateAVersionSession(1) },
    }));
    expect(releasedV110ProgressWriter(h.storage, h.key, OWNER, SID, 1, T0 + 60_000)).toEqual({ ok: true });
    expect(h.storage.writes).toBe(1);
    expect(JSON.parse(h.storage.values.get(h.key)!)).toMatchObject({
      schemaVersion: 1,
      sessions: { [SID]: { schemaVersion: 1, revision: 2, cursorUtcMs: T0 + 60_000 } },
    });
  });

  it('Gate A 02 — directly decodes v1, v2, v3, v4 and v5 into canonical v5 sessions', async () => {
    for (const version of [1, 2, 3, 4, 5] as const) {
      const h = setup(); installGateAEnvelope(h, version);
      const result = await h.repository.listSessions();
      expect(result.ok && result.value[0], `v${version}`).toMatchObject({ schemaVersion: 5, sessionId: SID });
    }
  });

  it('Gate A 03 — ordinary compatible reads of every supported version perform zero writes and preserve exact bytes', async () => {
    for (const version of [1, 2, 3, 4, 5] as const) {
      const h = setup(); const raw = installGateAEnvelope(h, version);
      expect((await h.repository.listSessions()).ok, `v${version}`).toBe(true);
      expect(h.storage.writes, `v${version}`).toBe(0);
      expect(h.storage.values.get(h.key), `v${version}`).toBe(raw);
    }
  });

  it('Gate A 04 — the first real v1 mutation performs exactly one complete schema-v5 owner-envelope write', async () => {
    const h = setup(); installGateAEnvelope(h, 1);
    expect((await h.repository.saveProgress(SID, 1, progress(T0 + 60_000), ISO)).ok).toBe(true);
    const envelope = JSON.parse(h.storage.values.get(h.key)!);
    expect(h.storage.writes).toBe(1);
    expect(envelope).toMatchObject({
      schemaVersion: 5, ownerUserId: OWNER,
      sessions: { [SID]: { schemaVersion: 5, revision: 2 } },
    });
    expect(Object.keys(envelope).sort()).toEqual(['ownerUserId', 'schemaVersion', 'sessions']);
  });

  it('Gate A 05 — every untouched session survives a legacy-to-v5 owner-envelope mutation exactly', async () => {
    const { h, legacy } = await createRichGateALegacy();
    const untouched = structuredClone(legacy.sessions[OTHER_SID]);
    expect((await h.repository.saveProgress(SID, 6, progress(T0 + 60_000), ISO)).ok).toBe(true);
    const written = JSON.parse(h.storage.values.get(h.key)!);
    expect(written.sessions[OTHER_SID]).toEqual({ ...untouched, schemaVersion: 5 });
  });

  it('Gate A 06 — pending-order history survives legacy-to-v5 mutation and fresh reload exactly', async () => {
    const { h, legacy } = await createRichGateALegacy();
    const pending = structuredClone(legacy.sessions[SID].orderEvents);
    expect(pending).toEqual([
      { kind: 'created', orderId: OID, eventUtcMs: T0, type: 'buy_stop', price: 100.25, quantity: 2 },
      { kind: 'cancelled', orderId: OID, eventUtcMs: T0 },
    ]);
    expect((await h.repository.saveProgress(SID, 6, progress(T0 + 60_000), ISO)).ok).toBe(true);
    const reload = createBacktestSessionRepository(h.scope, { runExclusive: immediate });
    const listed = await reload.listSessions();
    expect(listed.ok && listed.value.find((item) => item.sessionId === SID)?.orderEvents).toEqual(pending);
  });

  it('Gate A 07 — protective-order history survives legacy-to-v5 mutation and fresh reload exactly', async () => {
    const { h, legacy } = await createRichGateALegacy();
    const protection = structuredClone(legacy.sessions[SID].protectionEvents);
    expect(protection).toEqual([{
      kind: 'CREATED', protectiveOrderId: PROTECTIVE_ID, tradeId: TID,
      eventUtcMs: T0, type: 'stop_loss', price: 99.75, capturedReferencePrice: 100.13,
    }]);
    expect((await h.repository.saveProgress(SID, 6, progress(T0 + 60_000), ISO)).ok).toBe(true);
    const listed = await createBacktestSessionRepository(h.scope, { runExclusive: immediate }).listSessions();
    expect(listed.ok && listed.value.find((item) => item.sessionId === SID)?.protectionEvents).toEqual(protection);
  });

  it('Gate A 08 — conditionalOrderFrontierUtcMs survives without loss or regression', async () => {
    const { h } = await createRichGateALegacy();
    expect((await h.repository.saveProgress(SID, 6, progress(T0 + 120_000), ISO)).ok).toBe(true);
    const stored = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
    expect(stored.conditionalOrderFrontierUtcMs).toBe(T0 + 60_000);
    expect(stored.conditionalOrderFrontierUtcMs).toBeGreaterThanOrEqual(T0 + 60_000);
  });

  it('Gate A 09 — released-v1.10 characterization rejects valid v5 before any write and preserves exact bytes', () => {
    const h = setup(); const raw = installGateAEnvelope(h, 5);
    expect(releasedV110ProgressWriter(h.storage, h.key, OWNER, SID, 1, T0 + 60_000))
      .toEqual({ ok: false, code: 'unsupported_schema' });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('Gate A 10 — old-writer-first lock ordering preserves its landed v1 mutation after the current writer re-reads', async () => {
    const h = setup(); installGateAEnvelope(h, 1);
    const lock = serializedExclusiveLock(); const entered = gate(); const releaseOld = gate();
    const old = lock(BACKTEST_SESSIONS_LOCK_NAME, async () => {
      entered.resolve(); await releaseOld.promise;
      return releasedV110ProgressWriter(h.storage, h.key, OWNER, SID, 1, T0 + 60_000);
    });
    await entered.promise;
    const currentRepository = createBacktestSessionRepository(h.scope, { runExclusive: lock });
    const current = currentRepository.advanceConditionalOrderFrontier(SID, 2, T0 + 120_000);
    releaseOld.resolve();
    expect(await old).toEqual({ ok: true });
    expect(await current).toMatchObject({ ok: true });
    const final = JSON.parse(h.storage.values.get(h.key)!).sessions[SID];
    expect(final).toMatchObject({
      schemaVersion: 5, revision: 3, cursorUtcMs: T0 + 60_000,
      displayTimeframe: '5m', speed: 2, conditionalOrderFrontierUtcMs: T0 + 120_000,
    });
  });

  it('Gate A 11 — v5-writer-first lock ordering makes the old writer fail closed with zero follow-up write', async () => {
    const h = setup(); installGateAEnvelope(h, 1);
    const lock = serializedExclusiveLock(); const entered = gate(); const releaseCurrent = gate();
    const currentRepository = createBacktestSessionRepository(h.scope, { runExclusive: async (name, task) => lock(name, async () => {
      entered.resolve(); await releaseCurrent.promise; return task();
    }) });
    const current = currentRepository.saveProgress(SID, 1, progress(T0 + 60_000), ISO);
    await entered.promise;
    const old = lock(BACKTEST_SESSIONS_LOCK_NAME, async () =>
      releasedV110ProgressWriter(h.storage, h.key, OWNER, SID, 2, T0 + 120_000));
    releaseCurrent.resolve();
    expect(await current).toMatchObject({ ok: true });
    expect(await old).toEqual({ ok: false, code: 'unsupported_schema' });
    const finalRaw = h.storage.values.get(h.key)!;
    expect(h.storage.writes).toBe(1);
    expect(JSON.parse(finalRaw)).toMatchObject({ schemaVersion: 5, sessions: { [SID]: { revision: 2 } } });
  });

  it('Gate A 12 — unsupported schema, corrupt storage and owner mismatch preserve bytes and perform zero writes', async () => {
    for (const [raw, code] of [
      [JSON.stringify({ schemaVersion: 6, ownerUserId: OWNER, sessions: {} }), 'unsupported_schema'],
      ['{not-json', 'corrupt'],
      [JSON.stringify({ schemaVersion: 5, ownerUserId: OTHER, sessions: {} }), 'owner_mismatch'],
    ] as const) {
      const h = setup(); h.storage.values.set(h.key, raw);
      expect(await h.repository.listSessions()).toMatchObject({ ok: false, code });
      expect(await h.repository.saveProgress(SID, 1, progress(), ISO)).toMatchObject({ ok: false, code });
      expect(h.storage.writes).toBe(0);
      expect(h.storage.values.get(h.key)).toBe(raw);
    }
  });

  it('Gate A 14 — a current compatible reader hydrates valid v5 with zero mutation', async () => {
    const h = setup(); const raw = installGateAEnvelope(h, 5);
    const listed = await h.repository.listSessions();
    expect(listed).toMatchObject({ ok: true, value: [{ schemaVersion: 5, sessionId: SID }] });
    expect(h.storage.writes).toBe(0);
    expect(h.storage.values.get(h.key)).toBe(raw);
  });

  it('Gate A 15 — fresh repository reload preserves actions, histories, frontier, revisions and identities', async () => {
    const { h, legacy } = await createRichGateALegacy();
    expect((await h.repository.saveProgress(SID, 6, progress(T0 + 60_000), ISO)).ok).toBe(true);
    const listed = await createBacktestSessionRepository(h.scope, { runExclusive: immediate }).listSessions();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const reloaded = listed.value.find((item) => item.sessionId === SID)!;
    expect(reloaded).toMatchObject({
      schemaVersion: 5, sessionId: SID, revision: 7,
      conditionalOrderFrontierUtcMs: T0 + 60_000,
    });
    expect(reloaded.actions).toEqual(legacy.sessions[SID].actions);
    expect(reloaded.orderEvents).toEqual(legacy.sessions[SID].orderEvents);
    expect(reloaded.protectionEvents).toEqual(legacy.sessions[SID].protectionEvents);
    expect(reloaded.actions[0]).toMatchObject({ actionId: AID, tradeId: TID, sessionId: SID });
  });

  it('Gate A 17 — owner, session and series isolation survive legacy-to-v5 mutation and reload', async () => {
    const { h, legacy } = await createRichGateALegacy();
    const otherScope = createUserStorageScope(OTHER, h.storage);
    const otherKey = otherScope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);
    const otherRaw = JSON.stringify({ schemaVersion: 5, ownerUserId: OTHER, sessions: {} });
    h.storage.values.set(otherKey, otherRaw);
    expect((await h.repository.saveProgress(SID, 6, progress(T0 + 60_000), ISO)).ok).toBe(true);
    const listed = await createBacktestSessionRepository(h.scope, { runExclusive: immediate }).listSessions();
    expect(listed.ok && listed.value.map((item) => item.sessionId).sort()).toEqual([OTHER_SID, SID].sort());
    expect(listed.ok && listed.value.find((item) => item.sessionId === OTHER_SID)?.series)
      .toEqual(legacy.sessions[OTHER_SID].series);
    expect(h.storage.values.get(otherKey)).toBe(otherRaw);
    expect(JSON.parse(h.storage.values.get(h.key)!).ownerUserId).toBe(OWNER);
  });

  it('Gate A 18 — the Replay storage key remains the exact released cross-bundle literal', () => {
    expect(BACKTEST_SESSIONS_STORAGE_KEY).toBe('fxj_v4_backtest_sessions');
  });

  it('Gate A 19 — the shared Web Lock remains the exact released cross-bundle literal and is exercised', async () => {
    const h = setup(); const observed: string[] = [];
    const repository = createBacktestSessionRepository(h.scope, {
      runExclusive: async (name, task) => { observed.push(name); return task(); },
    });
    expect((await repository.createSession(makeSession())).ok).toBe(true);
    expect(BACKTEST_SESSIONS_LOCK_NAME).toBe('trading-journal-ai-backtest-sessions:mutation:v1');
    expect(observed).toEqual(['trading-journal-ai-backtest-sessions:mutation:v1']);
  });

  it('Gate A 20 — a real post-v5-hydration mutation stays v5 and preserves all durable history and frontier', async () => {
    const { h } = await createRichGateALegacy();
    expect((await h.repository.saveProgress(SID, 6, progress(T0 + 60_000), ISO)).ok).toBe(true);
    const beforeRaw = h.storage.values.get(h.key)!;
    const before = JSON.parse(beforeRaw).sessions[SID];
    expect((await h.repository.saveProgress(SID, 7, progress(T0 + 120_000), '2026-08-14T12:12:00.000Z')).ok).toBe(true);
    const afterEnvelope = JSON.parse(h.storage.values.get(h.key)!);
    const after = afterEnvelope.sessions[SID];
    expect(afterEnvelope.schemaVersion).toBe(5);
    expect(after).toMatchObject({ schemaVersion: 5, revision: 8, conditionalOrderFrontierUtcMs: T0 + 60_000 });
    expect(after.actions).toEqual(before.actions);
    expect(after.orderEvents).toEqual(before.orderEvents);
    expect(after.protectionEvents).toEqual(before.protectionEvents);
    expect(after).not.toHaveProperty('pendingOrderFrontierUtcMs');
  });
});
