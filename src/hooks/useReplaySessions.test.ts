import React, { act, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import replaySessionsSource from './useReplaySessions.ts?raw';

describe('Auto-Bracket controller seam', () => {
  it('provides a distinct protected-entry controller and atomic repository call', () => {
    expect(replaySessionsSource).toMatch(/enterWithProtection\s*=\s*useCallback/);
    expect(replaySessionsSource).toMatch(/repository\.enterMarketWithProtection/);
  });
});

describe('Auto-Bracket protected-entry controller', () => {
  it('publishes one complete Entry + SL + TP result through only the dedicated command', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    await act(async () => { await h.state().enterWithProtection('long', 2, null, 4, 8); });
    const active = h.state().activeSession!;
    expect(active.actions).toHaveLength(1);
    expect(active.protectionEvents.map((event) => event.kind)).toEqual(['CREATED', 'CREATED']);
    expect(h.repository.protectedEntryCalls).toHaveLength(1);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.protectiveCreateCalls).toHaveLength(0);
    await h.unmount();
  });

  it('reuses all immutable identities and captured fill across a stale retry', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    h.repository.protectedEntryQueue.push(Promise.resolve({
      ok: false, code: 'stale_revision', message: 'stale_revision',
    }));
    const ids = [
      'd1000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000002',
      'd1000000-0000-4000-8000-000000000003', 'd1000000-0000-4000-8000-000000000004',
    ] as const;
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    ids.forEach((id) => uuid.mockReturnValueOnce(id));
    await act(async () => { await h.state().enterWithProtection('short', 1, null, 3, 5); });
    expect(h.repository.protectedEntryCalls).toHaveLength(2);
    expect(h.repository.protectedEntryCalls[1].command).toEqual(h.repository.protectedEntryCalls[0].command);
    expect(h.repository.protectedEntryCalls[0].command.fill.price).toBe(100);
    expect(uuid).toHaveBeenCalledTimes(4);
    uuid.mockRestore();
    await h.unmount();
  });

  it('derives protection from the atomic execution capture, not an advisory chart quote', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    h.runtime.fillPrice = 101;
    h.runtime.snapshot = { ...h.runtime.snapshot,
      bars: [{ t: T0 - 60_000, o: 125, h: 125, l: 125, c: 125, v: 1 }] };
    await act(async () => { await h.state().enterWithProtection('long', 1, null, 4, 8); });
    expect(h.repository.protectedEntryCalls[0].command.fill.price).toBe(101);
    expect(h.state().activeSession?.protectionEvents).toMatchObject([
      { price: 100, capturedReferencePrice: 101 },
      { price: 103, capturedReferencePrice: 101 },
    ]);
    await h.unmount();
  });

  it('fresh durable Open truth defeats a stale local Flat render before identities are minted', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    h.repository.replace(appendBacktestAction(session(), action(), {
      cursorUtcMs: T0, displayTimeframe: '1m', speed: 1,
    }, ISO));
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    await act(async () => { await h.state().enterWithProtection('long', 1, null, 4, 8); });
    expect(h.repository.protectedEntryCalls).toHaveLength(0);
    expect(uuid).not.toHaveBeenCalled();
    expect(h.state().projection?.openAggregate).not.toBeNull();
    uuid.mockRestore();
    await h.unmount();
  });

  it('keeps the visible session Flat while the atomic repository result is pending', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    let resolve!: (result: BacktestProtectedEntryResult) => void;
    h.repository.protectedEntryQueue.push(new Promise((done) => { resolve = done; }));
    let operation!: Promise<void>;
    await act(async () => {
      operation = h.state().enterWithProtection('long', 1, null, 4, 8);
      await Promise.resolve(); await Promise.resolve();
    });
    expect(h.state().pending).toBe(true);
    expect(h.state().projection?.openAggregate).toBeNull();
    expect(h.state().activeSession?.protectionEvents).toEqual([]);
    const frozen = h.repository.protectedEntryCalls[0].command;
    const complete = appendMarketEntryWithProtection(session(), frozen, frozen.clientCreatedAt);
    await act(async () => { resolve({ ok: true, value: complete }); await operation; });
    expect(h.state().projection?.openAggregate).not.toBeNull();
    expect(h.state().activeSession?.protectionEvents).toHaveLength(2);
    await h.unmount();
  });

  it('recovers an ambiguous landed write with the exact same command', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    let first = true;
    h.repository.protectedEntryHook = (command) => {
      if (!first) return; first = false;
      h.repository.replace(appendMarketEntryWithProtection(session(), command, command.clientCreatedAt));
    };
    h.repository.protectedEntryQueue.push(Promise.resolve({
      ok: false, code: 'outcome_unknown', message: 'outcome_unknown',
    }));
    await act(async () => { await h.state().enterWithProtection('long', 1, null, 4, 8); });
    expect(h.repository.protectedEntryCalls).toHaveLength(2);
    expect(h.repository.protectedEntryCalls[1].command).toEqual(h.repository.protectedEntryCalls[0].command);
    expect(h.state().activeSession).toMatchObject({ revision: 2,
      actions: [{ kind: 'entry' }], protectionEvents: [{ kind: 'CREATED' }, { kind: 'CREATED' }] });
    await h.unmount();
  });

  it('adopts a competing Flat-entry winner and never retries the compound command as Scale-In', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    let first = true;
    h.repository.protectedEntryHook = () => {
      if (!first) return; first = false;
      h.repository.replace(appendBacktestAction(session(), action(), {
        cursorUtcMs: T0, displayTimeframe: '1m', speed: 1,
      }, ISO));
    };
    h.repository.protectedEntryQueue.push(Promise.resolve({
      ok: false, code: 'stale_revision', message: 'stale_revision',
    }));
    await act(async () => { await h.state().enterWithProtection('long', 1, null, 4, 8); });
    expect(h.repository.protectedEntryCalls).toHaveLength(1);
    expect(h.state().activeSession?.actions).toHaveLength(1);
    expect(h.state().activeSession?.protectionEvents).toEqual([]);
    await h.unmount();
  });

  it('does not acquire or submit the compound command for protected Scale-In', async () => {
    const initial = protectedSession();
    const h = await mountController([initial], new RepositoryStub([initial]));
    await act(async () => { await h.state().selectSession(SID); });
    await act(async () => { await h.state().enterWithProtection('long', 1, null, 4, 8); });
    expect(h.runtime.executionCaptures).toBe(0);
    expect(h.repository.protectedEntryCalls).toHaveLength(0);
    await h.unmount();
  });

  it('suppresses a complete result after owner generation changes', async () => {
    const h = await mountController();
    await act(async () => { await h.state().selectSession(SID); });
    let resolve!: (result: BacktestProtectedEntryResult) => void;
    h.repository.protectedEntryQueue.push(new Promise((done) => { resolve = done; }));
    let operation!: Promise<void>;
    await act(async () => { operation = h.state().enterWithProtection('long', 1, null, 4, 8);
      await Promise.resolve(); await Promise.resolve(); });
    const command = h.repository.protectedEntryCalls[0].command;
    await h.render(OWNER_B, new RepositoryStub([session()]));
    const complete = appendMarketEntryWithProtection(session(), command, command.clientCreatedAt);
    await act(async () => { resolve({ ok: true, value: complete }); await operation; });
    expect(h.state().activeSession).toBeNull();
    await h.unmount();
  });
});
import {
  advanceConditionalOrderFrontier, appendBacktestAction, appendCertifiedManualExit, appendMarketEntryWithProtection, appendPendingOrderCancelled, appendPendingOrderCreated,
  appendPendingOrderFill, appendPendingOrderReplaced, appendProtectiveOrderCreated,
  appendProtectiveOrderReplaced, appendProtectiveTrigger,
  appendProtectiveOrderCancelled,
  canonicalActionEqual, createBacktestSession, isPendingOrderPriceSemanticallyValid,
  projectBacktestSession, sameSessionSeries,
  validateBacktestSession,
  workingPendingOrders,
  type MarketEntryWithProtection, type PendingOrderFill, type PendingOrderPlacement, type PendingOrderReplacement,
  type ProtectiveOrderCancellation, type ProtectiveOrderCreation, type ProtectiveOrderReplacement, type ProtectiveTrigger,
} from '@calculations/backtestSession.js';
import { submitReplayEntryIntent } from '@components/replay/ReplayTradingPanel.js';
import { workingProtectiveOrders } from '@calculations/protectiveOrder.js';
import {
  REPLAY_CHECKPOINT_INTERVAL_MS, buildCanonicalReplayAction, captureReplayProgress, coalesceReplayCheckpoint,
  earliestPendingFillDecisionUtcMs, resolvePendingActionRecovery, samePendingOrderTerms, shouldPersistReplayCheckpoint,
  useReplaySessions, type ReplaySessionsState,
} from './useReplaySessions.js';
import { UserStorageProvider } from '@contexts/UserStorageContext.js';
import { createUserStorageScope, type RawStorage, type UserStorageScope } from '@services/storageNamespace.js';
import {
  BACKTEST_SESSIONS_STORAGE_KEY, createBacktestSessionRepository,
  type BacktestActionResult,
  type BacktestPendingCancelResult, type BacktestPendingFillResult, type BacktestPendingOrderCommands,
  type BacktestPendingPlaceResult, type BacktestPendingReplaceResult,
  type BacktestProtectiveOrderCommands, type BacktestProtectiveOrderResult, type BacktestProtectiveTriggerResult,
  type BacktestCertifiedManualExitCommands, type BacktestCertifiedManualExitResult,
  type BacktestProtectedEntryCommands, type BacktestProtectedEntryResult,
  type BacktestSessionRepository, type BacktestRepositoryResult, type CertifiedManualExitRequest,
} from '@services/backtestSessionRepository.js';
import * as protectiveOrderResolver from '@services/protectiveOrderResolver.js';
import type { ForwardResolution, ForwardResolver, ReplayRuntime } from '@services/replayRuntime.js';
import { createReplayRuntime } from '@services/replayRuntime.js';
import type {
  HistoricalAvailability, HistoricalBarReader, HistoricalReadRequest, HistoricalReadResult,
} from '@services/historicalBarReader.js';
import type { HistoricalBar, HistoricalSeriesIdentity } from '@apptypes/marketData.js';
import type { PendingOrderCreatedEvent } from '@apptypes/pendingOrder.js';
import type { BacktestAction, BacktestEntryAction, BacktestSession, SessionProgress } from '@apptypes/backtestSession.js';
import type { PendingOrderType } from '@apptypes/pendingOrder.js';
import type { ReplaySnapshot } from '@apptypes/replay.js';

const SID = '11111111-1111-4111-8111-111111111111';
const AID = '22222222-2222-4222-8222-222222222222';
const TID = '33333333-3333-4333-8333-333333333333';
const T0 = 1_700_000_040_000;
const ISO = '2026-08-14T12:00:00.000Z';
const session = () => createBacktestSession({
  sessionId: SID, series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
  progress: { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, createdAt: ISO,
});
const action = (quantity = 1): BacktestEntryAction => ({
  actionVersion: 1, actionId: AID, tradeId: TID, sessionId: SID, sequence: 1, kind: 'entry', side: 'long', quantity, initialStopPrice: null,
  fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0, price: 100, basis: 'revealed_1m_close' }, clientCreatedAt: ISO,
});
const snapshot = (overrides: Partial<ReplaySnapshot> = {}): ReplaySnapshot => ({
  series: session().series, nowUtcMs: T0, speed: 1, timeframe: '1m', playState: 'paused', bars: [],
  availability: { available: true }, coverageStartUtcMs: null, coverageEndUtcMs: null,
  loading: false, importing: false, error: null, canonicalBarrier: null, ...overrides,
});

const SID_B = '55555555-5555-4555-8555-555555555555';
const OWNER_A = 'a1234567-89ab-4cde-8fab-0123456789ab';
const OWNER_B = 'b1234567-89ab-4cde-8fab-0123456789ab';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function clone<T>(value: T): T { return structuredClone(value); }

function sessionB(): BacktestSession {
  return createBacktestSession({
    sessionId: SID_B, series: { root: 'ES', expiryYear: 2026, expiryMonth: 12, timeframe: '1m' },
    progress: { cursorUtcMs: T0 + 120_000, displayTimeframe: '5m', speed: 5 }, createdAt: '2026-08-14T12:02:00.000Z',
  });
}

function openSession(): BacktestSession {
  return appendBacktestAction(session(), action(), { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
}

class MemoryStorage implements RawStorage {
  values = new Map<string, string>();
  writes = 0;
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.writes += 1; this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

const TestUserStorageProvider = UserStorageProvider as React.ComponentType<{
  scope: UserStorageScope;
  children?: React.ReactNode;
}>;

/**
 * B2e-c3 pending-order fixtures. `buy_limit` triggers on `bar.l < price`, so a
 * low of 99 triggers at 100 and a low of 120 does not.
 *
 * The bar CLOSING at the creation instant is deliberately a triggering one: it
 * must never be selected, which is what pins the `(C, B]` lower bound.
 */
const OID = '44444444-4444-4444-8444-444444444444';
const ORDER_PRICE = 100;
const pendingBar = (t: number, low: number): HistoricalBar => ({ t, o: 150, h: 200, l: low, c: 150, v: 1 });
const PENDING_BARS: HistoricalBar[] = [
  pendingBar(T0 - 60_000, 99), pendingBar(T0, 99), pendingBar(T0 + 60_000, 120),
  pendingBar(T0 + 120_000, 120), pendingBar(T0 + 180_000, 120), pendingBar(T0 + 240_000, 120),
];
const FLAT_BARS: HistoricalBar[] = PENDING_BARS.map((bar) => ({ ...bar, l: 120 }));
/** The trigger produced by `PENDING_BARS[1]`: the bar starting at C, closing one minute later. */
const TRIGGER_UTC_MS = T0 + 60_000;
const STOP_ID = '88888888-8888-4888-8888-888888888888';
const TAKE_ID = '99999999-9999-4999-8999-999999999999';

function protectedSession(
  side: 'long' | 'short' = 'long', types: readonly ('stop_loss' | 'take_profit')[] = ['stop_loss'],
  quantity = 1,
): BacktestSession {
  const entered = appendBacktestAction(session(), { ...action(quantity), side },
    { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
  return types.reduce((current, type) => appendProtectiveOrderCreated(current, {
    protectiveOrderId: type === 'stop_loss' ? STOP_ID : TAKE_ID,
    tradeId: TID,
    type,
    price: side === 'long'
      ? (type === 'stop_loss' ? 99 : 101)
      : (type === 'stop_loss' ? 101 : 99),
    capturedReferencePrice: 100,
  }, { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO), entered);
}

function autoBracketSession(side: 'long' | 'short' = 'long'): BacktestSession {
  return appendMarketEntryWithProtection(session(), {
    actionId: AID, tradeId: TID, stopLossProtectiveOrderId: STOP_ID, takeProfitProtectiveOrderId: TAKE_ID,
    side, quantity: 1, initialStopPrice: null,
    fill: { decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000, sourceBarCloseUtcMs: T0,
      price: 100, basis: 'revealed_1m_close' },
    clientCreatedAt: ISO, displayTimeframe: '1m', speed: 1,
    stopLossTicks: 4, takeProfitTicks: 4,
  }, ISO);
}

function protectiveTriggerBar(
  side: 'long' | 'short', type: 'stop_loss' | 'take_profit', gap = false, startUtcMs = T0,
): HistoricalBar {
  if (side === 'long' && type === 'stop_loss') {
    return { t: startUtcMs, o: gap ? 98 : 100, h: 100, l: 98, c: 99, v: 1 };
  }
  if (side === 'short' && type === 'stop_loss') {
    return { t: startUtcMs, o: gap ? 102 : 100, h: 102, l: 100, c: 101, v: 1 };
  }
  if (side === 'long') return { t: startUtcMs, o: 100, h: 102, l: 100, c: 101, v: 1 };
  return { t: startUtcMs, o: 100, h: 100, l: 98, c: 99, v: 1 };
}

/**
 * A session holding ONE working pending order. `sessionId` and `price` are
 * parameters because an orderId is unique only WITHIN a session, so two distinct
 * sessions may legally carry the SAME orderId on different terms.
 */
function orderSessionAt(
  sessionId: string, cursorUtcMs: number, createdAtUtcMs: number, price: number,
): BacktestSession {
  const placed = appendPendingOrderCreated(
    createBacktestSession({
      sessionId, series: session().series,
      progress: { cursorUtcMs: createdAtUtcMs, displayTimeframe: '1m', speed: 1 }, createdAt: ISO,
    }),
    { orderId: OID, type: 'buy_limit', price, quantity: 1 },
    { cursorUtcMs: createdAtUtcMs, displayTimeframe: '1m', speed: 1 }, ISO,
  );
  return cursorUtcMs === createdAtUtcMs
    ? placed
    : { ...placed, cursorUtcMs, revision: placed.revision + 1, updatedAt: '2026-08-14T12:01:00.000Z' };
}

function orderSession(cursorUtcMs = T0, createdAtUtcMs = T0): BacktestSession {
  return orderSessionAt(SID, cursorUtcMs, createdAtUtcMs, ORDER_PRICE);
}

/** A session with no pending-order history at all, on the same canonical series. */
function plainSessionAt(sessionId: string, cursorUtcMs: number): BacktestSession {
  return createBacktestSession({
    sessionId, series: session().series,
    progress: { cursorUtcMs, displayTimeframe: '1m', speed: 1 }, createdAt: ISO,
  });
}

function remotelyFilledSession(): BacktestSession {
  return appendPendingOrderFill(orderSession(), {
    orderId: OID, bar: PENDING_BARS[1],
    actionId: '66666666-6666-4666-8666-666666666666',
    tradeId: '77777777-7777-4777-8777-777777777777',
    clientCreatedAt: ISO, displayTimeframe: '1m', speed: 1,
  }, '2026-08-14T12:03:00.000Z');
}

function cancelledOrderSession(): BacktestSession {
  return appendPendingOrderCancelled(orderSession(), OID, { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:04:00.000Z');
}

interface RecordingReader extends HistoricalBarReader { reads: HistoricalReadRequest[]; availabilityCalls: number }

function barReader(bars: HistoricalBar[], failReads = false): RecordingReader {
  const reads: HistoricalReadRequest[] = [];
  return {
    reads, availabilityCalls: 0,
    async getLocalAvailability(): Promise<HistoricalAvailability> {
      this.availabilityCalls += 1;
      return { available: true, observedFirstUtcMs: bars[0].t, observedLastUtcMs: bars[bars.length - 1].t, observedDays: ['2023-11-14'] };
    },
    async readBars(request: HistoricalReadRequest): Promise<HistoricalReadResult> {
      reads.push(request);
      if (failReads) return { ok: false, reason: 'read_failed', message: 'read_failed' };
      return productionRead(bars.filter((bar) => bar.t >= request.fromUtcMs && bar.t < request.toUtcMs));
    },
  };
}

class RepositoryStub implements BacktestSessionRepository, BacktestPendingOrderCommands, BacktestProtectiveOrderCommands,
  BacktestCertifiedManualExitCommands, BacktestProtectedEntryCommands {
  sessions: BacktestSession[];
  listCalls = 0;
  createCalls: BacktestSession[] = [];
  saveCalls: Array<{ sessionId: string; expectedRevision: number; progress: SessionProgress }> = [];
  appendCalls: Array<{ sessionId: string; expectedRevision: number; action: BacktestAction; progress: SessionProgress }> = [];
  completeCalls: Array<{ sessionId: string; expectedRevision: number; progress: SessionProgress }> = [];
  /**
   * Runs INSIDE `appendAction`, AFTER the controller's own fresh read has
   * already returned and BEFORE `expectedRevision` is validated.
   *
   * That placement is the whole point: injecting a competing writer before the
   * read only reproduces the stale-at-command-start window the controller
   * already closes. Only a mutation landing in THIS gap makes the durable
   * revision move under a command that read correctly, which is what surfaces
   * as 'stale_revision' in production.
   */
  appendHook: ((action: BacktestAction) => void) | undefined = undefined;
  /** The same POST-READ / PRE-WRITE gap for `completeSession`. */
  completeHook: ((sessionId: string) => void) | undefined = undefined;
  listQueue: Array<Promise<BacktestRepositoryResult<BacktestSession[]>>> = [];
  saveQueue: Array<Promise<BacktestRepositoryResult<BacktestSession>>> = [];
  appendQueue: Array<Promise<BacktestActionResult>> = [];
  completeQueue: Array<Promise<BacktestRepositoryResult<BacktestSession>>> = [];
  fillCalls: Array<{ sessionId: string; expectedRevision: number; command: PendingOrderFill }> = [];
  fillQueue: Array<Promise<BacktestPendingFillResult>> = [];
  /** Runs INSIDE the fill command, so a concurrent writer can be simulated mid-flight. */
  fillHook: ((command: PendingOrderFill) => void) | undefined = undefined;
  placeCalls: Array<{ sessionId: string; expectedRevision: number; order: PendingOrderPlacement; progress: SessionProgress }> = [];
  placeQueue: Array<Promise<BacktestPendingPlaceResult>> = [];
  /** Runs INSIDE the place command, so a concurrent writer can be simulated mid-flight. */
  placeHook: ((order: PendingOrderPlacement) => void) | undefined = undefined;
  cancelCalls: Array<{ sessionId: string; expectedRevision: number; orderId: string; progress: SessionProgress }> = [];
  cancelQueue: Array<Promise<BacktestPendingCancelResult>> = [];
  /** Runs INSIDE the cancel command, so a concurrent writer can be simulated mid-flight. */
  cancelHook: ((orderId: string) => void) | undefined = undefined;
  replaceCalls: Array<{ sessionId: string; expectedRevision: number; replacement: PendingOrderReplacement; progress: SessionProgress }> = [];
  replaceQueue: Array<Promise<BacktestPendingReplaceResult>> = [];
  /** Runs INSIDE the replace command, so a concurrent writer can be simulated mid-flight. */
  replaceHook: ((replacement: PendingOrderReplacement) => void) | undefined = undefined;
  frontierCalls: Array<{ sessionId: string; expectedRevision: number; targetUtcMs: number }> = [];
  frontierQueue: Array<Promise<BacktestRepositoryResult<BacktestSession>>> = [];
  /** Runs INSIDE the frontier command, so a concurrent writer can be simulated mid-flight. */
  frontierHook: ((targetUtcMs: number) => void) | undefined = undefined;
  protectiveTriggerCalls: Array<{ sessionId: string; expectedRevision: number; command: ProtectiveTrigger }> = [];
  protectiveTriggerRawCommands: ProtectiveTrigger[] = [];
  protectiveTriggerQueue: Array<Promise<BacktestProtectiveTriggerResult>> = [];
  protectiveTriggerHook: ((command: ProtectiveTrigger) => void) | undefined = undefined;
  protectiveCreateCalls: Array<{ creation: ProtectiveOrderCreation; progress: SessionProgress }> = [];
  protectiveCreateQueue: BacktestProtectiveOrderResult[] = [];
  protectiveCancelCalls: Array<{ cancellation: ProtectiveOrderCancellation; progress: SessionProgress }> = [];
  protectiveReplaceCalls: Array<{
    sessionId: string; expectedRevision: number; replacement: ProtectiveOrderReplacement; progress: SessionProgress;
  }> = [];
  protectiveReplaceQueue: BacktestProtectiveOrderResult[] = [];
  protectiveReplaceHook: ((replacement: ProtectiveOrderReplacement) => void) | undefined = undefined;
  certifiedExitCalls: Array<{ sessionId: string; expectedRevision: number; command: CertifiedManualExitRequest }> = [];
  certifiedExitRawCommands: CertifiedManualExitRequest[] = [];
  certifiedExitQueue: Array<Promise<BacktestCertifiedManualExitResult>> = [];
  certifiedExitHook: ((command: CertifiedManualExitRequest) => void) | undefined = undefined;
  protectedEntryCalls: Array<{ expectedRevision: number; command: MarketEntryWithProtection }> = [];
  protectedEntryQueue: Array<Promise<BacktestProtectedEntryResult>> = [];
  protectedEntryHook: ((command: MarketEntryWithProtection) => void) | undefined = undefined;

  constructor(sessions: BacktestSession[]) { this.sessions = clone(sessions); }

  async listSessions() {
    this.listCalls += 1;
    return this.listQueue.shift() ?? { ok: true as const, value: clone(this.sessions) };
  }

  async createSession(value: BacktestSession) {
    this.createCalls.push(clone(value)); this.sessions.push(clone(value));
    return { ok: true as const, value: clone(value) };
  }

  async saveProgress(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string) {
    this.saveCalls.push({ sessionId, expectedRevision, progress: clone(progress) });
    const queued = this.saveQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const next = { ...current, ...progress, revision: current.revision + 1, updatedAt };
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async appendAction(
    sessionId: string, expectedRevision: number, value: BacktestAction, progress: SessionProgress, updatedAt: string,
  ): Promise<BacktestActionResult> {
    this.appendCalls.push({ sessionId, expectedRevision, action: clone(value), progress: clone(progress) });
    const hook = this.appendHook; if (hook !== undefined) hook(clone(value));
    const queued = this.appendQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    // The actionId recovery the real command decides AHEAD of its revision
    // check, then the revision check itself. Reproduced in that order because a
    // post-read/pre-write CREATE must surface here exactly as production
    // surfaces it: 'stale_revision', not 'invalid_action'.
    const duplicate = current.actions.find((candidate) => candidate.actionId === value.actionId);
    if (duplicate !== undefined) {
      return canonicalActionEqual(duplicate, value)
        ? { ok: true as const, value: clone(current), idempotent: true }
        : { ok: false as const, code: 'id_collision' as const, message: 'id_collision' };
    }
    if (current.revision !== expectedRevision) return { ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' };
    let next: BacktestSession;
    try { next = appendBacktestAction(current, value, progress, updatedAt); }
    catch (error) {
      const message = error instanceof Error ? error.message : 'invalid_action';
      const code: 'protective_certification_required' | 'protection_working' | 'invalid_action' =
        message === 'protective_certification_required' || message === 'protection_working'
        ? message : 'invalid_action';
      return { ok: false as const, code, message: code };
    }
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async enterMarketWithProtection(
    sessionId: string, expectedRevision: number, expectedSeries: BacktestSession['series'],
    command: MarketEntryWithProtection, updatedAt: string,
  ): Promise<BacktestProtectedEntryResult> {
    this.protectedEntryCalls.push({ expectedRevision, command: clone(command) });
    this.protectedEntryHook?.(command);
    const queued = this.protectedEntryQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    if (current.actions.some((candidate) => candidate.actionId === command.actionId)) {
      return { ok: true, value: clone(current), idempotent: true };
    }
    if (!sameSessionSeries(current.series, expectedSeries)) {
      return { ok: false, code: 'invalid_session', message: 'invalid_session' };
    }
    if (current.revision !== expectedRevision) {
      return { ok: false, code: 'stale_revision', message: 'stale_revision' };
    }
    let next: BacktestSession;
    try { next = appendMarketEntryWithProtection(current, command, updatedAt); }
    catch (error) {
      const message = error instanceof Error ? error.message : 'invalid_action';
      const code = message === 'position_open' || message === 'behind_frontier'
        ? message : 'invalid_action';
      return { ok: false, code, message: code };
    }
    this.replace(next); return { ok: true, value: clone(next) };
  }

  async completeSession(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string) {
    this.completeCalls.push({ sessionId, expectedRevision, progress: clone(progress) });
    const hook = this.completeHook; if (hook !== undefined) hook(sessionId);
    const queued = this.completeQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    // `completeSession` runs through `updateSession`, which validates the
    // revision BEFORE the transform. So a competing writer of ANY kind — a
    // pending CREATE included — reaches the controller as 'stale_revision' and
    // never as the 'invalid_session' the working-order transform would raise.
    if (current.revision !== expectedRevision) return { ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' };
    if (workingPendingOrders(current).length > 0) return { ok: false as const, code: 'invalid_session' as const, message: 'invalid_session' };
    const next: BacktestSession = { ...current, ...progress, status: 'completed', revision: current.revision + 1, updatedAt };
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async placePendingOrder(sessionId: string, expectedRevision: number, order: PendingOrderPlacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingPlaceResult> {
    this.placeCalls.push({ sessionId, expectedRevision, order: clone(order), progress: clone(progress) });
    const hook = this.placeHook; if (hook !== undefined) hook(clone(order));
    const queued = this.placeQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    if (order.capturedReferencePrice === undefined || !isPendingOrderPriceSemanticallyValid(
      order.type, order.price, order.capturedReferencePrice)) {
      return { ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' };
    }
    // The exact-terms recovery the real command decides ahead of BOTH the
    // frontier guard and the revision check. Reproduced here because a retry
    // reusing one orderId depends on exactly that ordering.
    const existing = current.orderEvents.find((event) => event.orderId === order.orderId);
    if (existing !== undefined) {
      const sameTerms = existing.kind === 'created' && existing.eventUtcMs === progress.cursorUtcMs
        && existing.type === order.type && existing.price === order.price && existing.quantity === order.quantity;
      return sameTerms
        ? { ok: true as const, value: clone(current), idempotent: true }
        : { ok: false as const, code: 'id_collision' as const, message: 'id_collision' };
    }
    if (progress.cursorUtcMs < current.conditionalOrderFrontierUtcMs) {
      return { ok: false as const, code: 'behind_frontier' as const, message: 'behind_frontier' };
    }
    if (current.revision !== expectedRevision) return { ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' };
    let next: BacktestSession;
    try { next = appendPendingOrderCreated(current, order, progress, updatedAt); }
    catch (error) {
      return { ok: false as const, message: 'refused',
        code: (error instanceof Error && error.message === 'behind_frontier' ? 'behind_frontier' : 'invalid_order') as 'behind_frontier' | 'invalid_order' };
    }
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async cancelPendingOrder(sessionId: string, expectedRevision: number, orderId: string, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingCancelResult> {
    this.cancelCalls.push({ sessionId, expectedRevision, orderId, progress: clone(progress) });
    const hook = this.cancelHook; if (hook !== undefined) hook(orderId);
    const queued = this.cancelQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const terminal = current.orderEvents.find((event) => event.orderId === orderId && event.kind !== 'created');
    if (terminal !== undefined) {
      // Only a cancellation at THIS cursor proves this caller's command landed.
      return terminal.kind === 'cancelled' && terminal.eventUtcMs === progress.cursorUtcMs
        ? { ok: true as const, value: clone(current), idempotent: true }
        : { ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' };
    }
    // Decided BEFORE the revision check, exactly as the real command orders them.
    if (progress.cursorUtcMs > current.conditionalOrderFrontierUtcMs) {
      return { ok: false as const, code: 'frontier_unresolved' as const, message: 'frontier_unresolved' };
    }
    if (current.revision !== expectedRevision) return { ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' };
    let next: BacktestSession;
    try { next = appendPendingOrderCancelled(current, orderId, progress, updatedAt); }
    catch { return { ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' }; }
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  /**
   * B2e-e — the atomic replacement, doubled with the REAL command's ordering.
   *
   * Exact-pair recovery is decided ahead of BOTH frontier guards and the
   * revision check, because a retry reusing one O2 uuid depends on exactly that
   * ordering. The full predicate is pinned by the repository's own suite; this
   * double reproduces it faithfully enough for the controller to be exercised.
   */
  async replacePendingOrder(sessionId: string, expectedRevision: number, replacement: PendingOrderReplacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingReplaceResult> {
    this.replaceCalls.push({ sessionId, expectedRevision, replacement: clone(replacement), progress: clone(progress) });
    const hook = this.replaceHook; if (hook !== undefined) hook(clone(replacement));
    const queued = this.replaceQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const created = current.orderEvents.find(
      (event): event is PendingOrderCreatedEvent => event.kind === 'created' && event.orderId === replacement.orderId);
    if (created === undefined) return { ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' };
    if (replacement.capturedReferencePrice === undefined || !isPendingOrderPriceSemanticallyValid(
      created.type, replacement.price, replacement.capturedReferencePrice)) {
      return { ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' };
    }
    const terminal = current.orderEvents.find((event) => event.kind !== 'created' && event.orderId === replacement.orderId);
    const ours = current.orderEvents.filter((event) => event.orderId === replacement.newOrderId);
    if (ours.length > 0) {
      const recreated = ours.find((event): event is PendingOrderCreatedEvent => event.kind === 'created');
      const landed = terminal !== undefined && terminal.kind === 'cancelled'
        && terminal.eventUtcMs === progress.cursorUtcMs
        && recreated !== undefined && recreated.eventUtcMs === progress.cursorUtcMs
        && recreated.price === replacement.price
        && recreated.type === created.type && recreated.quantity === created.quantity;
      return landed
        ? { ok: true as const, value: clone(current), idempotent: true }
        : { ok: false as const, code: 'id_collision' as const, message: 'id_collision' };
    }
    if (terminal !== undefined) return { ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' };
    if (progress.cursorUtcMs < current.conditionalOrderFrontierUtcMs) {
      return { ok: false as const, code: 'behind_frontier' as const, message: 'behind_frontier' };
    }
    if (progress.cursorUtcMs > current.conditionalOrderFrontierUtcMs) {
      return { ok: false as const, code: 'frontier_unresolved' as const, message: 'frontier_unresolved' };
    }
    if (current.revision !== expectedRevision) return { ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' };
    let next: BacktestSession;
    try { next = appendPendingOrderReplaced(current, replacement, progress, updatedAt); }
    catch { return { ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' }; }
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async advanceConditionalOrderFrontier(sessionId: string, expectedRevision: number, targetUtcMs: number): Promise<BacktestRepositoryResult<BacktestSession>> {
    this.frontierCalls.push({ sessionId, expectedRevision, targetUtcMs });
    const hook = this.frontierHook; if (hook !== undefined) hook(targetUtcMs);
    const queued = this.frontierQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    // The idempotent path the real command decides ahead of its revision and
    // status checks: no write, no revision bump.
    if (current.conditionalOrderFrontierUtcMs >= targetUtcMs) {
      return { ok: true as const, value: clone(current), idempotent: true };
    }
    // STATUS BEFORE REVISION, exactly as the real command orders them. Without
    // this a concurrent completion could only ever surface as 'stale_revision'
    // here, and the controller's handling of the real code would go unexercised.
    if (current.status === 'completed') return { ok: false as const, code: 'invalid_session' as const, message: 'Completed sessions are immutable.' };
    if (current.revision !== expectedRevision) return { ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' };
    const next = advanceConditionalOrderFrontier(current, targetUtcMs);
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async appendPendingFill(sessionId: string, expectedRevision: number, command: PendingOrderFill, updatedAt: string): Promise<BacktestPendingFillResult> {
    this.fillCalls.push({ sessionId, expectedRevision, command: clone(command) });
    const hook = this.fillHook; if (hook !== undefined) hook(clone(command));
    const queued = this.fillQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    // The exact-pair idempotency the real command decides ahead of its revision
    // check. Its full ordering is pinned by the repository's own suite; this
    // double reproduces only the branch a recovery retry depends on.
    if (current.orderEvents.some((event) => event.kind === 'filled' && event.orderId === command.orderId && event.actionId === command.actionId)) {
      return { ok: true as const, value: clone(current), idempotent: true };
    }
    const next = appendPendingOrderFill(current, command, updatedAt);
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async createProtectiveOrder(
    sessionId: string, expectedRevision: number, creation: ProtectiveOrderCreation,
    progress: SessionProgress, updatedAt: string,
  ): Promise<BacktestProtectiveOrderResult> {
    this.protectiveCreateCalls.push({ creation: clone(creation), progress: clone(progress) });
    const queued = this.protectiveCreateQueue.shift(); if (queued !== undefined) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const existing = current.protectionEvents.find((event) => event.protectiveOrderId === creation.protectiveOrderId);
    if (existing !== undefined) return existing.kind === 'CREATED'
      && existing.tradeId === creation.tradeId && existing.type === creation.type
      && existing.price === creation.price && existing.capturedReferencePrice === creation.capturedReferencePrice
      && existing.eventUtcMs === progress.cursorUtcMs
      ? { ok: true, value: clone(current), idempotent: true }
      : { ok: false, code: 'id_collision', message: 'id_collision' };
    if (current.revision !== expectedRevision) return { ok: false, code: 'stale_revision', message: 'stale_revision' };
    try {
      const next = appendProtectiveOrderCreated(current, creation, progress, updatedAt);
      this.replace(next); return { ok: true, value: clone(next) };
    } catch { return { ok: false, code: 'invalid_protection', message: 'invalid_protection' }; }
  }

  async cancelProtectiveOrder(
    sessionId: string, expectedRevision: number, cancellation: ProtectiveOrderCancellation,
    progress: SessionProgress, updatedAt: string,
  ): Promise<BacktestProtectiveOrderResult> {
    this.protectiveCancelCalls.push({ cancellation: clone(cancellation), progress: clone(progress) });
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    if (current.revision !== expectedRevision) return { ok: false, code: 'stale_revision', message: 'stale_revision' };
    try {
      const next = appendProtectiveOrderCancelled(current, cancellation, progress, updatedAt);
      this.replace(next); return { ok: true, value: clone(next) };
    } catch { return { ok: false, code: 'invalid_protection', message: 'invalid_protection' }; }
  }

  async replaceProtectiveOrder(
    sessionId: string, expectedRevision: number, replacement: ProtectiveOrderReplacement,
    progress: SessionProgress, updatedAt: string,
  ): Promise<BacktestProtectiveOrderResult> {
    this.protectiveReplaceCalls.push({
      sessionId, expectedRevision, replacement: clone(replacement), progress: clone(progress),
    });
    const hook = this.protectiveReplaceHook; if (hook !== undefined) hook(clone(replacement));
    const queued = this.protectiveReplaceQueue.shift(); if (queued !== undefined) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const p2Index = current.protectionEvents.findIndex(
      (event) => event.kind === 'CREATED'
        && event.protectiveOrderId === replacement.newProtectiveOrderId,
    );
    if (p2Index >= 0) {
      const p2 = current.protectionEvents[p2Index];
      const cancelled = current.protectionEvents[p2Index - 1];
      const p1 = current.protectionEvents.find(
        (event) => event.kind === 'CREATED'
          && event.protectiveOrderId === replacement.protectiveOrderId,
      );
      const exact = p1?.kind === 'CREATED' && p2.kind === 'CREATED'
        && cancelled?.kind === 'CANCELLED'
        && cancelled.protectiveOrderId === replacement.protectiveOrderId
        && cancelled.eventUtcMs === progress.cursorUtcMs
        && p2.eventUtcMs === progress.cursorUtcMs && p2.tradeId === p1.tradeId && p2.type === p1.type
        && p2.price === replacement.price
        && p2.capturedReferencePrice === replacement.capturedReferencePrice;
      return exact ? { ok: true, value: clone(current), idempotent: true }
        : { ok: false, code: 'id_collision', message: 'id_collision' };
    }
    if (current.protectionEvents.some(
      (event) => event.protectiveOrderId === replacement.newProtectiveOrderId,
    )) return { ok: false, code: 'id_collision', message: 'id_collision' };
    if (current.revision !== expectedRevision) {
      return { ok: false, code: 'stale_revision', message: 'stale_revision' };
    }
    try {
      const next = appendProtectiveOrderReplaced(current, replacement, progress, updatedAt);
      this.replace(next); return { ok: true, value: clone(next) };
    } catch { return { ok: false, code: 'invalid_protection', message: 'invalid_protection' }; }
  }

  async resolveProtectiveTrigger(
    sessionId: string, expectedRevision: number, command: ProtectiveTrigger, updatedAt: string,
  ): Promise<BacktestProtectiveTriggerResult> {
    this.protectiveTriggerRawCommands.push(command);
    this.protectiveTriggerCalls.push({ sessionId, expectedRevision, command: clone(command) });
    const hook = this.protectiveTriggerHook; if (hook !== undefined) hook(command);
    const queued = this.protectiveTriggerQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const landed = current.actions.some((action) => action.actionId === command.actionId)
      && current.protectionEvents.some((event) => event.kind === 'FILLED'
        && event.protectiveOrderId === command.protectiveOrderId && event.actionId === command.actionId);
    if (landed) return { ok: true, value: clone(current), idempotent: true };
    if (current.revision !== expectedRevision) {
      return { ok: false, code: 'stale_revision', message: 'stale_revision' };
    }
    let next: BacktestSession;
    try { next = appendProtectiveTrigger(current, command, updatedAt); }
    catch (error) {
      const code = error instanceof Error && error.message === 'protective_trigger_mismatch'
        ? 'protective_trigger_mismatch' as const : 'invalid_protection' as const;
      return { ok: false, code, message: code };
    }
    this.replace(next); return { ok: true, value: clone(next) };
  }

  async certifiedManualExit(
    sessionId: string, expectedRevision: number, command: CertifiedManualExitRequest, updatedAt: string,
  ): Promise<BacktestCertifiedManualExitResult> {
    this.certifiedExitRawCommands.push(command);
    this.certifiedExitCalls.push({ sessionId, expectedRevision, command: { ...command } });
    const hook = this.certifiedExitHook; if (hook !== undefined) hook(command);
    const queued = this.certifiedExitQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const landed = current.actions.find((candidate) => candidate.actionId === command.actionId);
    if (landed !== undefined) return { ok: true, value: clone(current), idempotent: true };
    if (current.revision !== expectedRevision) {
      return { ok: false, code: 'stale_revision', message: 'stale_revision' };
    }
    if (command.decisionUtcMs > current.conditionalOrderFrontierUtcMs
      && !protectiveOrderResolver.verifyManualExitNoTriggerCertification(
        command.certification, current, current.conditionalOrderFrontierUtcMs, command.decisionUtcMs,
      )) {
      return { ok: false, code: 'invalid_protection', message: 'invalid_protection' };
    }
    let next: BacktestSession;
    try { next = appendCertifiedManualExit(current, command, updatedAt); }
    catch { return { ok: false, code: 'invalid_protection', message: 'invalid_protection' }; }
    this.replace(next); return { ok: true, value: clone(next) };
  }

  replace(value: BacktestSession) {
    this.sessions = [clone(value), ...this.sessions.filter((item) => item.sessionId !== value.sessionId)];
  }
}

class RuntimeStub {
  snapshot: ReplaySnapshot;
  executionCaptures = 0;
  completionCaptures = 0;
  releases = 0;
  locks: Array<BacktestSession['series'] | null> = [];
  resumeCalls: Array<{ series: BacktestSession['series']; cursorUtcMs: number }> = [];
  resumeQueue: Array<Promise<boolean>> = [];
  resumeAuthority = 0;
  fillPrice = 100;

  constructor(value = snapshot()) { this.snapshot = value; }
  getSnapshot = () => this.snapshot;
  pause = vi.fn(() => { this.snapshot = { ...this.snapshot, playState: 'paused' }; });
  beginExecutionCommand = vi.fn((series: BacktestSession['series']) => {
    if (this.snapshot.canonicalBarrier !== null) return { ok: false as const, reason: 'command_pending' as const };
    this.executionCaptures += 1; this.snapshot = { ...this.snapshot, canonicalBarrier: 'action' };
    return { ok: true as const, progress: captureReplayProgress(this.snapshot), fill: {
      decisionUtcMs: this.snapshot.nowUtcMs, sourceBarStartUtcMs: this.snapshot.nowUtcMs - 60_000,
      sourceBarCloseUtcMs: this.snapshot.nowUtcMs, price: this.fillPrice, basis: 'revealed_1m_close' as const,
    }, series };
  });
  pendingCaptures = 0;
  /**
   * Mirrors production exactly: `beginCanonical('action', series, false)`. No
   * fill is minted, and the barrier published is the SAME `'action'` one, so a
   * stub that accidentally invented a fourth barrier value would fail every
   * released barrier assertion in this file.
   */
  beginPendingOrderCommand = vi.fn((series: BacktestSession['series']) => {
    if (this.snapshot.canonicalBarrier !== null) return { ok: false as const, reason: 'command_pending' as const };
    if (!sameSessionSeries(series, this.snapshot.series)) return { ok: false as const, reason: 'series_mismatch' as const };
    this.pendingCaptures += 1; this.snapshot = { ...this.snapshot, canonicalBarrier: 'action', playState: 'paused' };
    return { ok: true as const, progress: captureReplayProgress(this.snapshot) };
  });
  beginProtectiveOrderCommand = this.beginPendingOrderCommand;
  beginCompletionCommand = vi.fn(() => {
    if (this.snapshot.canonicalBarrier !== null) return { ok: false as const, reason: 'command_pending' as const };
    this.completionCaptures += 1; this.snapshot = { ...this.snapshot, canonicalBarrier: 'completion' };
    return { ok: true as const, progress: captureReplayProgress(this.snapshot) };
  });
  releaseCanonicalCommand = vi.fn(() => { this.releases += 1; this.snapshot = { ...this.snapshot, canonicalBarrier: null }; });
  setSessionSafetyBlock = vi.fn();
  setSessionMutationBlocked = vi.fn();
  forwardResolver: ForwardResolver | null = null;
  forwardResolverCalls: Array<ForwardResolver | null> = [];
  setForwardResolver = vi.fn((resolver: ForwardResolver | null) => {
    this.forwardResolver = resolver; this.forwardResolverCalls.push(resolver);
  });
  /** Invoke the installed port exactly as c2 would, with its barrier already held. */
  resolveForward(previousCursorUtcMs: number, targetCursorUtcMs: number): Promise<ForwardResolution> {
    this.snapshot = { ...this.snapshot, canonicalBarrier: 'pending_fill' };
    return this.forwardResolver!(previousCursorUtcMs, targetCursorUtcMs)
      .finally(() => { this.snapshot = { ...this.snapshot, canonicalBarrier: null }; });
  }
  setSessionSeriesLock = vi.fn((series: BacktestSession['series'] | null) => { this.locks.push(series === null ? null : clone(series)); });
  setTimeframe = vi.fn((timeframe: ReplaySnapshot['timeframe']) => { this.snapshot = { ...this.snapshot, timeframe }; });
  setSpeed = vi.fn((speed: number) => { this.snapshot = { ...this.snapshot, speed: speed as ReplaySnapshot['speed'] }; return true; });
  async resumeSession(series: BacktestSession['series'], cursorUtcMs: number) {
    const token = ++this.resumeAuthority;
    this.resumeCalls.push({ series: clone(series), cursorUtcMs });
    const queued = this.resumeQueue.shift();
    const allowed = queued ? await queued : true;
    if (!allowed || token !== this.resumeAuthority) return false;
    this.snapshot = { ...this.snapshot, series: clone(series), nowUtcMs: cursorUtcMs, playState: 'paused' };
    return true;
  }
}

interface MountedHarness {
  repository: RepositoryStub;
  runtime: RuntimeStub;
  state(): ReplaySessionsState;
  render(owner: string, repository?: RepositoryStub): Promise<void>;
  setSnapshot(patch: Partial<ReplaySnapshot>): Promise<void>;
  unmount(): Promise<void>;
}

function installMinimalDom(): Element {
  const doc = { nodeType: 9, addEventListener() {}, removeEventListener() {}, defaultView: null as unknown };
  const win = { document: doc, HTMLIFrameElement: function HTMLIFrameElement() {}, event: undefined };
  doc.defaultView = win;
  Object.assign(globalThis, { window: win, document: doc, IS_REACT_ACT_ENVIRONMENT: true });
  return {
    nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc,
    addEventListener() {}, removeEventListener() {}, appendChild() {}, removeChild() {}, insertBefore() {}, textContent: '',
  } as unknown as Element;
}

async function mountController(
  initialSessions: BacktestSession[] = [session()],
  initialRepository = new RepositoryStub(initialSessions),
  openReader?: () => Promise<HistoricalBarReader>,
): Promise<MountedHarness> {
  const runtime = new RuntimeStub(snapshot({ series: clone(initialSessions[0].series), nowUtcMs: initialSessions[0].cursorUtcMs }));
  let repository = initialRepository;
  let owner = OWNER_A;
  let storage = new MemoryStorage();
  let scope = createUserStorageScope(owner, storage);
  let currentSnapshot = runtime.snapshot;
  let currentState!: ReplaySessionsState;
  const root: Root = createRoot(installMinimalDom());
  function Probe() { currentState = useReplaySessions(runtime as unknown as ReplayRuntime, currentSnapshot, { repository, openReader }); return null; }
  const renderTree = async () => {
    await act(async () => {
      root.render(React.createElement(TestUserStorageProvider, { scope }, React.createElement(Probe)));
      await Promise.resolve(); await Promise.resolve();
    });
  };
  await renderTree();
  return {
    get repository() { return repository; }, runtime,
    state: () => currentState,
    async render(nextOwner, nextRepository = repository) {
      if (nextOwner !== owner) {
        owner = nextOwner;
        storage = new MemoryStorage();
        scope = createUserStorageScope(owner, storage);
      }
      repository = nextRepository;
      await renderTree();
    },
    async setSnapshot(patch) { runtime.snapshot = { ...runtime.snapshot, ...patch }; currentSnapshot = runtime.snapshot; await renderTree(); },
    async unmount() { await act(async () => root.unmount()); },
  };
}

/** The full port the controller now depends on: the released commands plus the pending-order ones. */
type SessionRepositoryPort = BacktestSessionRepository & BacktestPendingOrderCommands & BacktestProtectiveOrderCommands
  & BacktestCertifiedManualExitCommands & BacktestProtectedEntryCommands;

interface ProductionMountedHarness<T extends SessionRepositoryPort = RepositoryStub> {
  repository: T;
  runtime: ReplayRuntime;
  state(): ReplaySessionsState;
  select(sessionId?: string): Promise<void>;
  playFrame(elapsedMs: number): Promise<void>;
  unmount(): Promise<void>;
}

const productionBars: HistoricalBar[] = [
  { t: T0 - 60_000, o: 123.75, h: 124, l: 123.5, c: 123.75, v: 10 },
  { t: T0, o: 124, h: 124.5, l: 123.75, c: 124.25, v: 11 },
  { t: T0 + 60_000, o: 124.25, h: 125, l: 124, c: 124.75, v: 12 },
];
const productionAvailability: HistoricalAvailability = {
  available: true, observedFirstUtcMs: T0 - 60_000,
  observedLastUtcMs: T0 + 60_000, observedDays: ['2023-11-14'],
};
const productionRead = (bars: HistoricalBar[]): HistoricalReadResult => ({
  ok: true, bars, returnedFirstUtcMs: bars[0]?.t ?? null,
  returnedLastUtcMs: bars.length === 0 ? null : bars[bars.length - 1].t,
});

async function mountProductionController(initial: BacktestSession): Promise<ProductionMountedHarness<RepositoryStub>>;
async function mountProductionController<T extends SessionRepositoryPort>(
  initial: BacktestSession, suppliedRepository: T, suppliedScope?: UserStorageScope,
  suppliedReader?: HistoricalBarReader,
): Promise<ProductionMountedHarness<T>>;
async function mountProductionController(
  initial: BacktestSession,
  suppliedRepository?: SessionRepositoryPort,
  suppliedScope?: UserStorageScope,
  suppliedReader?: HistoricalBarReader,
): Promise<ProductionMountedHarness<SessionRepositoryPort>> {
  const defaultReader: HistoricalBarReader = {
    getLocalAvailability: vi.fn(async () => productionAvailability),
    readBars: vi.fn(async () => productionRead(productionBars)),
  };
  const reader = suppliedReader ?? defaultReader;
  const openReader = vi.fn(async () => reader);
  let frameId = 0;
  let perfMs = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const runtime = createReplayRuntime({
    openReader, monotonicNow: () => perfMs,
    requestFrame: (callback) => { frameId += 1; frames.set(frameId, callback); return frameId; },
    cancelFrame: (id) => { frames.delete(id); },
    visibility: { isHidden: () => false, add: () => {}, remove: () => {} },
  });
  runtime.attach();
  await runtime.resumeSession(initial.series, initial.cursorUtcMs);
  const repository = suppliedRepository ?? new RepositoryStub([initial]);
  const scope = suppliedScope ?? createUserStorageScope(OWNER_A, new MemoryStorage());
  let currentState!: ReplaySessionsState;
  const root: Root = createRoot(installMinimalDom());
  function Probe() {
    const currentSnapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot);
    // The composition's memoized reader — the SAME instance the runtime reads
    // through. No second market-data connection exists in this composition.
    currentState = useReplaySessions(runtime, currentSnapshot, { repository, openReader });
    return null;
  }
  await act(async () => {
    root.render(React.createElement(TestUserStorageProvider, { scope }, React.createElement(Probe)));
    await Promise.resolve(); await Promise.resolve();
  });
  return {
    repository, runtime, state: () => currentState,
    async select(sessionId = initial.sessionId) { await act(async () => { await currentState.selectSession(sessionId); }); },
    async playFrame(elapsedMs) {
      runtime.play(); perfMs += elapsedMs;
      const next = [...frames.entries()][0];
      if (next === undefined) throw new Error('missing frame');
      frames.delete(next[0]);
      await act(async () => { next[1](perfMs); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    },
    async unmount() { runtime.detach(); await act(async () => root.unmount()); },
  };
}

async function select(h: MountedHarness, sessionId = SID) {
  await act(async () => { await h.state().selectSession(sessionId); });
  await h.setSnapshot({});
}

/** The durable session revision as the repository actually holds it. */
function storedRevision(h: { repository: RepositoryStub }, sessionId = SID): number {
  return h.repository.sessions.find((item) => item.sessionId === sessionId)!.revision;
}

/** The durable certification frontier as the repository actually holds it. */
function storedFrontier(h: { repository: RepositoryStub }, sessionId = SID): number {
  return h.repository.sessions.find((item) => item.sessionId === sessionId)!.conditionalOrderFrontierUtcMs;
}

async function startCheckpoint(h: MountedHarness, cursorUtcMs: number, pending: ReturnType<typeof deferred<BacktestRepositoryResult<BacktestSession>>>) {
  h.repository.saveQueue.push(pending.promise);
  await h.setSnapshot({ nowUtcMs: cursorUtcMs });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
}

async function begin<T>(operation: () => Promise<T>): Promise<{ pending: Promise<T> }> {
  let pending!: Promise<T>;
  await act(async () => { pending = operation(); await Promise.resolve(); });
  return { pending };
}

async function finish<T>(pending: Promise<T>, completion: () => void) {
  await act(async () => { completion(); await pending; });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('Replay session controller decisions', () => {
  it('coalesces checkpoints at one-second cadence with newest progress winning', () => {
    expect(REPLAY_CHECKPOINT_INTERVAL_MS).toBe(1000);
    const old = { cursorUtcMs: T0, displayTimeframe: '1m' as const, speed: 1 as const };
    const newest = captureReplayProgress(snapshot({ nowUtcMs: T0 + 999, timeframe: '15m', speed: 30 }));
    expect(coalesceReplayCheckpoint(old, newest)).toEqual({ cursorUtcMs: T0 + 999, displayTimeframe: '15m', speed: 30 });
  });
  it('requests checkpoints only for changed active same-series durable progress', () => {
    expect(shouldPersistReplayCheckpoint(session(), snapshot({ nowUtcMs: T0 + 1 }), false)).toBe(true);
    expect(shouldPersistReplayCheckpoint(session(), snapshot(), false)).toBe(false);
    expect(shouldPersistReplayCheckpoint({ ...session(), status: 'completed' }, snapshot({ nowUtcMs: T0 + 1 }), false)).toBe(false);
    expect(shouldPersistReplayCheckpoint(session(), snapshot({ canonicalBarrier: 'completion', nowUtcMs: T0 + 1 }), false)).toBe(false);
    expect(shouldPersistReplayCheckpoint(session(), snapshot({ series: { ...session().series, root: 'ES' }, nowUtcMs: T0 + 1 }), false)).toBe(false);
    expect(shouldPersistReplayCheckpoint(session(), snapshot({ nowUtcMs: T0 + 1 }), true)).toBe(false);
  });

  it('resolves unknown action outcomes without inventing a new action', () => {
    const pending = action();
    expect(resolvePendingActionRecovery(session(), pending)).toBe('absent');
    const committed = appendBacktestAction(session(), pending, { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
    expect(resolvePendingActionRecovery(committed, pending)).toBe('committed');
    expect(resolvePendingActionRecovery(committed, action(2))).toBe('collision');
  });

  it('constructs stable action identity and sequence from the latest verified session only', () => {
    const open = appendBacktestAction(session(), action(), { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
    const fill = { decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0, sourceBarCloseUtcMs: T0 + 60_000, price: 101.25, basis: 'revealed_1m_close' as const };
    const identity = { actionId: '44444444-4444-4444-8444-444444444444', tradeId: TID, clientCreatedAt: '2026-08-14T12:01:00.000Z' };
    const first = buildCanonicalReplayAction(open, fill, identity, { kind: 'exit', quantity: 1 });
    const retry = buildCanonicalReplayAction(open, fill, identity, { kind: 'exit', quantity: 1 });
    expect(first).toEqual(retry);
    expect(first).toMatchObject({ sequence: 2, quantity: 1, fill, ...identity });
  });
});

describe('mounted Replay session controller ordering', () => {
  it('creates exactly one owner-scoped session only through the explicit controller command', async () => {
    const generatedSessionId = '77777777-7777-4777-8777-777777777777';
    const loadedSeries: BacktestSession['series'] = { root: 'ES', expiryYear: 2027, expiryMonth: 3, timeframe: '1m' };
    const storage = new MemoryStorage();
    const scope = createUserStorageScope(OWNER_A, storage);
    const repository = createBacktestSessionRepository(scope, { runExclusive: async (_name, task) => task() });
    const runtime = new RuntimeStub(snapshot({ series: loadedSeries, nowUtcMs: T0 + 120_000, timeframe: '15m', speed: 30 }));
    let currentState!: ReplaySessionsState;
    const root: Root = createRoot(installMinimalDom());
    function Probe() { currentState = useReplaySessions(runtime as unknown as ReplayRuntime, runtime.snapshot, { repository }); return null; }
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue(generatedSessionId);

    try {
      await act(async () => {
        root.render(React.createElement(TestUserStorageProvider, { scope }, React.createElement(Probe)));
        await Promise.resolve(); await Promise.resolve();
      });
      expect(currentState.hydrated).toBe(true);
      expect(currentState.sessions).toEqual([]);
      expect(storage.values.size).toBe(0);
      expect(storage.writes).toBe(0);
      expect(uuid).not.toHaveBeenCalled();

      await act(async () => { await currentState.createCurrentSession(); });

      const physicalKey = scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);
      expect(uuid).toHaveBeenCalledTimes(1);
      expect(storage.writes).toBe(1);
      expect([...storage.values.keys()]).toEqual([physicalKey]);
      const envelope = JSON.parse(storage.values.get(physicalKey)!);
      expect(envelope).toEqual({
        schemaVersion: 5,
        ownerUserId: OWNER_A,
        sessions: {
          [generatedSessionId]: expect.objectContaining({
            schemaVersion: 5, sessionId: generatedSessionId, series: loadedSeries,
            status: 'active', revision: 1, actions: [], orderEvents: [], protectionEvents: [],
          }),
        },
      });
      expect(currentState.sessions).toHaveLength(1);
      expect(currentState.sessions[0]).toMatchObject({
        schemaVersion: 5, sessionId: generatedSessionId, series: loadedSeries,
        status: 'active', revision: 1, actions: [], orderEvents: [], protectionEvents: [],
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2); });
      expect(storage.writes).toBe(1);
      expect(storage.values.get(physicalKey)).toBe(JSON.stringify(envelope));
    } finally {
      uuid.mockRestore();
      await act(async () => root.unmount());
    }
  });

  it('coalesces pending checkpoints and persists only the newest captured progress', async () => {
    const h = await mountController();
    await select(h);
    await h.setSnapshot({ nowUtcMs: T0 + 30_000, timeframe: '5m', speed: 5 });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, timeframe: '15m', speed: 30 });
    await act(async () => { await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS); });
    expect(h.repository.saveCalls).toHaveLength(1);
    expect(h.repository.saveCalls[0].progress).toEqual({ cursorUtcMs: T0 + 60_000, displayTimeframe: '15m', speed: 30 });
    await h.unmount();
  });

  it('orders a pending checkpoint before Entry and uses click-time progress', async () => {
    const h = await mountController();
    await select(h);
    await h.setSnapshot({ nowUtcMs: T0 + 60_000 });
    await act(async () => { await h.state().enter('long', 2, 99.75); });
    expect(h.repository.saveCalls).toHaveLength(0);
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0]).toMatchObject({ expectedRevision: 1, progress: { cursorUtcMs: T0 + 60_000 } });
    expect(h.runtime.executionCaptures).toBe(1);
    expect(h.runtime.releases).toBeGreaterThan(0);
    await h.unmount();
  });

  it('captures Entry context before an in-flight checkpoint wait and adopts its canonical revision', async () => {
    const h = await mountController();
    await select(h);
    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await h.setSnapshot({ timeframe: '5m', speed: 2 });
    await startCheckpoint(h, T0 + 60_000, save);
    h.runtime.fillPrice = 123.75;
    await h.setSnapshot({ nowUtcMs: T0 + 120_000, timeframe: '15m', speed: 30 });
    const { pending: command } = await begin(() => submitReplayEntryIntent(h.state(), 'long', 1, 99.75));
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);
    h.runtime.snapshot = { ...h.runtime.snapshot, nowUtcMs: T0 + 180_000, timeframe: '1h', speed: 60 };
    h.runtime.fillPrice = 999.25;
    const checkpoint = { ...session(), cursorUtcMs: T0 + 60_000, displayTimeframe: '5m' as const,
      speed: 2 as const, revision: 2, updatedAt: '2026-08-14T12:01:00.000Z' };
    h.repository.replace(checkpoint);
    await finish(command, () => save.resolve({ ok: true, value: checkpoint }));
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0]).toMatchObject({
      expectedRevision: 2,
      progress: { cursorUtcMs: T0 + 120_000, displayTimeframe: '15m', speed: 30 },
      action: { fill: {
        decisionUtcMs: T0 + 120_000, sourceBarStartUtcMs: T0 + 60_000,
        sourceBarCloseUtcMs: T0 + 120_000, price: 123.75, basis: 'revealed_1m_close',
      } },
    });
    expect(h.state().activeSession?.revision).toBe(3);
    await h.unmount();
  });

  it('orders an in-flight checkpoint before Exit', async () => {
    const initial = openSession();
    const h = await mountController([initial]);
    await select(h);
    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await h.setSnapshot({ timeframe: '5m', speed: 2 });
    await startCheckpoint(h, T0 + 60_000, save);
    h.runtime.fillPrice = 97.25;
    await h.setSnapshot({ nowUtcMs: T0 + 120_000, timeframe: '15m', speed: 30 });
    const { pending: command } = await begin(() => h.state().exit());
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);
    const checkpoint = { ...initial, cursorUtcMs: T0 + 60_000, displayTimeframe: '5m' as const,
      speed: 2 as const, revision: 3, updatedAt: '2026-08-14T12:01:00.000Z' };
    h.repository.replace(checkpoint);
    await finish(command, () => save.resolve({ ok: true, value: checkpoint }));
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0]).toMatchObject({
      expectedRevision: 3,
      progress: { cursorUtcMs: T0 + 120_000, displayTimeframe: '15m', speed: 30 },
      action: { kind: 'exit', sequence: 2, fill: {
        decisionUtcMs: T0 + 120_000, sourceBarStartUtcMs: T0 + 60_000,
        sourceBarCloseUtcMs: T0 + 120_000, price: 97.25, basis: 'revealed_1m_close',
      } },
    });
    await h.unmount();
  });

  it('orders pending and in-flight checkpoints before Complete', async () => {
    const pendingHarness = await mountController();
    await select(pendingHarness);
    await pendingHarness.setSnapshot({ nowUtcMs: T0 + 60_000 });
    await act(async () => { await pendingHarness.state().complete(); });
    expect(pendingHarness.repository.saveCalls).toHaveLength(0);
    expect(pendingHarness.repository.completeCalls[0]).toMatchObject({ expectedRevision: 1, progress: { cursorUtcMs: T0 + 60_000 } });
    await pendingHarness.unmount();

    const h = await mountController();
    await select(h);
    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await h.setSnapshot({ timeframe: '5m', speed: 2 });
    await startCheckpoint(h, T0 + 60_000, save);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000, timeframe: '1h', speed: 60 });
    const { pending: command } = await begin(() => h.state().complete());
    expect(h.runtime.beginCompletionCommand).toHaveBeenCalledTimes(1);
    const checkpoint = { ...session(), cursorUtcMs: T0 + 60_000, displayTimeframe: '5m' as const,
      speed: 2 as const, revision: 2, updatedAt: '2026-08-14T12:01:00.000Z' };
    h.repository.replace(checkpoint);
    await finish(command, () => save.resolve({ ok: true, value: checkpoint }));
    expect(h.runtime.beginCompletionCommand).toHaveBeenCalledTimes(1);
    expect(h.repository.completeCalls).toHaveLength(1);
    expect(h.repository.completeCalls[0]).toMatchObject({ expectedRevision: 2,
      progress: { cursorUtcMs: T0 + 180_000, displayTimeframe: '1h', speed: 60 } });
    await h.unmount();
  });

  it('admits only one of rapid Entry/Entry and Entry/Complete commands', async () => {
    const h = await mountController();
    await select(h);
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending: first } = await begin(() => h.state().enter('long', 1, 99.75));
    await act(async () => { await h.state().enter('long', 1, 99.75); await h.state().complete(); });
    expect(h.runtime.executionCaptures).toBe(1);
    expect(h.runtime.completionCaptures).toBe(0);
    expect(h.repository.appendCalls).toHaveLength(1);
    const committed = appendBacktestAction(session(), h.repository.appendCalls[0].action, h.repository.appendCalls[0].progress, ISO);
    h.repository.replace(committed);
    await finish(first, () => append.resolve({ ok: true, value: committed }));
    await h.unmount();
  });

  it('keeps a verified checkpoint in the collection while selection waits for it', async () => {
    const h = await mountController([session(), sessionB()]);
    await select(h);
    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await startCheckpoint(h, T0 + 60_000, save);
    const { pending: selection } = await begin(() => h.state().selectSession(SID_B));
    const checkpoint = { ...session(), cursorUtcMs: T0 + 60_000, revision: 2, updatedAt: '2026-08-14T12:03:00.000Z' };
    h.repository.replace(checkpoint);
    await finish(selection, () => save.resolve({ ok: true, value: checkpoint }));
    expect(h.state().sessions.find((item) => item.sessionId === SID)?.revision).toBe(2);
    expect(h.state().activeSession?.sessionId).toBe(SID_B);
    await h.unmount();
  });

  it('keeps a verified checkpoint after Leave without resurrecting the active session', async () => {
    const h = await mountController();
    await select(h);
    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await startCheckpoint(h, T0 + 60_000, save);
    const { pending: leaving } = await begin(() => h.state().leaveSession());
    const checkpoint = { ...session(), cursorUtcMs: T0 + 60_000, revision: 2, updatedAt: '2026-08-14T12:03:00.000Z' };
    h.repository.replace(checkpoint);
    await finish(leaving, () => save.resolve({ ok: true, value: checkpoint }));
    expect(h.state().sessions[0].revision).toBe(2);
    expect(h.state().activeSession).toBeNull();
    expect(h.runtime.locks[h.runtime.locks.length - 1]).toBeNull();
    await h.unmount();
  });

  it('gives the latest selection monotonic authority regardless of resume order', async () => {
    for (const order of ['first-last', 'last-first'] as const) {
      const h = await mountController([session(), sessionB()]);
      const firstResume = deferred<boolean>(); const lastResume = deferred<boolean>();
      h.runtime.resumeQueue.push(firstResume.promise, lastResume.promise);
      const { pending: first } = await begin(() => h.state().selectSession(SID));
      const { pending: last } = await begin(() => h.state().selectSession(SID_B));
      if (order === 'first-last') {
        await finish(first, () => firstResume.resolve(true));
        await finish(last, () => lastResume.resolve(true));
      } else {
        await finish(last, () => lastResume.resolve(true));
        await finish(first, () => firstResume.resolve(true));
      }
      expect(h.state().activeSession?.sessionId).toBe(SID_B);
      expect(h.runtime.snapshot.series).toEqual(sessionB().series);
      expect(h.runtime.locks[h.runtime.locks.length - 1]).toEqual(sessionB().series);
      await h.unmount();
    }
  });

  it('invalidates a pending selection on Leave and owner switch', async () => {
    const h = await mountController([session(), sessionB()]);
    const resume = deferred<boolean>(); h.runtime.resumeQueue.push(resume.promise);
    const { pending: selection } = await begin(() => h.state().selectSession(SID));
    await act(async () => { await h.state().leaveSession(); });
    await finish(selection, () => resume.resolve(true));
    expect(h.state().activeSession).toBeNull();

    const oldResume = deferred<boolean>(); h.runtime.resumeQueue.push(oldResume.promise);
    const { pending: oldSelection } = await begin(() => h.state().selectSession(SID_B));
    const nextRepository = new RepositoryStub([sessionB()]);
    await h.render(OWNER_B, nextRepository);
    await finish(oldSelection, () => oldResume.resolve(true));
    expect(h.state().sessions.map((item) => item.sessionId)).toEqual([SID_B]);
    expect(h.state().activeSession).toBeNull();
    expect(h.runtime.locks[h.runtime.locks.length - 1]).toBeNull();
    await h.unmount();
  });
});

describe('mounted Replay session controller safety and recovery', () => {
  it('rejects invalid captured-fill stops without persistence or a safety block, then remains usable', async () => {
    const h = await mountController();
    await select(h);
    for (const [side, stop] of [['long', 99.9], ['long', 101], ['short', 99]] as const) {
      const releases = h.runtime.releases;
      await act(async () => { await h.state().enter(side, 1, stop); });
      expect(h.repository.appendCalls).toHaveLength(0);
      expect(h.runtime.releases).toBe(releases + 1);
      expect(h.runtime.snapshot.canonicalBarrier).toBeNull();
      expect(h.runtime.pause).toHaveBeenCalled();
      expect(h.state()).toMatchObject({ pending: false, safetyBlocked: false });
      expect(h.state().error).toContain('tick-aligned');
    }
    await act(async () => { await h.state().enter('long', 1, 99.75); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('does not start checkpoints under action or completion barriers', async () => {
    for (const barrier of ['action', 'completion'] as const) {
      const h = await mountController();
      await select(h);
      await h.setSnapshot({ nowUtcMs: T0 + 60_000, canonicalBarrier: barrier });
      await act(async () => { await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2); });
      expect(h.repository.saveCalls).toHaveLength(0);
      await h.unmount();
    }
  });

  it('abandons a captured Entry when the older in-flight checkpoint fails', async () => {
    const h = await mountController();
    await select(h);
    const checkpoint = deferred<BacktestRepositoryResult<BacktestSession>>();
    await h.setSnapshot({ timeframe: '5m', speed: 2 });
    await startCheckpoint(h, T0 + 60_000, checkpoint);
    h.runtime.fillPrice = 123.75;
    await h.setSnapshot({ nowUtcMs: T0 + 120_000, timeframe: '15m', speed: 30 });
    const { pending: entry } = await begin(() => submitReplayEntryIntent(h.state(), 'long', 4, 99.75));
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.runtime.snapshot).toMatchObject({ canonicalBarrier: 'action', playState: 'paused' });

    await finish(entry, () => checkpoint.resolve({ ok: false, code: 'write_failed', message: 'injected checkpoint failure' }));

    expect(h.repository.saveCalls).toHaveLength(1);
    expect(h.repository.saveCalls[0]).toMatchObject({
      expectedRevision: 1,
      progress: { cursorUtcMs: T0 + 60_000, displayTimeframe: '5m', speed: 2 },
    });
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.sessions).toEqual([session()]);
    expect(h.state().activeSession).toEqual(session());
    expect(h.state()).toMatchObject({ pending: false, safetyBlocked: true });
    expect(h.state().error).toContain('could not be written');
    expect(h.runtime.snapshot).toMatchObject({ canonicalBarrier: 'action', playState: 'paused' });

    h.runtime.fillPrice = 999.25;
    await h.setSnapshot({ nowUtcMs: T0 + 180_000, timeframe: '1h', speed: 60 });
    await act(async () => { await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 3); });
    expect(h.repository.saveCalls).toHaveLength(1);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);

    await act(async () => { await h.state().recover(); });
    expect(h.state()).toMatchObject({ safetyBlocked: false, error: null });
    expect(h.runtime.snapshot.canonicalBarrier).toBeNull();
    await act(async () => { await submitReplayEntryIntent(h.state(), 'long', 4, 99.75); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0]).toMatchObject({
      expectedRevision: 1,
      progress: { cursorUtcMs: T0 + 180_000, displayTimeframe: '1h', speed: 60 },
      action: { quantity: 4, fill: {
        decisionUtcMs: T0 + 180_000, sourceBarStartUtcMs: T0 + 120_000,
        sourceBarCloseUtcMs: T0 + 180_000, price: 999.25, basis: 'revealed_1m_close',
      } },
    });
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(2);
    await h.unmount();
  });

  it('retains an unknown action barrier, never auto-retries, and recovers identical or absent outcomes', async () => {
    for (const hydration of ['identical', 'absent'] as const) {
      const h = await mountController();
      await select(h);
      h.repository.appendQueue.push(Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
      await act(async () => { await h.state().enter('long', 1, 99.75); });
      expect(h.repository.appendCalls).toHaveLength(1);
      expect(h.runtime.snapshot.canonicalBarrier).toBe('action');
      expect(h.state().safetyBlocked).toBe(true);
      await h.setSnapshot({ nowUtcMs: T0 + 60_000 });
      await act(async () => { await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2); });
      expect(h.repository.appendCalls).toHaveLength(1);
      const submitted = h.repository.appendCalls[0];
      h.repository.sessions = hydration === 'identical'
        ? [appendBacktestAction(session(), submitted.action, submitted.progress, ISO)]
        : [session()];
      await act(async () => { await h.state().recover(); });
      expect(h.state()).toMatchObject({ safetyBlocked: false, error: null });
      expect(h.runtime.snapshot.canonicalBarrier).toBeNull();
      expect(h.repository.appendCalls).toHaveLength(1);
      await h.unmount();
    }
  });

  it('keeps an unknown action collision safety-blocked', async () => {
    const h = await mountController();
    await select(h);
    h.repository.appendQueue.push(Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
    await act(async () => { await h.state().enter('long', 1, 99.75); });
    const submitted = h.repository.appendCalls[0];
    const collision = { ...submitted.action, quantity: submitted.action.quantity + 1 };
    h.repository.sessions = [appendBacktestAction(session(), collision, submitted.progress, ISO)];
    await act(async () => { await h.state().recover(); });
    expect(h.state().safetyBlocked).toBe(true);
    expect(h.state().error).toContain('conflicts');
    expect(h.runtime.snapshot.canonicalBarrier).toBe('action');
    await h.unmount();
  });

  it('retains an unknown completion barrier and resolves completed or active hydration without retry', async () => {
    for (const completionObserved of [true, false]) {
      const h = await mountController();
      await select(h);
      h.repository.completeQueue.push(Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
      await act(async () => { await h.state().complete(); });
      expect(h.repository.completeCalls).toHaveLength(1);
      expect(h.runtime.snapshot.canonicalBarrier).toBe('completion');
      const fresh = completionObserved
        ? { ...session(), status: 'completed' as const, revision: 2, updatedAt: '2026-08-14T12:01:00.000Z' }
        : session();
      h.repository.sessions = [fresh];
      await act(async () => { await h.state().recover(); });
      expect(h.state().activeSession?.status).toBe(fresh.status);
      expect(h.state().safetyBlocked).toBe(false);
      expect(h.runtime.snapshot.canonicalBarrier).toBeNull();
      expect(h.repository.completeCalls).toHaveLength(1);
      await h.unmount();
    }
  });

  it('navigates completed sessions without checkpointing or changing repository state', async () => {
    const completed = { ...session(), status: 'completed' as const };
    const h = await mountController([completed]);
    const before = clone(h.repository.sessions);
    await select(h);
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, timeframe: '5m', speed: 5 });
    await act(async () => { await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2); });
    expect(h.repository.saveCalls).toHaveLength(0);
    expect(h.repository.sessions).toEqual(before);
    expect(h.state().activeSession?.revision).toBe(completed.revision);
    await h.unmount();
  });
});

describe('mounted controller with production ReplayRuntime barriers', () => {
  it('preserves exact durable session bytes while historical data is unavailable and usable again', async () => {
    const storage = new MemoryStorage();
    const scope = createUserStorageScope(OWNER_A, storage);
    const repository = createBacktestSessionRepository(scope, { runExclusive: async (_name, task) => task() });
    const created = await repository.createSession(session());
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const physicalKey = scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);
    const rawBefore = storage.values.get(physicalKey);
    const writesBefore = storage.writes;
    let available = false;
    const reader: HistoricalBarReader = {
      getLocalAvailability: vi.fn(async () => available ? productionAvailability : { available: false as const }),
      readBars: vi.fn(async () => available
        ? productionRead(productionBars)
        : { ok: false as const, reason: 'series_unavailable' as const }),
    };
    const h = await mountProductionController(created.value, repository, scope, reader);

    try {
      expect(h.runtime.getSnapshot()).toMatchObject({
        availability: { available: false }, playState: 'paused', error: 'This historical series is unavailable.',
      });
      expect(h.state().sessions).toEqual([created.value]);
      expect(h.state().activeSession).toBeNull();
      await h.select();
      expect(h.state().activeSession).toBeNull();
      expect(storage.writes).toBe(writesBefore);
      expect(storage.values.get(physicalKey)).toBe(rawBefore);
      expect(await repository.listSessions()).toEqual({ ok: true, value: [created.value] });

      available = true;
      await h.select();
      expect(h.runtime.getSnapshot()).toMatchObject({ error: null, availability: productionAvailability });
      expect(h.state().activeSession).toEqual(created.value);
      expect(h.state().projection).toMatchObject({ openPosition: null, closedTrades: [] });
      expect(storage.writes).toBe(writesBefore);
      expect(storage.values.get(physicalKey)).toBe(rawBefore);
      expect(await repository.listSessions()).toEqual({ ok: true, value: [created.value] });
    } finally {
      await h.unmount();
    }
  });

  it('fails closed on a definite quota error without adopting speculative action state', async () => {
    const initial = session();
    const h = await mountProductionController(initial);
    try {
      await h.select();
      h.repository.appendQueue.push(Promise.resolve({
        ok: false, code: 'quota_exceeded', message: 'injected quota failure',
      }));
      await act(async () => { await h.state().enter('long', 2, 123.5); });

      expect(h.repository.appendCalls).toHaveLength(1);
      expect(h.repository.sessions).toEqual([initial]);
      expect(h.state().sessions).toEqual([initial]);
      expect(h.state().activeSession).toEqual(initial);
      expect(h.state()).toMatchObject({ pending: false, safetyBlocked: true });
      expect(h.state().error).toContain('Local storage is full');
      expect(h.runtime.getSnapshot()).toMatchObject({ playState: 'paused', canonicalBarrier: 'action' });

      const failedCursor = h.runtime.getSnapshot().nowUtcMs;
      await act(async () => {
        h.runtime.play();
        await h.runtime.goTo(T0 + 60_000);
        await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 3);
        await h.state().enter('short', 1, 125);
        await h.state().complete();
      });
      expect(h.runtime.getSnapshot()).toMatchObject({ nowUtcMs: failedCursor, playState: 'paused', canonicalBarrier: 'action' });
      expect(h.repository.appendCalls).toHaveLength(1);
      expect(h.repository.saveCalls).toHaveLength(0);
      expect(h.repository.completeCalls).toHaveLength(0);
      expect(h.state().activeSession).toEqual(initial);

      const hydrationCalls = h.repository.listCalls;
      await act(async () => { await h.state().recover(); });
      expect(h.repository.listCalls).toBe(hydrationCalls + 1);
      expect(h.state()).toMatchObject({ safetyBlocked: false, error: null, activeSession: initial });
      expect(h.runtime.getSnapshot()).toMatchObject({ playState: 'paused', canonicalBarrier: null });
    } finally {
      await h.unmount();
    }
  });

  it('keeps the last verified session authoritative after a background checkpoint failure', async () => {
    const initial = session();
    const h = await mountProductionController(initial);
    try {
      await h.select();
      h.repository.saveQueue.push(Promise.resolve({
        ok: false, code: 'write_failed', message: 'injected checkpoint failure',
      }));
      await act(async () => {
        h.runtime.setTimeframe('15m');
        h.runtime.setSpeed(30);
        await h.runtime.goTo(T0 + 30_000);
        h.runtime.play();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS);
        await Promise.resolve(); await Promise.resolve();
      });

      expect(h.repository.saveCalls).toHaveLength(1);
      expect(h.repository.saveCalls[0]).toMatchObject({
        expectedRevision: 1,
        progress: { cursorUtcMs: T0 + 30_000, displayTimeframe: '15m', speed: 30 },
      });
      expect(h.repository.sessions).toEqual([initial]);
      expect(h.state().sessions).toEqual([initial]);
      expect(h.state().activeSession).toEqual(initial);
      expect(h.state()).toMatchObject({ safetyBlocked: true });
      expect(h.state().error).toContain('could not be written');
      expect(h.runtime.getSnapshot().playState).toBe('paused');

      const blockedSnapshot = h.runtime.getSnapshot();
      await act(async () => {
        h.runtime.setTimeframe('1h');
        h.runtime.setSpeed(60);
        h.runtime.play();
        await h.runtime.goTo(T0 + 60_000);
        await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 3);
        await h.state().enter('long', 1, 123.5);
        await h.state().exit();
        await h.state().complete();
      });
      expect(h.runtime.getSnapshot()).toMatchObject({
        nowUtcMs: blockedSnapshot.nowUtcMs, timeframe: blockedSnapshot.timeframe,
        speed: blockedSnapshot.speed, playState: 'paused',
      });
      expect(h.repository.saveCalls).toHaveLength(1);
      expect(h.repository.appendCalls).toHaveLength(0);
      expect(h.repository.completeCalls).toHaveLength(0);
      expect(h.state().activeSession).toEqual(initial);

      await act(async () => { await h.state().recover(); });
      expect(h.state()).toMatchObject({ safetyBlocked: false, error: null, activeSession: initial });
      expect(h.runtime.getSnapshot().playState).toBe('paused');
    } finally {
      await h.unmount();
    }
  });

  it('rejects Entry, Exit, and Complete through the mounted controller and runtime while rewound', async () => {
    const storage = new MemoryStorage();
    const scope = createUserStorageScope(OWNER_A, storage);
    const repository = createBacktestSessionRepository(scope, { runExclusive: async (_name, task) => task() });
    const created = session();
    expect((await repository.createSession(created)).ok).toBe(true);
    const entered = await repository.appendAction(SID, 1, action(),
      { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
    expect(entered.ok).toBe(true);
    const exitAction: BacktestAction = {
      actionVersion: 1, actionId: '66666666-6666-4666-8666-666666666666', tradeId: TID,
      sessionId: SID, sequence: 2, kind: 'exit', quantity: 1,
      fill: {
        decisionUtcMs: T0 + 60_000, sourceBarStartUtcMs: T0,
        sourceBarCloseUtcMs: T0 + 60_000, price: 124.75, basis: 'revealed_1m_close',
      },
      clientCreatedAt: '2026-08-14T12:01:00.000Z',
    };
    const exited = await repository.appendAction(SID, 2, exitAction,
      { cursorUtcMs: T0 + 60_000, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:01:00.000Z');
    expect(exited.ok).toBe(true);
    if (!exited.ok) return;

    const h = await mountProductionController(exited.value, repository, scope);
    try {
      await h.select();
      await act(async () => { await h.runtime.goTo(T0); });
      expect(h.state().projection?.rewound).toBe(true);
      const physicalKey = scope.physicalKey(BACKTEST_SESSIONS_STORAGE_KEY);
      const rawBefore = storage.values.get(physicalKey);
      const writesBefore = storage.writes;
      const persistedBefore = await repository.listSessions();
      expect(persistedBefore.ok).toBe(true);
      const cursorBefore = h.runtime.getSnapshot().nowUtcMs;
      const executionCapture = vi.spyOn(h.runtime, 'beginExecutionCommand');
      const completionCapture = vi.spyOn(h.runtime, 'beginCompletionCommand');

      await act(async () => {
        await h.state().enter('long', 3, 123.75);
        await h.state().exit();
        await h.state().complete();
      });

      expect(executionCapture).not.toHaveBeenCalled();
      expect(completionCapture).not.toHaveBeenCalled();
      expect(h.runtime.getSnapshot().nowUtcMs).toBe(cursorBefore);
      expect(h.repository).toBe(repository);
      expect(storage.writes).toBe(writesBefore);
      expect(storage.values.get(physicalKey)).toBe(rawBefore);
      expect(await repository.listSessions()).toEqual(persistedBefore);
      expect(h.state().activeSession).toMatchObject({ revision: 3, status: 'active' });
      expect(h.state().activeSession?.actions).toEqual([action(), exitAction]);
      expect(h.runtime.beginExecutionCommand(created.series)).toEqual({ ok: false, reason: 'not_ready' });
      expect(h.runtime.beginCompletionCommand(created.series)).toEqual({ ok: false, reason: 'not_ready' });
      expect(storage.writes).toBe(writesBefore);

      await act(async () => { await h.runtime.goTo(T0 + 60_000); });
      expect(h.state().projection?.rewound).toBe(false);
      const eligibleExecution = h.runtime.beginExecutionCommand(created.series);
      expect(eligibleExecution.ok).toBe(true);
      h.runtime.releaseCanonicalCommand();
      const eligibleCompletion = h.runtime.beginCompletionCommand(created.series);
      expect(eligibleCompletion.ok).toBe(true);
      h.runtime.releaseCanonicalCommand();
      expect(h.runtime.getSnapshot()).toMatchObject({ nowUtcMs: T0 + 60_000, canonicalBarrier: null });
    } finally {
      await h.unmount();
    }
  });

  it('holds the Entry barrier across runtime commands and checkpoint time, then releases after verified success', async () => {
    const h = await mountProductionController(session());
    await h.select();
    await act(async () => { await h.runtime.goTo(T0 + 30_000); });
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const capture = vi.spyOn(h.runtime, 'beginExecutionCommand');
    const completeCapture = vi.spyOn(h.runtime, 'beginCompletionCommand');
    const { pending } = await begin(() => h.state().enter('long', 2, 99.75));
    const captured = h.runtime.getSnapshot();
    expect(captured).toMatchObject({ nowUtcMs: T0 + 30_000, playState: 'paused', canonicalBarrier: 'action' });
    expect(h.repository.appendCalls).toHaveLength(1);

    const alternate: HistoricalSeriesIdentity = { ...session().series, root: 'ES' };
    const importMutation = vi.fn(async () => ({ ok: true as const }));
    await act(async () => {
      h.runtime.play();
      await h.runtime.stepForward();
      await h.runtime.goTo(T0 + 120_000);
      h.runtime.selectSeries(alternate);
      expect(await h.runtime.resumeSession(alternate, T0 + 120_000)).toBe(false);
      expect(await h.runtime.runImport(session().series, importMutation)).toMatchObject({ ok: false, reason: 'command_pending' });
      expect(h.runtime.beginExecutionCommand(session().series)).toEqual({ ok: false, reason: 'command_pending' });
      await h.state().complete();
      await h.state().enter('short', 1, 130);
      await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2);
    });
    expect(h.runtime.getSnapshot()).toMatchObject({
      nowUtcMs: captured.nowUtcMs, series: captured.series, playState: 'paused', canonicalBarrier: 'action',
    });
    expect(importMutation).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(completeCapture).not.toHaveBeenCalled();
    expect(h.repository).toMatchObject({ saveCalls: [], completeCalls: [] });
    expect(h.repository.appendCalls).toHaveLength(1);

    const submitted = h.repository.appendCalls[0];
    const committed = appendBacktestAction(session(), submitted.action, submitted.progress, '2026-08-14T12:00:30.000Z');
    h.repository.replace(committed);
    await finish(pending, () => append.resolve({ ok: true, value: committed }));
    expect(h.state().activeSession?.revision).toBe(committed.revision);
    expect(h.runtime.getSnapshot()).toMatchObject({ canonicalBarrier: null, playState: 'paused' });
    await act(async () => { await h.runtime.goTo(T0 + 60_000); });
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(T0 + 60_000);
    await h.unmount();
  });

  it('holds the Exit barrier against movement, replacement, and another canonical command, then settles paused', async () => {
    const initial = openSession();
    const h = await mountProductionController(initial);
    await h.select();
    await act(async () => { await h.runtime.goTo(T0 + 30_000); });
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const capture = vi.spyOn(h.runtime, 'beginExecutionCommand');
    const { pending } = await begin(() => h.state().exit());
    const captured = h.runtime.getSnapshot();
    const importMutation = vi.fn(async () => ({ ok: true as const }));
    await act(async () => {
      h.runtime.play();
      await h.runtime.stepForward();
      await h.runtime.goTo(T0 + 120_000);
      h.runtime.selectSeries({ ...initial.series, root: 'ES' });
      await h.runtime.runImport(initial.series, importMutation);
      expect(h.runtime.beginExecutionCommand(initial.series)).toEqual({ ok: false, reason: 'command_pending' });
      await h.state().complete();
      await h.state().exit();
    });
    expect(h.runtime.getSnapshot()).toMatchObject({
      nowUtcMs: captured.nowUtcMs, series: captured.series, playState: 'paused', canonicalBarrier: 'action',
    });
    expect(importMutation).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.completeCalls).toHaveLength(0);

    const submitted = h.repository.appendCalls[0];
    const committed = appendBacktestAction(initial, submitted.action, submitted.progress, '2026-08-14T12:00:30.000Z');
    h.repository.replace(committed);
    await finish(pending, () => append.resolve({ ok: true, value: committed }));
    expect(h.runtime.getSnapshot()).toMatchObject({ canonicalBarrier: null, playState: 'paused' });
    h.runtime.play();
    expect(h.runtime.getSnapshot().playState).toBe('playing');
    h.runtime.pause();
    await h.unmount();
  });

  it('holds the Complete barrier across all controller/runtime commands and suppresses checkpoint start', async () => {
    const initial = session();
    const h = await mountProductionController(initial);
    await h.select();
    await act(async () => { await h.runtime.goTo(T0 + 30_000); });
    const completion = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.completeQueue.push(completion.promise);
    const executionCapture = vi.spyOn(h.runtime, 'beginExecutionCommand');
    const completionCapture = vi.spyOn(h.runtime, 'beginCompletionCommand');
    const { pending } = await begin(() => h.state().complete());
    const captured = h.runtime.getSnapshot();
    const importMutation = vi.fn(async () => ({ ok: true as const }));
    await act(async () => {
      h.runtime.play();
      await h.runtime.stepForward();
      await h.runtime.goTo(T0 + 120_000);
      h.runtime.selectSeries({ ...initial.series, root: 'ES' });
      await h.runtime.runImport(initial.series, importMutation);
      expect(h.runtime.beginExecutionCommand(initial.series)).toEqual({ ok: false, reason: 'command_pending' });
      await h.state().enter('long', 1, 99.75);
      await h.state().exit();
      await h.state().complete();
      await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2);
    });
    expect(h.runtime.getSnapshot()).toMatchObject({
      nowUtcMs: captured.nowUtcMs, series: captured.series, playState: 'paused', canonicalBarrier: 'completion',
    });
    expect(importMutation).not.toHaveBeenCalled();
    expect(executionCapture).toHaveBeenCalledTimes(1);
    expect(completionCapture).toHaveBeenCalledTimes(1);
    expect(h.repository.saveCalls).toHaveLength(0);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.completeCalls).toHaveLength(1);

    const committed: BacktestSession = { ...initial, ...h.repository.completeCalls[0].progress,
      status: 'completed', revision: 2, updatedAt: '2026-08-14T12:00:30.000Z' };
    h.repository.replace(committed);
    await finish(pending, () => completion.resolve({ ok: true, value: committed }));
    expect(h.state().activeSession?.status).toBe('completed');
    expect(h.runtime.getSnapshot()).toMatchObject({ canonicalBarrier: null, playState: 'paused' });
    await act(async () => { await h.runtime.goTo(T0 + 60_000); });
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(T0 + 60_000);
    await h.unmount();
  });

  it('retains the production runtime safety block after outcome_unknown until explicit recovery', async () => {
    const h = await mountProductionController(session());
    await h.select();
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().enter('long', 1, 99.75));
    await finish(pending, () => append.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
    expect(h.state().safetyBlocked).toBe(true);
    expect(h.runtime.getSnapshot()).toMatchObject({ canonicalBarrier: 'action', playState: 'paused' });
    await act(async () => {
      h.runtime.play(); await h.runtime.goTo(T0 + 60_000);
      await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2);
    });
    expect(h.runtime.getSnapshot()).toMatchObject({ nowUtcMs: T0, playState: 'paused', canonicalBarrier: 'action' });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.saveCalls).toHaveLength(0);
    const hydrationCalls = h.repository.listCalls;
    await act(async () => { await h.state().recover(); });
    expect(h.repository.listCalls).toBe(hydrationCalls + 1);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('rejects completed-session controller commands and restores the immutable completion snapshot after view-only navigation', async () => {
    const completed: BacktestSession = { ...session(), status: 'completed', revision: 7,
      updatedAt: '2026-08-14T12:07:00.000Z', cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 };
    const h = await mountProductionController(completed);
    await h.select();
    const before = clone(h.repository.sessions);
    const executionCapture = vi.spyOn(h.runtime, 'beginExecutionCommand');
    const completionCapture = vi.spyOn(h.runtime, 'beginCompletionCommand');
    await act(async () => {
      await h.state().enter('long', 1, 99.75);
      await h.state().exit();
      await h.state().complete();
    });
    expect(executionCapture).not.toHaveBeenCalled();
    expect(completionCapture).not.toHaveBeenCalled();
    expect(h.repository).toMatchObject({ saveCalls: [], appendCalls: [], completeCalls: [] });

    await act(async () => {
      h.runtime.setTimeframe('15m'); h.runtime.setSpeed(30); h.runtime.play();
      await h.runtime.stepForward(); await h.runtime.goTo(T0 + 60_000);
      await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS * 2);
    });
    expect(h.repository).toMatchObject({ saveCalls: [], appendCalls: [], completeCalls: [] });
    expect(h.repository.sessions).toEqual(before);
    expect(h.state().activeSession).toMatchObject({
      revision: 7, updatedAt: completed.updatedAt, cursorUtcMs: T0, displayTimeframe: '1m', speed: 1,
    });

    await h.select();
    expect(h.runtime.getSnapshot()).toMatchObject({
      nowUtcMs: T0, timeframe: '1m', speed: 1, playState: 'paused', canonicalBarrier: null,
    });
    expect(h.repository.sessions).toEqual(before);
    await h.unmount();
  });
});

describe('mounted Replay session controller owner isolation', () => {
  it('suppresses stale hydration and checkpoint publication after an owner switch', async () => {
    const oldRepository = new RepositoryStub([session()]);
    const hydration = deferred<BacktestRepositoryResult<BacktestSession[]>>();
    oldRepository.listQueue.push(hydration.promise);
    const h = await mountController([session()], oldRepository);
    const nextRepository = new RepositoryStub([sessionB()]);
    await h.render(OWNER_B, nextRepository);
    await act(async () => { hydration.resolve({ ok: true, value: [session()] }); await Promise.resolve(); });
    expect(h.state().sessions.map((item) => item.sessionId)).toEqual([SID_B]);

    await select(h, SID_B);
    const checkpoint = deferred<BacktestRepositoryResult<BacktestSession>>();
    await startCheckpoint(h, sessionB().cursorUtcMs + 60_000, checkpoint);
    const thirdRepository = new RepositoryStub([session()]);
    await h.render(OWNER_A, thirdRepository);
    const stale = { ...sessionB(), revision: 2, updatedAt: '2026-08-14T12:04:00.000Z' };
    await act(async () => { checkpoint.resolve({ ok: true, value: stale }); await Promise.resolve(); });
    expect(h.state().sessions.map((item) => item.sessionId)).toEqual([SID]);
    expect(h.state().activeSession).toBeNull();
    await h.unmount();
  });

  it('suppresses stale Entry, Exit, and Complete results after owner switches', async () => {
    for (const kind of ['entry', 'exit', 'complete'] as const) {
      const initial = kind === 'exit' ? openSession() : session();
      const h = await mountController([initial]);
      await select(h);
      const operation = deferred<BacktestRepositoryResult<BacktestSession>>();
      if (kind === 'complete') h.repository.completeQueue.push(operation.promise);
      else h.repository.appendQueue.push(operation.promise);
      const oldRepository = h.repository;
      const { pending } = await begin(() => kind === 'entry'
        ? h.state().enter('long', 1, 99.75)
        : kind === 'exit' ? h.state().exit() : h.state().complete());
      const nextRepository = new RepositoryStub([sessionB()]);
      await h.render(OWNER_B, nextRepository);
      const stale = kind === 'complete'
        ? { ...initial, status: 'completed' as const, revision: initial.revision + 1 }
        : appendBacktestAction(initial, oldRepository.appendCalls[0].action, oldRepository.appendCalls[0].progress, ISO);
      await finish(pending, () => operation.resolve({ ok: true, value: stale }));
      expect(h.state().sessions.map((item) => item.sessionId)).toEqual([SID_B]);
      expect(h.state().activeSession).toBeNull();
      expect(h.runtime.snapshot.canonicalBarrier).toBeNull();
      await h.unmount();
    }
  });

  it('suppresses stale recovery publication after an owner switch', async () => {
    const h = await mountController();
    await select(h);
    h.repository.appendQueue.push(Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
    await act(async () => { await h.state().enter('long', 1, 99.75); });
    const recovery = deferred<BacktestRepositoryResult<BacktestSession[]>>();
    h.repository.listQueue.push(recovery.promise);
    const { pending } = await begin(() => h.state().recover());
    const nextRepository = new RepositoryStub([sessionB()]);
    await h.render(OWNER_B, nextRepository);
    await finish(pending, () => recovery.resolve({ ok: true, value: [session()] }));
    expect(h.state().sessions.map((item) => item.sessionId)).toEqual([SID_B]);
    expect(h.state().activeSession).toBeNull();
    await h.unmount();
  });
});

const P3_EXIT_A = '8a000000-0000-4000-8000-000000000001';
const P3_SCALE_A = '8a000000-0000-4000-8000-000000000002';
const p3Entry = (quantity: number, initialStopPrice: number | null): BacktestEntryAction =>
  ({ ...action(quantity), initialStopPrice });
const p3Open = (quantity = 2, initialStopPrice: number | null = null): BacktestSession =>
  appendBacktestAction(session(), p3Entry(quantity, initialStopPrice),
    { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
const p3ExitAction = (actionId: string, sequence: number, quantity: number, decisionUtcMs: number): BacktestAction => ({
  actionVersion: 1, actionId, tradeId: TID, sessionId: SID, sequence, kind: 'exit', quantity,
  fill: {
    decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000, sourceBarCloseUtcMs: decisionUtcMs,
    price: 100, basis: 'revealed_1m_close',
  },
  clientCreatedAt: ISO,
});
const p3ScaleAction = (actionId: string, sequence: number, quantity: number, decisionUtcMs: number): BacktestAction => ({
  actionVersion: 1, actionId, tradeId: TID, sessionId: SID, sequence, kind: 'entry', side: 'long',
  quantity, initialStopPrice: null,
  fill: {
    decisionUtcMs, sourceBarStartUtcMs: decisionUtcMs - 60_000, sourceBarCloseUtcMs: decisionUtcMs,
    price: 100, basis: 'revealed_1m_close',
  },
  clientCreatedAt: ISO,
});
const p3Progress = (cursorUtcMs: number) => ({ cursorUtcMs, displayTimeframe: '1m' as const, speed: 1 as const });
const p3Mount = async (initial: BacktestSession) => {
  const h = await mountController([initial]);
  await select(h);
  return h;
};
const p3Aggregate = (h: MountedHarness) => h.state().projection?.openAggregate ?? null;

describe('B2c Phase 3 — controller Entry and Scale In', () => {
  it('creates a new tradeId for the first Entry while flat', async () => {
    const h = await p3Mount(session());
    await act(async () => { await h.state().enter('long', 2, null); });
    expect(h.repository.appendCalls).toHaveLength(1);
    const submitted = h.repository.appendCalls[0].action;
    expect(submitted).toMatchObject({ kind: 'entry', side: 'long', quantity: 2, sequence: 1 });
    expect(submitted.tradeId).not.toBe(TID);
    expect(p3Aggregate(h)).toMatchObject({ tradeId: submitted.tradeId, remainingQuantity: 2 });
    await h.unmount();
  });

  it('scales in on the same tradeId with a new actionId and explicit quantity', async () => {
    const h = await p3Mount(p3Open(2, null));
    await act(async () => { await h.state().enter('long', 3, null); });
    expect(h.repository.appendCalls).toHaveLength(1);
    const submitted = h.repository.appendCalls[0].action;
    expect(submitted).toMatchObject({
      kind: 'entry', side: 'long', quantity: 3, tradeId: TID, sequence: 2,
      fill: { decisionUtcMs: T0, price: 100, basis: 'revealed_1m_close' },
    });
    expect(submitted.actionId).not.toBe(AID);
    expect(p3Aggregate(h)).toMatchObject({
      tradeId: TID, side: 'long', totalEntryQuantity: 5, totalExitedQuantity: 0, remainingQuantity: 5,
    });
    await h.unmount();
  });

  it('scales in twice with distinct action identities on one tradeId', async () => {
    const h = await p3Mount(p3Open(2, null));
    await act(async () => { await h.state().enter('long', 1, null); });
    await act(async () => { await h.state().enter('long', 4, null); });
    expect(h.repository.appendCalls).toHaveLength(2);
    const [first, second] = h.repository.appendCalls.map((call) => call.action);
    expect(first.tradeId).toBe(TID);
    expect(second.tradeId).toBe(TID);
    expect(first.actionId).not.toBe(second.actionId);
    expect(p3Aggregate(h)).toMatchObject({ totalEntryQuantity: 7, remainingQuantity: 7 });
    await h.unmount();
  });

  it('scales in after a partial Exit against the aggregate remaining quantity', async () => {
    const h = await p3Mount(p3Open(2, null));
    await act(async () => { await h.state().exit(1); });
    expect(p3Aggregate(h)).toMatchObject({ remainingQuantity: 1 });
    await act(async () => { await h.state().enter('long', 3, null); });
    expect(h.repository.appendCalls).toHaveLength(2);
    expect(h.repository.appendCalls[1].action).toMatchObject({ kind: 'entry', tradeId: TID, quantity: 3 });
    expect(p3Aggregate(h)).toMatchObject({
      tradeId: TID, totalEntryQuantity: 5, totalExitedQuantity: 1, remainingQuantity: 4,
    });
    await h.unmount();
  });

  it('rejects an opposite-side Entry while open without appending', async () => {
    const h = await p3Mount(p3Open(2, null));
    await act(async () => { await h.state().enter('short', 1, null); });
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.runtime.executionCaptures).toBe(0);
    expect(p3Aggregate(h)).toMatchObject({ side: 'long', remainingQuantity: 2 });
    await h.unmount();
  });

  it('inherits the exact immutable stop on Scale In', async () => {
    const h = await p3Mount(p3Open(2, 99));
    await act(async () => { await h.state().enter('long', 1, null); });
    expect(h.repository.appendCalls[0].action).toMatchObject({ kind: 'entry', initialStopPrice: 99 });
    expect(p3Aggregate(h)).toMatchObject({ initialStopPrice: 99, remainingQuantity: 3 });
    await h.unmount();
  });

  it('keeps a null stop null on Scale In', async () => {
    const h = await p3Mount(p3Open(2, null));
    await act(async () => { await h.state().enter('long', 1, 99); });
    expect(h.repository.appendCalls[0].action).toMatchObject({ kind: 'entry', initialStopPrice: null });
    expect(p3Aggregate(h)).toMatchObject({ initialStopPrice: null });
    await h.unmount();
  });

  it('ignores a caller-supplied stop while open and persists the inherited contract', async () => {
    const h = await p3Mount(p3Open(2, 99));
    await act(async () => { await h.state().enter('long', 1, 98.5); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toMatchObject({ initialStopPrice: 99 });
    await h.unmount();
  });
});

describe('B2c Phase 3 — controller Exit quantity', () => {
  it('persists an explicit partial Exit quantity and stays open', async () => {
    const h = await p3Mount(p3Open(3, null));
    await act(async () => { await h.state().exit(1); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toMatchObject({ kind: 'exit', quantity: 1, tradeId: TID, sequence: 2 });
    expect(p3Aggregate(h)).toMatchObject({ totalExitedQuantity: 1, remainingQuantity: 2 });
    expect(h.state().projection?.closedTrades).toEqual([]);
    await h.unmount();
  });

  it('accepts repeated partial Exits', async () => {
    const h = await p3Mount(p3Open(4, null));
    await act(async () => { await h.state().exit(1); });
    await act(async () => { await h.state().exit(2); });
    expect(h.repository.appendCalls.map((call) => call.action.quantity)).toEqual([1, 2]);
    expect(p3Aggregate(h)).toMatchObject({ totalExitedQuantity: 3, remainingQuantity: 1 });
    await h.unmount();
  });

  it('closes to Flat when the Exit quantity equals remaining', async () => {
    const h = await p3Mount(p3Open(2, null));
    await act(async () => { await h.state().exit(2); });
    expect(h.repository.appendCalls[0].action).toMatchObject({ kind: 'exit', quantity: 2 });
    expect(p3Aggregate(h)).toBeNull();
    expect(h.state().projection?.closedTrades).toHaveLength(1);
    await h.unmount();
  });

  it('rejects an over-Exit without clamping or appending', async () => {
    const h = await p3Mount(p3Open(2, null));
    await act(async () => { await h.state().exit(3); });
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.runtime.executionCaptures).toBe(0);
    expect(p3Aggregate(h)).toMatchObject({ remainingQuantity: 2 });
    for (const invalid of [0, -1, 1.5]) {
      await act(async () => { await h.state().exit(invalid); });
    }
    expect(h.repository.appendCalls).toHaveLength(0);
    await h.unmount();
  });

  it('derives Exit eligibility from aggregate remaining, not the first Entry quantity', async () => {
    const built = appendBacktestAction(
      appendBacktestAction(p3Open(2, null), p3ExitAction(P3_EXIT_A, 2, 1, T0 + 60_000), p3Progress(T0 + 60_000), ISO),
      p3ScaleAction(P3_SCALE_A, 3, 3, T0 + 120_000), p3Progress(T0 + 120_000), ISO,
    );
    const h = await p3Mount(built);
    expect(p3Aggregate(h)).toMatchObject({ totalEntryQuantity: 5, totalExitedQuantity: 1, remainingQuantity: 4 });
    await act(async () => { await h.state().exit(5); });
    expect(h.repository.appendCalls).toHaveLength(0);
    await act(async () => { await h.state().exit(4); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toMatchObject({ kind: 'exit', quantity: 4 });
    expect(p3Aggregate(h)).toBeNull();
    await h.unmount();
  });

  it('exits the capture-time remaining quantity when no quantity is supplied', async () => {
    const built = appendBacktestAction(p3Open(2, null),
      p3ScaleAction(P3_SCALE_A, 2, 3, T0 + 60_000), p3Progress(T0 + 60_000), ISO);
    const h = await p3Mount(built);
    expect(p3Aggregate(h)).toMatchObject({ remainingQuantity: 5 });
    await act(async () => { await h.state().exit(); });
    expect(h.repository.appendCalls[0].action).toMatchObject({ kind: 'exit', quantity: 5 });
    expect(p3Aggregate(h)).toBeNull();
    await h.unmount();
  });
});

describe('B2e-f3c — protected manual Exit arbitration', () => {
  const NEW_STOP_ID = 'abababab-abab-4bab-8bab-abababababab';
  const NEW_TAKE_ID = 'acacacac-acac-4cac-8cac-acacacacacac';

  function appendConcurrentPartialExit(value: BacktestSession, actionId: string): BacktestSession {
    const open = projectBacktestSession(value, Number.MAX_SAFE_INTEGER).openAggregate!;
    return appendCertifiedManualExit(value, {
      actionId,
      expectedTradeId: open.tradeId,
      expectedSide: open.side,
      expectedRemainingQuantity: open.remainingQuantity,
      exitQuantity: 1,
      decisionUtcMs: T0,
      fill: {
        decisionUtcMs: T0, sourceBarStartUtcMs: T0 - 60_000,
        sourceBarCloseUtcMs: T0, price: 100, basis: 'revealed_1m_close',
      },
      clientCreatedAt: ISO,
      displayTimeframe: '1m',
      speed: 1,
      expectedProtectionEventCount: value.protectionEvents.length,
      expectedWorkingProtectiveOrderIds: workingProtectiveOrders(value.protectionEvents)
        .map((order) => order.protectiveOrderId),
    }, ISO);
  }

  async function mountManualExit(initial: BacktestSession, bars: HistoricalBar[]) {
    const reader = barReader(bars);
    const repository = new RepositoryStub([initial]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h);
    return { ...h, reader };
  }

  it('uses the direct certified path at E <= F, preserving a greater rewind frontier', async () => {
    const E = T0;
    const F = T0 + 180_000;
    const h = await mountManualExit(
      { ...protectedSession('long', ['stop_loss'], 2), conditionalOrderFrontierUtcMs: F },
      [{ t: T0 - 60_000, o: 100, h: 100, l: 100, c: 100, v: 1 }],
    );

    await act(async () => { await h.state().exit(1); });

    expect(h.reader.reads).toHaveLength(0);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.certifiedExitCalls).toHaveLength(1);
    expect(h.repository.certifiedExitCalls[0].command).toMatchObject({
      decisionUtcMs: E, exitQuantity: 1, certification: null,
    });
    expect(h.repository.sessions[0].cursorUtcMs).toBe(E);
    expect(h.repository.sessions[0].conditionalOrderFrontierUtcMs).toBe(F);
    expect(workingProtectiveOrders(h.repository.sessions[0].protectionEvents)).toHaveLength(1);
    await h.unmount();
  });

  it('scans exactly (F,E] and forwards the genuine capability by reference for partial Exit', async () => {
    const E = T0 + 180_000;
    const noTrigger = { t: T0 + 120_000, o: 100, h: 100, l: 100, c: 100, v: 1 };
    const h = await mountManualExit(
      { ...protectedSession('long', ['stop_loss'], 2), cursorUtcMs: T0 + 30_000 }, [noTrigger],
    );
    await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(h.reader.reads[0]).toMatchObject({ fromUtcMs: T0 - 60_000 + 1, toUtcMs: E - 60_000 + 1 });
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.certifiedExitCalls).toHaveLength(1);
    const raw = h.repository.certifiedExitRawCommands[0];
    expect(raw.certification).toBeDefined();
    expect(h.repository.certifiedExitCalls[0].command.certification).toBe(raw.certification);
    expect(h.repository.sessions[0].conditionalOrderFrontierUtcMs).toBe(E);
    expect(workingProtectiveOrders(h.repository.sessions[0].protectionEvents)).toHaveLength(1);
    await h.unmount();
  });

  for (const testCase of [
    { side: 'long', type: 'stop_loss' },
    { side: 'short', type: 'stop_loss' },
    { side: 'long', type: 'take_profit' },
    { side: 'short', type: 'take_profit' },
  ] as const) {
    it(`lets an earlier ${testCase.side} ${testCase.type} trigger supersede a partial manual Exit`, async () => {
      const E = T0 + 180_000;
      const bar = protectiveTriggerBar(testCase.side, testCase.type);
      const initial = protectedSession(testCase.side, [testCase.type], 2);
      const h = await mountManualExit(initial, [bar]);
      await h.setSnapshot({ nowUtcMs: E });

      await act(async () => { await h.state().exit(1); });

      expect(h.repository.protectiveTriggerCalls).toHaveLength(1);
      expect(h.repository.protectiveTriggerRawCommands[0].bar).toBe(bar);
      expect(h.repository.certifiedExitCalls).toHaveLength(0);
      expect(h.repository.appendCalls).toHaveLength(0);
      const durable = h.repository.sessions[0];
      expect(durable.cursorUtcMs).toBe(TRIGGER_UTC_MS);
      expect(h.runtime.getSnapshot().nowUtcMs).toBe(TRIGGER_UTC_MS);
      expect(durable.actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
      expect(durable.actions[durable.actions.length - 1]).toMatchObject({
        kind: 'exit', fill: { basis: 'protective_order_trigger', decisionUtcMs: TRIGGER_UTC_MS },
      });
      expect(h.state().safetyBlocked).toBe(false);
      await h.unmount();
    });
  }

  it('escalates protective_certification_required from the generic fast path exactly once', async () => {
    const initial = openSession();
    const protectedFresh = protectedSession();
    const repository = new RepositoryStub([initial]);
    repository.appendQueue.push(Promise.resolve({ ok: false,
      code: 'protective_certification_required', message: 'protective_certification_required' }));
    repository.appendHook = () => {
      repository.appendHook = undefined;
      repository.replace(protectedFresh);
    };
    const reader = barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h);
    await h.setSnapshot({ nowUtcMs: T0 + 60_000 });

    await act(async () => { await h.state().exit(); });

    expect(repository.appendCalls).toHaveLength(1);
    expect(repository.certifiedExitCalls).toHaveLength(1);
    expect(h.state().error).toBeNull();
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('delegates a certified full Exit and every protective cancellation to one durable write', async () => {
    const E = T0 + 60_000;
    const initial = protectedSession('long', ['stop_loss', 'take_profit'], 2);
    const h = await mountManualExit(initial, [{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]);
    await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(); });

    expect(h.repository.certifiedExitCalls).toHaveLength(1);
    expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
    const durable = h.repository.sessions[0];
    expect(durable.actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(workingProtectiveOrders(durable.protectionEvents)).toHaveLength(0);
    expect(durable.protectionEvents.filter((event) => event.kind === 'CANCELLED')).toHaveLength(2);
    expect(durable.cursorUtcMs).toBe(E);
    expect(durable.conditionalOrderFrontierUtcMs).toBe(E);
    await h.unmount();
  });

  it('uses direct certification at E == F for a full Exit without opening the reader', async () => {
    const E = T0 + 60_000;
    const base = protectedSession('long', ['stop_loss'], 2);
    const initial = { ...base, cursorUtcMs: E, conditionalOrderFrontierUtcMs: E };
    const openReader = vi.fn(async () => barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]));
    const h = await mountController([initial], new RepositoryStub([initial]), openReader);
    await select(h);

    await act(async () => { await h.state().exit(); });

    expect(openReader).not.toHaveBeenCalled();
    expect(h.repository.certifiedExitCalls).toHaveLength(1);
    expect(h.repository.certifiedExitCalls[0].command.certification).toBeNull();
    expect(h.repository.sessions[0].cursorUtcMs).toBe(E);
    expect(h.repository.sessions[0].conditionalOrderFrontierUtcMs).toBe(E);
    expect(workingProtectiveOrders(h.repository.sessions[0].protectionEvents)).toHaveLength(0);
    await h.unmount();
  });

  for (const landed of [true, false]) {
    it(`retries outcome_unknown with the identical certified command when ${landed ? 'landed' : 'not landed'}`, async () => {
      const E = T0 + 60_000;
      const initial = protectedSession('long', ['stop_loss'], 2);
      const repository = new RepositoryStub([initial]);
      let first = true;
      if (landed) {
        repository.certifiedExitHook = (command) => {
          if (!first) return;
          first = false;
          repository.replace(appendCertifiedManualExit(repository.sessions[0], command, ISO));
        };
      }
      repository.certifiedExitQueue = [Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' })];
      const h = await mountController([initial], repository,
        async () => barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]));
      await select(h); await h.setSnapshot({ nowUtcMs: E });

      await act(async () => { await h.state().exit(1); });

      expect(repository.certifiedExitCalls).toHaveLength(2);
      expect(repository.certifiedExitRawCommands[1]).toBe(repository.certifiedExitRawCommands[0]);
      expect(repository.certifiedExitRawCommands[1].certification)
        .toBe(repository.certifiedExitRawCommands[0].certification);
      expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
      expect(repository.sessions[0].revision).toBe(initial.revision + 1);
      await h.unmount();
    });
  }

  it('reclassifies protected to unprotected once and then uses ordinary appendAction', async () => {
    const E = T0 + 60_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.certifiedExitHook = () => {
      repository.certifiedExitHook = undefined;
      repository.replace(appendProtectiveOrderCancelled(repository.sessions[0],
        { protectiveOrderId: STOP_ID, tradeId: TID },
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    const h = await mountController([initial], repository,
      async () => barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]));
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.certifiedExitCalls).toHaveLength(1);
    expect(repository.appendCalls).toHaveLength(1);
    expect(repository.appendCalls[0].action.actionId)
      .not.toBe(repository.certifiedExitCalls[0].command.actionId);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('rescans from a fresh advanced frontier below E and discards the stale capability', async () => {
    const E = T0 + 180_000;
    const F2 = T0 + 60_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.certifiedExitHook = () => {
      repository.certifiedExitHook = undefined;
      const current = repository.sessions[0];
      repository.replace({ ...current, conditionalOrderFrontierUtcMs: F2,
        revision: current.revision + 1, updatedAt: ISO });
    };
    const reader = barReader([
      { t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 },
      { t: F2, o: 100, h: 100, l: 100, c: 100, v: 1 },
      { t: T0 + 120_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
    ]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.certifiedExitCalls).toHaveLength(2);
    expect(reader.reads).toHaveLength(2);
    expect(reader.reads.map((read) => read.fromUtcMs)).toEqual([
      T0 - 60_000 + 1, F2 - 60_000 + 1,
    ]);
    expect(repository.certifiedExitRawCommands[1].certification)
      .not.toBe(repository.certifiedExitRawCommands[0].certification);
    expect(repository.certifiedExitCalls[1].expectedRevision).toBe(initial.revision + 1);
    expect(repository.sessions[0].conditionalOrderFrontierUtcMs).toBe(E);
    await h.unmount();
  });

  it('reclassifies an advanced frontier covering E onto the direct path without rescanning or lowering F', async () => {
    const E = T0 + 180_000;
    const F2 = E + 60_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.certifiedExitHook = () => {
      repository.certifiedExitHook = undefined;
      const current = repository.sessions[0];
      repository.replace({ ...current, conditionalOrderFrontierUtcMs: F2,
        revision: current.revision + 1, updatedAt: ISO });
    };
    const reader = barReader([
      { t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 },
      { t: T0 + 120_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
    ]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(reader.reads).toHaveLength(1);
    expect(repository.certifiedExitCalls).toHaveLength(2);
    expect(repository.certifiedExitRawCommands[0].certification).toBeDefined();
    expect(repository.certifiedExitRawCommands[1].certification).toBeNull();
    expect(repository.certifiedExitRawCommands[1].actionId)
      .not.toBe(repository.certifiedExitRawCommands[0].actionId);
    expect(repository.sessions[0].conditionalOrderFrontierUtcMs).toBe(F2);
    await h.unmount();
  });

  it('reclassifies a quantity change, rescans Q2 truth, and never retargets the stale Q1 command', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 3);
    const repository = new RepositoryStub([initial]);
    repository.certifiedExitHook = () => {
      repository.certifiedExitHook = undefined;
      repository.replace(appendConcurrentPartialExit(repository.sessions[0],
        'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'));
    };
    const reader = barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(reader.reads).toHaveLength(2);
    expect(repository.certifiedExitCalls).toHaveLength(2);
    expect(repository.certifiedExitCalls.map((call) => call.command.expectedRemainingQuantity)).toEqual([3, 2]);
    expect(repository.certifiedExitRawCommands[1].actionId)
      .not.toBe(repository.certifiedExitRawCommands[0].actionId);
    expect(repository.certifiedExitRawCommands[1].certification)
      .not.toBe(repository.certifiedExitRawCommands[0].certification);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(2);
    await h.unmount();
  });

  it('reclassifies a trigger after Q1 changes and executes only a fresh Q2 protective command', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 3);
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = () => {
      repository.protectiveTriggerHook = undefined;
      repository.replace(appendConcurrentPartialExit(repository.sessions[0],
        'dededede-dede-4ede-8ede-dededededede'));
    };
    const reader = barReader([protectiveTriggerBar('long', 'stop_loss')]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(reader.reads).toHaveLength(2);
    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerCalls.map((call) => call.command.expectedRemainingQuantity)).toEqual([3, 2]);
    expect(repository.protectiveTriggerRawCommands[1]).not.toBe(repository.protectiveTriggerRawCommands[0]);
    expect(repository.protectiveTriggerRawCommands[1].actionId)
      .not.toBe(repository.protectiveTriggerRawCommands[0].actionId);
    expect(repository.certifiedExitCalls).toHaveLength(0);
    expect(repository.sessions[0].cursorUtcMs).toBe(TRIGGER_UTC_MS);
    await h.unmount();
  });

  it('reclassifies a changed sibling identity and never retargets the stale trigger command', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss', 'take_profit'], 2);
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = () => {
      repository.protectiveTriggerHook = undefined;
      const cancelled = appendProtectiveOrderCancelled(repository.sessions[0],
        { protectiveOrderId: TAKE_ID, tradeId: TID },
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
      repository.replace(appendProtectiveOrderCreated(cancelled, {
        protectiveOrderId: NEW_TAKE_ID, tradeId: TID, type: 'take_profit', price: 102,
        capturedReferencePrice: 100,
      }, { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    const reader = barReader([protectiveTriggerBar('long', 'stop_loss')]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(reader.reads).toHaveLength(2);
    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerCalls.map((call) =>
      call.command.expectedSiblingProtectiveOrderId)).toEqual([TAKE_ID, NEW_TAKE_ID]);
    expect(repository.protectiveTriggerRawCommands[1]).not.toBe(repository.protectiveTriggerRawCommands[0]);
    expect(repository.protectiveTriggerRawCommands[1].actionId)
      .not.toBe(repository.protectiveTriggerRawCommands[0].actionId);
    expect(repository.certifiedExitCalls).toHaveLength(0);
    expect(repository.appendCalls).toHaveLength(0);
    expect(repository.sessions[0].cursorUtcMs).toBe(TRIGGER_UTC_MS);
    await h.unmount();
  });

  it('rejects an old-set certificate, rescans the replacement protective identity, and applies only the new set', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.certifiedExitHook = () => {
      repository.certifiedExitHook = undefined;
      const cancelled = appendProtectiveOrderCancelled(repository.sessions[0],
        { protectiveOrderId: STOP_ID, tradeId: TID },
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
      repository.replace(appendProtectiveOrderCreated(cancelled, {
        protectiveOrderId: NEW_STOP_ID, tradeId: TID, type: 'stop_loss', price: 98,
        capturedReferencePrice: 100,
      }, { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    const reader = barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(reader.reads).toHaveLength(2);
    expect(repository.certifiedExitCalls).toHaveLength(2);
    expect(repository.certifiedExitCalls[0].command.expectedWorkingProtectiveOrderIds).toEqual([STOP_ID]);
    expect(repository.certifiedExitCalls[1].command.expectedWorkingProtectiveOrderIds).toEqual([NEW_STOP_ID]);
    expect(repository.certifiedExitRawCommands[1].certification)
      .not.toBe(repository.certifiedExitRawCommands[0].certification);
    expect(workingProtectiveOrders(repository.sessions[0].protectionEvents)
      .map((order) => order.protectiveOrderId)).toEqual([NEW_STOP_ID]);
    await h.unmount();
  });

  it('retries an unchanged ambiguous trigger command exactly and performs one real protective write', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerQueue = [
      Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' }),
    ];
    const reader = barReader([protectiveTriggerBar('long', 'stop_loss')]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerRawCommands[1]).toBe(repository.protectiveTriggerRawCommands[0]);
    expect(reader.reads).toHaveLength(1);
    expect(repository.certifiedExitCalls).toHaveLength(0);
    expect(repository.appendCalls).toHaveLength(0);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(repository.sessions[0].cursorUtcMs).toBe(TRIGGER_UTC_MS);
    await h.unmount();
  });

  it('reclassifies an ambiguous trigger after its leg is cancelled and uses fresh unprotected truth', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = () => {
      repository.protectiveTriggerHook = undefined;
      repository.replace(appendProtectiveOrderCancelled(repository.sessions[0],
        { protectiveOrderId: STOP_ID, tradeId: TID },
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    repository.protectiveTriggerQueue = [
      Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' }),
    ];
    const reader = barReader([protectiveTriggerBar('long', 'stop_loss')]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerRawCommands[1]).toBe(repository.protectiveTriggerRawCommands[0]);
    expect(repository.appendCalls).toHaveLength(1);
    expect(repository.certifiedExitCalls).toHaveLength(0);
    expect(reader.reads).toHaveLength(1);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('discards an ambiguous stale manual capability, then stops on the next semantic conflict', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 3);
    const repository = new RepositoryStub([initial]);
    let call = 0;
    repository.certifiedExitHook = () => {
      call += 1;
      if (call === 1) {
        repository.replace(appendConcurrentPartialExit(repository.sessions[0],
          'efefefef-efef-4fef-8fef-efefefefefef'));
      } else if (call === 3) {
        const current = repository.sessions[0];
        repository.replace({ ...current, revision: current.revision + 1, updatedAt: ISO });
      }
    };
    repository.certifiedExitQueue = [
      Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' }),
    ];
    const reader = barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.certifiedExitCalls).toHaveLength(3);
    expect(repository.certifiedExitRawCommands[1]).toBe(repository.certifiedExitRawCommands[0]);
    expect(repository.certifiedExitRawCommands[2]).not.toBe(repository.certifiedExitRawCommands[0]);
    expect(repository.certifiedExitRawCommands[2].certification)
      .not.toBe(repository.certifiedExitRawCommands[0].certification);
    expect(reader.reads).toHaveLength(2);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });

  it('permits only one protected semantic reclassification and fails safely on the second conflict', async () => {
    const E = T0 + 60_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.certifiedExitQueue = [
      Promise.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' }),
      Promise.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' }),
    ];
    const reader = barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.certifiedExitCalls).toHaveLength(2);
    expect(reader.reads).toHaveLength(2);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });

  it('fails closed when the protective scan fails and never falls back to generic Exit', async () => {
    const E = T0 + 60_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const reader = barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }], true);
    const h = await mountController([initial], new RepositoryStub([initial]), async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(h.repository.certifiedExitCalls).toHaveLength(0);
    expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.sessions[0].cursorUtcMs).toBe(T0);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });

  it('rejects a non-certifying no_trigger result without fabricating frontier authority or falling back', async () => {
    const E = T0 + 60_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const scan = vi.spyOn(protectiveOrderResolver, 'scanProtectiveOrdersForward')
      .mockResolvedValueOnce({ kind: 'no_trigger' });
    const reader = barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]);
    const h = await mountController([initial], new RepositoryStub([initial]), async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(scan).toHaveBeenCalledTimes(1);
    expect(h.repository.certifiedExitCalls).toHaveLength(0);
    expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.sessions[0].conditionalOrderFrontierUtcMs).toBe(T0);
    expect(h.repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(true);
    scan.mockRestore();
    await h.unmount();
  });

  it('fails closed when protective availability changes during the scan', async () => {
    const E = T0 + 60_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    let availabilityCall = 0;
    const reader: HistoricalBarReader = {
      async getLocalAvailability() {
        availabilityCall += 1;
        return {
          available: true as const,
          observedFirstUtcMs: T0,
          observedLastUtcMs: availabilityCall === 1 ? T0 : T0 + 60_000,
          observedDays: ['2023-11-14'],
        };
      },
      async readBars() { return productionRead([]); },
    };
    const h = await mountController([initial], new RepositoryStub([initial]), async () => reader);
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(availabilityCall).toBe(2);
    expect(h.repository.certifiedExitCalls).toHaveLength(0);
    expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.sessions[0].conditionalOrderFrontierUtcMs).toBe(T0);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });

  it('recovers an ambiguous landed trigger without writing the superseded manual Exit', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    let first = true;
    repository.protectiveTriggerHook = (command) => {
      if (!first) return;
      first = false;
      repository.replace(appendProtectiveTrigger(repository.sessions[0], command, ISO));
    };
    repository.protectiveTriggerQueue = [
      Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' }),
    ];
    const bar = protectiveTriggerBar('long', 'stop_loss');
    const h = await mountController([initial], repository, async () => barReader([bar]));
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerRawCommands[1]).toBe(repository.protectiveTriggerRawCommands[0]);
    expect(repository.certifiedExitCalls).toHaveLength(0);
    expect(repository.appendCalls).toHaveLength(0);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(repository.sessions[0].cursorUtcMs).toBe(TRIGGER_UTC_MS);
    await h.unmount();
  });

  it('adopts a concurrent protective close at T and does not retry the stale trigger or manual Exit', async () => {
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = (command) => {
      repository.protectiveTriggerHook = undefined;
      repository.replace(appendProtectiveTrigger(repository.sessions[0], {
        ...command,
        actionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        clientCreatedAt: ISO,
      }, ISO));
    };
    const h = await mountController([initial], repository,
      async () => barReader([protectiveTriggerBar('long', 'stop_loss')]));
    await select(h); await h.setSnapshot({ nowUtcMs: E });

    await act(async () => { await h.state().exit(1); });

    expect(repository.protectiveTriggerCalls).toHaveLength(1);
    expect(repository.certifiedExitCalls).toHaveLength(0);
    expect(repository.appendCalls).toHaveLength(0);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    expect(h.state().activeSession?.cursorUtcMs).toBe(TRIGGER_UTC_MS);
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(TRIGGER_UTC_MS);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('uses a distinct automatic trigger identity and persists no manual action identity', async () => {
    const MANUAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const AUTOMATIC_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const E = T0 + 180_000;
    const initial = protectedSession('long', ['stop_loss'], 2);
    const h = await mountManualExit(initial, [protectiveTriggerBar('long', 'stop_loss')]);
    await h.setSnapshot({ nowUtcMs: E });
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID')
      .mockReturnValueOnce(MANUAL_ID).mockReturnValueOnce(AUTOMATIC_ID);

    await act(async () => { await h.state().exit(1); });

    expect(h.repository.protectiveTriggerCalls[0].command.actionId).toBe(AUTOMATIC_ID);
    expect(h.repository.sessions[0].actions.some((candidate) => candidate.actionId === MANUAL_ID)).toBe(false);
    expect(h.repository.sessions[0].actions.some((candidate) => candidate.actionId === AUTOMATIC_ID)).toBe(true);
    uuid.mockRestore();
    await h.unmount();
  });

  it('re-establishes the production runtime at T and never checkpoints the superseded E', async () => {
    const E = T0 + 180_000;
    const initial = { ...protectedSession('long', ['stop_loss'], 2), cursorUtcMs: E };
    const repository = new RepositoryStub([initial]);
    const bars = [
      protectiveTriggerBar('long', 'stop_loss'),
      { t: T0 + 60_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
      { t: T0 + 120_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
    ];
    const h = await mountProductionController(
      initial, repository, undefined, barReader(bars),
    );
    await h.select();

    await act(async () => { await h.state().exit(1); });
    await act(async () => { await vi.advanceTimersByTimeAsync(REPLAY_CHECKPOINT_INTERVAL_MS); });

    expect(repository.protectiveTriggerCalls).toHaveLength(1);
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(TRIGGER_UTC_MS);
    expect(repository.saveCalls.some((call) => call.progress.cursorUtcMs === E)).toBe(false);
    expect(repository.sessions[0].cursorUtcMs).toBe(TRIGGER_UTC_MS);
    expect(repository.certifiedExitCalls).toHaveLength(0);
    expect(repository.appendCalls).toHaveLength(0);
    await h.unmount();
  });

  it('does not activate protected Scale-In orchestration', async () => {
    const initial = protectedSession();
    const openReader = vi.fn(async () => barReader([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 }]));
    const h = await mountController([initial], new RepositoryStub([initial]), openReader);
    await select(h);

    await act(async () => { await h.state().enter('long', 1, null); });

    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.certifiedExitCalls).toHaveLength(0);
    expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(openReader).not.toHaveBeenCalled();
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });
});

describe('B2c Phase 3 — Complete barrier uses aggregate state', () => {
  it('rejects Complete while aggregate remaining is above zero', async () => {
    const h = await p3Mount(p3Open(3, null));
    await act(async () => { await h.state().exit(1); });
    expect(p3Aggregate(h)).toMatchObject({ remainingQuantity: 2 });
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(0);
    expect(h.runtime.completionCaptures).toBe(0);
    expect(h.state().activeSession?.status).toBe('active');
    await h.unmount();
  });

  it('allows Complete only after the verified final Exit', async () => {
    const h = await p3Mount(p3Open(3, null));
    await act(async () => { await h.state().exit(1); });
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(0);
    await act(async () => { await h.state().exit(2); });
    expect(p3Aggregate(h)).toBeNull();
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(1);
    expect(h.state().activeSession?.status).toBe('completed');
    await h.unmount();
  });
});

describe('B2c Phase 3 — candidate immutability and command barrier', () => {
  it('freezes the Scale-In candidate across an in-flight checkpoint', async () => {
    const initial = p3Open(2, 99);
    const h = await mountController([initial]);
    await select(h);
    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await h.setSnapshot({ timeframe: '5m', speed: 2 });
    await startCheckpoint(h, T0 + 60_000, save);
    h.runtime.fillPrice = 101.25;
    await h.setSnapshot({ nowUtcMs: T0 + 120_000, timeframe: '15m', speed: 30 });
    const { pending } = await begin(() => h.state().enter('long', 3, null));
    expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);

    h.runtime.fillPrice = 999;
    const checkpoint = { ...initial, cursorUtcMs: T0 + 60_000, displayTimeframe: '5m' as const,
      speed: 2 as const, revision: 3, updatedAt: '2026-08-14T12:01:00.000Z' };
    h.repository.replace(checkpoint);
    await finish(pending, () => save.resolve({ ok: true, value: checkpoint }));

    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toMatchObject({
      kind: 'entry', side: 'long', quantity: 3, tradeId: TID, initialStopPrice: 99, sequence: 2,
      fill: {
        decisionUtcMs: T0 + 120_000, sourceBarStartUtcMs: T0 + 60_000,
        sourceBarCloseUtcMs: T0 + 120_000, price: 101.25, basis: 'revealed_1m_close',
      },
    });
    await h.unmount();
  });

  it('freezes a partial-Exit candidate across an in-flight checkpoint', async () => {
    const initial = p3Open(3, null);
    const h = await mountController([initial]);
    await select(h);
    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await startCheckpoint(h, T0 + 60_000, save);
    h.runtime.fillPrice = 97.25;
    await h.setSnapshot({ nowUtcMs: T0 + 120_000 });
    const { pending } = await begin(() => h.state().exit(2));
    h.runtime.fillPrice = 55;
    const checkpoint = { ...initial, cursorUtcMs: T0 + 60_000, revision: 3, updatedAt: '2026-08-14T12:01:00.000Z' };
    h.repository.replace(checkpoint);
    await finish(pending, () => save.resolve({ ok: true, value: checkpoint }));

    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toMatchObject({
      kind: 'exit', quantity: 2, tradeId: TID, sequence: 2,
      fill: { decisionUtcMs: T0 + 120_000, price: 97.25 },
    });
    await h.unmount();
  });

  it('keeps a captured Exit quantity when durable state later makes it invalid', async () => {
    const h = await p3Mount(p3Open(2, null));
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(2));
    expect(h.repository.appendCalls).toHaveLength(1);
    const submitted = clone(h.repository.appendCalls[0].action);
    expect(submitted).toMatchObject({ kind: 'exit', quantity: 2 });

    await finish(pending, () => append.resolve({ ok: false, code: 'stale_revision', message: 'stale' }));
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toEqual(submitted);
    expect(h.state().safetyBlocked).toBe(true);
    await act(async () => { await h.state().exit(1); });
    expect(h.repository.appendCalls).toHaveLength(1);
    await h.unmount();
  });

  it('keeps the captured tradeId when a competing final Exit closes the trade', async () => {
    const initial = p3Open(2, null);
    const h = await p3Mount(initial);
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().enter('long', 3, null));
    const submitted = clone(h.repository.appendCalls[0].action);
    expect(submitted).toMatchObject({ kind: 'entry', tradeId: TID, quantity: 3 });

    const closed = appendBacktestAction(initial, p3ExitAction(P3_EXIT_A, 2, 2, T0), p3Progress(T0), ISO);
    h.repository.replace(closed);
    await finish(pending, () => append.resolve({ ok: false, code: 'stale_revision', message: 'stale' }));

    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toEqual(submitted);
    expect(h.repository.appendCalls[0].action.tradeId).toBe(TID);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });

  it('admits at most one canonical command from rapid mixed Scale-In and Exit clicks', async () => {
    for (const second of ['scale', 'exit'] as const) {
      const h = await p3Mount(p3Open(4, null));
      const append = deferred<BacktestRepositoryResult<BacktestSession>>();
      h.repository.appendQueue.push(append.promise);
      const { pending } = await begin(() => h.state().enter('long', 1, null));
      await act(async () => {
        await (second === 'scale' ? h.state().enter('long', 1, null) : h.state().exit(1));
      });
      expect(h.repository.appendCalls).toHaveLength(1);
      expect(h.runtime.executionCaptures).toBe(1);
      const committed = appendBacktestAction(p3Open(4, null), h.repository.appendCalls[0].action,
        h.repository.appendCalls[0].progress, ISO);
      h.repository.replace(committed);
      await finish(pending, () => append.resolve({ ok: true, value: committed }));
      expect(h.repository.appendCalls).toHaveLength(1);
      await h.unmount();
    }
  });

  it('admits at most one canonical command from rapid Exit clicks', async () => {
    const h = await p3Mount(p3Open(4, null));
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(1));
    await act(async () => { await h.state().exit(1); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.runtime.executionCaptures).toBe(1);
    const committed = appendBacktestAction(p3Open(4, null), h.repository.appendCalls[0].action,
      h.repository.appendCalls[0].progress, ISO);
    h.repository.replace(committed);
    await finish(pending, () => append.resolve({ ok: true, value: committed }));
    await h.unmount();
  });

  it('prevents Complete from bypassing an unresolved action barrier', async () => {
    const h = await p3Mount(p3Open(2, null));
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(2));
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(0);
    expect(h.runtime.completionCaptures).toBe(0);
    const committed = appendBacktestAction(p3Open(2, null), h.repository.appendCalls[0].action,
      h.repository.appendCalls[0].progress, ISO);
    h.repository.replace(committed);
    await finish(pending, () => append.resolve({ ok: true, value: committed }));
    expect(h.state().projection?.openAggregate).toBeNull();
    await h.unmount();
  });
});

describe('B2c Phase 3 — outcome_unknown recovery keeps candidate identity', () => {
  it('adopts the exact committed Scale-In candidate without a new identity', async () => {
    const initial = p3Open(2, 99);
    const h = await p3Mount(initial);
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().enter('long', 3, null));
    const submitted = clone(h.repository.appendCalls[0].action);
    await finish(pending, () => append.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
    expect(h.state().safetyBlocked).toBe(true);

    const committed = appendBacktestAction(initial, submitted, h.repository.appendCalls[0].progress, ISO);
    h.repository.replace(committed);
    await act(async () => { await h.state().recover(); });

    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().activeSession?.actions).toHaveLength(2);
    expect(h.state().activeSession?.actions[1]).toEqual(submitted);
    expect(h.state().projection?.openAggregate).toMatchObject({ tradeId: TID, remainingQuantity: 5 });
    await h.unmount();
  });

  it('releases an absent partial-Exit candidate and requires fresh intent', async () => {
    const initial = p3Open(3, null);
    const h = await p3Mount(initial);
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(1));
    const submitted = clone(h.repository.appendCalls[0].action);
    await finish(pending, () => append.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
    expect(h.state().safetyBlocked).toBe(true);

    await act(async () => { await h.state().recover(); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().activeSession?.actions).toHaveLength(1);
    expect(h.state().activeSession?.actions.some((item) => item.actionId === submitted.actionId)).toBe(false);

    await act(async () => { await h.state().exit(1); });
    expect(h.repository.appendCalls).toHaveLength(2);
    expect(h.repository.appendCalls[1].action.actionId).not.toBe(submitted.actionId);
    await h.unmount();
  });
});

/** Durable scaled history: Entry 2 @T0 → Scale In 1 @T0+60s → Partial Exit 1 @T0+120s. */
function p5Scaled(): BacktestSession {
  return appendBacktestAction(
    appendBacktestAction(p3Open(2, null), p3ScaleAction(P3_SCALE_A, 2, 1, T0 + 60_000), p3Progress(T0 + 60_000), ISO),
    p3ExitAction(P3_EXIT_A, 3, 1, T0 + 120_000), p3Progress(T0 + 120_000), ISO,
  );
}

describe('B2c Phase 5 — checkpoint failure abandons a captured candidate', () => {
  for (const kind of ['scale', 'exit'] as const) {
    it(`abandons a captured ${kind} candidate when the preceding checkpoint fails`, async () => {
      const initial = p3Open(3, null);
      const h = await mountController([initial]);
      await select(h);
      const save = deferred<BacktestRepositoryResult<BacktestSession>>();
      await startCheckpoint(h, T0 + 60_000, save);
      h.runtime.fillPrice = 101.25;
      await h.setSnapshot({ nowUtcMs: T0 + 120_000 });

      const { pending } = await begin(() => (kind === 'scale'
        ? h.state().enter('long', 2, null) : h.state().exit(2)));
      expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);

      await finish(pending, () => save.resolve({ ok: false, code: 'write_failed', message: 'w' }));

      expect(h.repository.appendCalls).toHaveLength(0);
      expect(h.state().safetyBlocked).toBe(true);
      expect(h.state().activeSession).toEqual(initial);
      expect(h.runtime.pause).toHaveBeenCalled();

      // No automatic retry, and the captured fill is never reused.
      await act(async () => {
        await (kind === 'scale' ? h.state().enter('long', 2, null) : h.state().exit(2));
      });
      expect(h.repository.appendCalls).toHaveLength(0);
      expect(h.runtime.beginExecutionCommand).toHaveBeenCalledTimes(1);
      await h.unmount();
    });
  }
});

describe('B2c Phase 5 — definite persistence failures never publish a candidate', () => {
  for (const code of ['write_failed', 'quota_exceeded', 'verification_failed'] as const) {
    it(`retains the last verified session when a Scale In fails with ${code}`, async () => {
      const initial = p3Open(2, 99);
      const h = await p3Mount(initial);
      const append = deferred<BacktestRepositoryResult<BacktestSession>>();
      h.repository.appendQueue.push(append.promise);
      const { pending } = await begin(() => h.state().enter('long', 3, null));
      const submitted = clone(h.repository.appendCalls[0].action);

      await finish(pending, () => append.resolve({ ok: false, code, message: code }));

      expect(h.state().safetyBlocked).toBe(true);
      expect(h.state().activeSession).toEqual(initial);
      expect(h.state().projection?.openAggregate?.remainingQuantity).toBe(2);
      expect(h.repository.appendCalls).toHaveLength(1);
      expect(h.repository.appendCalls[0].action).toEqual(submitted);
      expect(h.runtime.setSessionSafetyBlock).toHaveBeenCalledWith(true);
      await h.unmount();
    });
  }

  it('retains the last verified session when a Partial Exit fails definitively', async () => {
    const initial = p3Open(3, null);
    const h = await p3Mount(initial);
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(1));
    await finish(pending, () => append.resolve({ ok: false, code: 'write_failed', message: 'w' }));

    expect(h.state().safetyBlocked).toBe(true);
    expect(h.state().activeSession).toEqual(initial);
    expect(h.repository.appendCalls).toHaveLength(1);
    await h.unmount();
  });
});

describe('B2c Phase 5 — outcome_unknown collision stays safety-blocked', () => {
  for (const kind of ['scale', 'exit'] as const) {
    it(`keeps the ${kind} candidate blocked when hydration finds a conflicting identity`, async () => {
      const initial = p3Open(3, null);
      const h = await p3Mount(initial);
      const append = deferred<BacktestRepositoryResult<BacktestSession>>();
      h.repository.appendQueue.push(append.promise);
      const { pending } = await begin(() => (kind === 'scale'
        ? h.state().enter('long', 2, null) : h.state().exit(2)));
      const submitted = clone(h.repository.appendCalls[0].action);
      await finish(pending, () => append.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
      expect(h.state().safetyBlocked).toBe(true);

      // Same actionId committed with different canonical content.
      const conflicting = kind === 'scale'
        ? { ...submitted, quantity: 1 } as BacktestAction
        : { ...submitted, quantity: 1 } as BacktestAction;
      const committed = appendBacktestAction(initial, conflicting,
        h.repository.appendCalls[0].progress, ISO);
      h.repository.replace(committed);

      await act(async () => { await h.state().recover(); });

      expect(h.state().safetyBlocked).toBe(true);
      expect(h.state().error).toContain('conflicts');
      expect(h.repository.appendCalls).toHaveLength(1);
      await h.unmount();
    });
  }
});

describe('B2c Phase 5 — competing scale changes never reshape a captured Exit', () => {
  it('keeps the captured Exit exact when a competing Scale In changes remaining first', async () => {
    const initial = p3Open(2, null);
    const h = await p3Mount(initial);
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(2));
    const submitted = clone(h.repository.appendCalls[0].action);
    expect(submitted).toMatchObject({ kind: 'exit', quantity: 2, tradeId: TID });

    // Competing Scale In lands first, so remaining becomes 5.
    const competing = appendBacktestAction(initial, p3ScaleAction(P3_SCALE_A, 2, 3, T0), p3Progress(T0), ISO);
    h.repository.replace(competing);
    await finish(pending, () => append.resolve({ ok: false, code: 'stale_revision', message: 'stale' }));

    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toEqual(submitted);
    expect(h.repository.appendCalls[0].action.quantity).toBe(2);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });
});

describe('B2c Phase 5 — rewind blocks every scaled command', () => {
  it('blocks Scale In, Partial Exit, final Exit, and Complete below the high-water mark', async () => {
    const durable = p5Scaled();
    const h = await mountController([durable]);
    await select(h);
    await h.setSnapshot({ nowUtcMs: T0 + 60_000 });
    expect(h.state().projection?.rewound).toBe(true);
    const bytesBefore = clone(h.repository.sessions);

    await act(async () => {
      await h.state().enter('long', 1, null);
      await h.state().exit(1);
      await h.state().exit(2);
      await h.state().complete();
    });

    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.repository.completeCalls).toHaveLength(0);
    expect(h.runtime.executionCaptures).toBe(0);
    expect(h.runtime.completionCaptures).toBe(0);
    expect(h.repository.sessions).toEqual(bytesBefore);
    expect(h.state().activeSession?.actions).toHaveLength(3);

    // At the exact high-water mark, eligibility returns through the normal pipeline.
    await h.setSnapshot({ nowUtcMs: T0 + 120_000 });
    expect(h.state().projection?.rewound).toBe(false);
    await act(async () => { await h.state().exit(2); });
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0].action).toMatchObject({ kind: 'exit', quantity: 2, tradeId: TID });
    expect(h.state().projection?.openAggregate).toBeNull();
    await h.unmount();
  });
});

describe('B2c Phase 5 — owner switch suppresses stale publication', () => {
  for (const kind of ['scale', 'exit'] as const) {
    it(`never publishes a resolved ${kind} result into a new owner's state`, async () => {
      const initial = p3Open(3, null);
      const h = await mountController([initial]);
      await select(h);
      const priorRepository = h.repository;
      const append = deferred<BacktestRepositoryResult<BacktestSession>>();
      priorRepository.appendQueue.push(append.promise);
      const { pending } = await begin(() => (kind === 'scale'
        ? h.state().enter('long', 2, null) : h.state().exit(1)));
      expect(priorRepository.appendCalls).toHaveLength(1);
      const submitted = clone(priorRepository.appendCalls[0].action);

      await h.render(OWNER_B, new RepositoryStub([]));
      expect(h.state().activeSession).toBeNull();
      expect(h.state().sessions).toEqual([]);

      const committed = appendBacktestAction(initial, submitted,
        priorRepository.appendCalls[0].progress, ISO);
      await finish(pending, () => append.resolve({ ok: true, value: committed }));

      expect(h.state().activeSession).toBeNull();
      expect(h.state().sessions).toEqual([]);
      expect(h.state().safetyBlocked).toBe(false);
      expect(h.repository.appendCalls).toHaveLength(0);
      expect(priorRepository.appendCalls).toHaveLength(1);
      await h.unmount();
    });
  }

  it('does not let a stale recovery overwrite the new owner state', async () => {
    const initial = p3Open(2, null);
    const h = await mountController([initial]);
    await select(h);
    const priorRepository = h.repository;
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    priorRepository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(1));
    await finish(pending, () => append.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
    expect(h.state().safetyBlocked).toBe(true);

    await h.render(OWNER_B, new RepositoryStub([]));
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().activeSession).toBeNull();

    await act(async () => { await h.state().recover(); });
    expect(h.state().activeSession).toBeNull();
    expect(h.state().sessions).toEqual([]);
    expect(priorRepository.appendCalls).toHaveLength(1);
    await h.unmount();
  });
});

describe('B2c Phase 5 — Complete never bypasses or manufactures an Exit', () => {
  it('rejects Complete while open, then succeeds only after the verified final Exit', async () => {
    const h = await p3Mount(p3Open(3, null));
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(0);
    expect(h.repository.appendCalls).toHaveLength(0);

    await act(async () => { await h.state().exit(1); });
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(0);
    expect(h.state().projection?.openAggregate?.remainingQuantity).toBe(2);

    await act(async () => { await h.state().exit(2); });
    expect(h.state().projection?.openAggregate).toBeNull();
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(1);
    expect(h.repository.appendCalls).toHaveLength(2);
    expect(h.state().activeSession?.status).toBe('completed');
    await h.unmount();
  });

  it('holds Complete behind an unresolved final Exit without capturing completion', async () => {
    const h = await p3Mount(p3Open(2, null));
    const append = deferred<BacktestRepositoryResult<BacktestSession>>();
    h.repository.appendQueue.push(append.promise);
    const { pending } = await begin(() => h.state().exit(2));
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(0);
    expect(h.runtime.completionCaptures).toBe(0);

    const committed = appendBacktestAction(p3Open(2, null), h.repository.appendCalls[0].action,
      h.repository.appendCalls[0].progress, ISO);
    h.repository.replace(committed);
    await finish(pending, () => append.resolve({ ok: true, value: committed }));

    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(1);
    await h.unmount();
  });
});

/**
 * B2e-c3 — controller orchestration of forward pending-order resolution.
 *
 * ACCEPTED INTERIM LIMITATION, pinned by
 * `does not permanently forget a trigger crossed by an order created after a
 * fresh read` below: none of this linearizes a forward movement against a
 * pending-order CREATE another tab commits after the fresh read and before the
 * runtime publishes the target. A later cross-tab linearization checkpoint owns
 * that race, and must land before any user-reachable pending-order creation
 * command is exposed. What is proven here is narrower and different: a trigger
 * crossed during such a race is DETECTED on a later interval rather than
 * permanently forgotten.
 */
describe('B2e-c3 — forward resolver installation', () => {
  it('installs one stable resolver on active-session presence alone', async () => {
    const h = await mountController([session()]);
    expect(h.runtime.forwardResolverCalls).toHaveLength(0);

    await select(h);
    expect(h.runtime.forwardResolverCalls).toHaveLength(1);
    const installed = h.runtime.forwardResolver;
    expect(typeof installed).toBe('function');
    // No local working order, yet the port is installed: local state is never
    // the authority for whether an order exists.
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);

    await h.setSnapshot({ nowUtcMs: T0 + 1 });
    await h.setSnapshot({});
    expect(h.runtime.forwardResolverCalls).toHaveLength(1);
    expect(h.runtime.forwardResolver).toBe(installed);

    await act(async () => { await h.state().leaveSession(); });
    expect(h.runtime.forwardResolverCalls).toHaveLength(2);
    expect(h.runtime.forwardResolver).toBeNull();
    await h.unmount();
  });

  it('keeps the same resolver installed across a locally committed fill', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    const installed = h.runtime.forwardResolver;

    h.repository.replace(orderSession());
    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(h.state().activeSession?.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    // The local working order is gone, and the port is untouched: an uninstall
    // here would cancel the very reestablish this fill just settled.
    expect(h.runtime.forwardResolverCalls).toHaveLength(1);
    expect(h.runtime.forwardResolver).toBe(installed);
    await h.unmount();
  });
});

describe('B2e-f3b-b — unified conditional forward orchestration', () => {
  async function mountProtected(
    initial: BacktestSession, bars: HistoricalBar[], repository = new RepositoryStub([initial]),
  ) {
    const reader = barReader(bars);
    const h = await mountController([initial], repository, async () => reader);
    await select(h);
    reader.reads.length = 0;
    repository.frontierCalls.length = 0;
    return { ...h, reader };
  }

  it('dispatches Flat + pending only to pending and Open + protection only to protective', async () => {
    const pending = await mountController([orderSession()], new RepositoryStub([orderSession()]),
      async () => barReader(PENDING_BARS));
    await select(pending);
    await act(async () => { await pending.runtime.resolveForward(T0, T0 + 120_000); });
    expect(pending.repository.fillCalls).toHaveLength(1);
    expect(pending.repository.protectiveTriggerCalls).toHaveLength(0);
    await pending.unmount();

    const bar = protectiveTriggerBar('long', 'stop_loss');
    const protective = await mountProtected(protectedSession(), [bar]);
    const outcome = await act(async () => protective.runtime.resolveForward(T0, T0 + 120_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(protective.repository.fillCalls).toHaveLength(0);
    expect(protective.repository.protectiveTriggerCalls).toHaveLength(1);
    await protective.unmount();
  });

  it('keeps the no-conditional no-close path write-free and allocation-free', async () => {
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    const reader = barReader([protectiveTriggerBar('long', 'stop_loss')]);
    const h = await mountController([session()], new RepositoryStub([session()]),
      async () => reader);
    await select(h);
    uuid.mockClear();
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 30_000));
    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.repository.fillCalls).toHaveLength(0);
    expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(h.repository.frontierCalls).toHaveLength(0);
    expect(reader.availabilityCalls).toBe(2);
    expect(uuid).not.toHaveBeenCalled();
    uuid.mockRestore();
    await h.unmount();
  });

  it('fails closed on impossible cross-family and Flat + protection states', async () => {
    const dual: BacktestSession = {
      ...protectedSession(),
      orderEvents: [{ kind: 'created', orderId: OID, eventUtcMs: T0,
        type: 'buy_limit', price: 90, quantity: 1 }],
    };
    const flatProtected: BacktestSession = {
      ...session(), protectionEvents: protectedSession().protectionEvents,
    };
    for (const invalid of [dual, flatProtected]) {
      const h = await mountController([invalid], new RepositoryStub([invalid]),
        async () => barReader([protectiveTriggerBar('long', 'stop_loss')]));
      await select(h);
      h.repository.frontierCalls.length = 0;
      const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 120_000));
      expect(outcome).toEqual({ kind: 'abort' });
      expect(h.repository.fillCalls).toHaveLength(0);
      expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
      expect(h.repository.frontierCalls).toHaveLength(0);
      expect(h.state().safetyBlocked).toBe(true);
      await h.unmount();
    }
  });

  for (const testCase of [
    { side: 'long', type: 'stop_loss', gap: true },
    { side: 'short', type: 'stop_loss', gap: false },
    { side: 'long', type: 'take_profit', gap: false },
    { side: 'short', type: 'take_profit', gap: false },
  ] as const) {
    it(`executes ${testCase.side} ${testCase.type} with canonical evidence and stops at T`, async () => {
      const bar = protectiveTriggerBar(testCase.side, testCase.type, testCase.gap);
      const h = await mountProtected(protectedSession(testCase.side, [testCase.type]), [bar]);
      const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
      expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
      expect(h.repository.protectiveTriggerCalls).toHaveLength(1);
      const call = h.repository.protectiveTriggerCalls[0].command;
      expect(h.repository.protectiveTriggerRawCommands[0].bar).toBe(bar);
      expect(call.decision).toMatchObject({
        protectiveOrderId: testCase.type === 'stop_loss' ? STOP_ID : TAKE_ID,
        tradeId: TID, type: testCase.type, decisionUtcMs: TRIGGER_UTC_MS,
      });
      expect(call.bar).toEqual(bar);
      const durable = h.repository.sessions[0];
      expect(durable.cursorUtcMs).toBe(TRIGGER_UTC_MS);
      expect(durable.conditionalOrderFrontierUtcMs).toBe(TRIGGER_UTC_MS);
      expect(durable.actions[durable.actions.length - 1]).toMatchObject({ kind: 'exit', quantity: 1,
        fill: { decisionUtcMs: TRIGGER_UTC_MS, protectiveOrderId: call.protectiveOrderId } });
      await h.unmount();
    });
  }

  it('delegates OCO Exit-All and sibling cancellation to the one durable command', async () => {
    const initial = protectedSession('long', ['stop_loss', 'take_profit']);
    const h = await mountProtected(initial, [protectiveTriggerBar('long', 'stop_loss')]);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(h.repository.protectiveTriggerCalls).toHaveLength(1);
    expect(h.repository.protectiveTriggerCalls[0].command.expectedSiblingProtectiveOrderId).toBe(TAKE_ID);
    const durable = h.repository.sessions[0];
    expect(workingProtectiveOrders(durable.protectionEvents)).toHaveLength(0);
    expect(durable.protectionEvents.filter((event) => event.kind === 'FILLED')).toHaveLength(1);
    expect(durable.protectionEvents.filter((event) => event.kind === 'CANCELLED')).toHaveLength(1);
    expect(h.repository.frontierCalls).toHaveLength(0);
    await h.unmount();
  });

  it('separates stable no-trigger certification from no-close elision', async () => {
    const noTriggerBar: HistoricalBar = { t: T0, o: 100, h: 100, l: 100, c: 100, v: 1 };
    const withClose = await mountProtected(protectedSession(), [noTriggerBar]);
    const certified = await act(async () => withClose.runtime.resolveForward(T0, T0 + 120_000));
    expect(certified).toEqual({ kind: 'proceed' });
    expect(withClose.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(withClose.repository.frontierCalls.map((call) => call.targetUtcMs)).toEqual([T0 + 120_000]);
    expect(storedFrontier(withClose)).toBe(T0 + 120_000);
    expect(withClose.repository.appendCalls).toHaveLength(0);
    await withClose.unmount();

    const noClose = await mountProtected(protectedSession(), [noTriggerBar]);
    const elided = await act(async () => noClose.runtime.resolveForward(T0, T0 + 30_000));
    expect(elided).toEqual({ kind: 'proceed' });
    expect(noClose.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(noClose.repository.frontierCalls).toHaveLength(0);
    expect(storedFrontier(noClose)).toBe(T0);
    expect(noClose.repository.appendCalls).toHaveLength(0);
    await noClose.unmount();
  });

  it('uses only durable F across rewind and never rescans certified history', async () => {
    const F = T0 + 60_000;
    const initial = { ...protectedSession(), cursorUtcMs: T0, conditionalOrderFrontierUtcMs: F };
    const bar = protectiveTriggerBar('long', 'stop_loss', false, F);
    const h = await mountProtected(initial, [bar]);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: F + 60_000 });
    expect(h.reader.reads[0].fromUtcMs).toBe(F - 60_000 + 1);
    expect(h.repository.protectiveTriggerCalls[0].command.decision.decisionUtcMs).toBeGreaterThan(F);
    await h.unmount();

    const covered = { ...protectedSession(), cursorUtcMs: T0, conditionalOrderFrontierUtcMs: T0 + 600_000 };
    const already = await mountProtected(covered, [protectiveTriggerBar('long', 'stop_loss')]);
    const proceed = await act(async () => already.runtime.resolveForward(T0, T0 + 120_000));
    expect(proceed).toEqual({ kind: 'proceed' });
    expect(already.reader.reads).toHaveLength(0);
    expect(storedFrontier(already)).toBe(T0 + 600_000);
    await already.unmount();
  });

  it('reclassifies a stale protective candidate once and fails safely on a second conflict', async () => {
    const initial = protectedSession();
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerQueue = [
      Promise.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' }),
      Promise.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' }),
    ];
    const h = await mountProtected(initial, [protectiveTriggerBar('long', 'stop_loss')], repository);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'abort' });
    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(h.reader.reads.length).toBeGreaterThanOrEqual(2);
    expect(repository.sessions[0].actions).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('reclassifies fresh when protection disappears instead of retargeting the stale command', async () => {
    const initial = protectedSession();
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = () => {
      repository.protectiveTriggerHook = undefined;
      const current = repository.sessions[0];
      repository.replace({ ...current, revision: current.revision + 1,
        protectionEvents: [...current.protectionEvents,
          { kind: 'CANCELLED', protectiveOrderId: STOP_ID, eventUtcMs: T0 }] });
    };
    const h = await mountProtected(initial, [protectiveTriggerBar('long', 'stop_loss')], repository);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'proceed' });
    expect(repository.protectiveTriggerCalls).toHaveLength(1);
    expect(repository.sessions[0].actions).toHaveLength(1);
    await h.unmount();
  });

  it('rescans from a concurrently advanced F and mints a new semantic identity', async () => {
    const initial = protectedSession();
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = () => {
      repository.protectiveTriggerHook = undefined;
      repository.replace(advanceConditionalOrderFrontier(repository.sessions[0], T0 + 30_000));
    };
    const h = await mountProtected(initial, [protectiveTriggerBar('long', 'stop_loss')], repository);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerCalls[1].expectedRevision).toBe(repository.sessions[0].revision - 1);
    expect(repository.protectiveTriggerCalls[1].command.actionId)
      .not.toBe(repository.protectiveTriggerCalls[0].command.actionId);
    expect(h.reader.reads.some((read) => read.fromUtcMs === T0 - 60_000 + 30_001)).toBe(true);
    await h.unmount();
  });

  it('reclassifies a changed protective lifecycle and binds the new sibling exactly once', async () => {
    const initial = protectedSession();
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = () => {
      repository.protectiveTriggerHook = undefined;
      repository.replace(appendProtectiveOrderCreated(repository.sessions[0], {
        protectiveOrderId: TAKE_ID, tradeId: TID, type: 'take_profit', price: 101,
        capturedReferencePrice: 100,
      }, { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    const h = await mountProtected(initial, [protectiveTriggerBar('long', 'stop_loss')], repository);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerCalls[0].command.expectedSiblingProtectiveOrderId).toBeNull();
    expect(repository.protectiveTriggerCalls[1].command.expectedSiblingProtectiveOrderId).toBe(TAKE_ID);
    expect(repository.sessions[0].protectionEvents.filter((event) => event.kind === 'CANCELLED')).toHaveLength(1);
    await h.unmount();
  });

  it('adopts a concurrent protective execution and settles at its T without duplicate apply', async () => {
    const initial = protectedSession();
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerHook = (command) => {
      repository.protectiveTriggerHook = undefined;
      repository.replace(appendProtectiveTrigger(repository.sessions[0], {
        ...command, actionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', clientCreatedAt: ISO,
      }, ISO));
    };
    repository.protectiveTriggerQueue = [
      Promise.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' }),
    ];
    const h = await mountProtected(initial, [protectiveTriggerBar('long', 'stop_loss')], repository);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(repository.protectiveTriggerCalls).toHaveLength(1);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    await h.unmount();
  });

  it('aborts a failed protective scan without moving or downgrading to order-free', async () => {
    const initial = protectedSession();
    const reader = barReader([protectiveTriggerBar('long', 'stop_loss')], true);
    const repository = new RepositoryStub([initial]);
    const h = await mountController([initial], repository, async () => reader);
    await select(h);
    repository.frontierCalls.length = 0;
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'abort' });
    expect(repository.protectiveTriggerCalls).toHaveLength(0);
    expect(repository.frontierCalls).toHaveLength(0);
    expect(repository.sessions[0].cursorUtcMs).toBe(T0);
    await h.unmount();
  });

  it('retries outcome_unknown with identical identity and exact scan evidence when landed', async () => {
    const initial = protectedSession();
    const repository = new RepositoryStub([initial]);
    let first = true;
    repository.protectiveTriggerHook = (command) => {
      if (!first) return;
      first = false;
      repository.replace(appendProtectiveTrigger(repository.sessions[0], command, ISO));
    };
    repository.protectiveTriggerQueue = [
      Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' }),
    ];
    const bar = protectiveTriggerBar('long', 'stop_loss');
    const h = await mountProtected(initial, [bar], repository);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    const [firstCall, retry] = repository.protectiveTriggerCalls.map((call) => call.command);
    expect(retry).toEqual(firstCall);
    expect(repository.protectiveTriggerRawCommands[1]).toBe(repository.protectiveTriggerRawCommands[0]);
    expect(firstCall.bar).toEqual(bar);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    await h.unmount();
  });

  it('retries outcome_unknown unchanged as the same command and performs one durable mutation', async () => {
    const initial = protectedSession();
    const repository = new RepositoryStub([initial]);
    repository.protectiveTriggerQueue = [
      Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' }),
    ];
    const h = await mountProtected(initial, [protectiveTriggerBar('long', 'stop_loss')], repository);
    const outcome = await act(async () => h.runtime.resolveForward(T0, T0 + 180_000));
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(repository.protectiveTriggerCalls).toHaveLength(2);
    expect(repository.protectiveTriggerCalls[1].command).toEqual(repository.protectiveTriggerCalls[0].command);
    expect(repository.sessions[0].revision).toBe(initial.revision + 1);
    expect(repository.sessions[0].actions.filter((candidate) => candidate.kind === 'exit')).toHaveLength(1);
    await h.unmount();
  });

  for (const movement of ['step', 'play', 'goto'] as const) {
    it(`${movement} uses the shared authority and publishes T instead of B`, async () => {
      const initial = protectedSession();
      const repository = new RepositoryStub([initial]);
      const bars = [
        protectiveTriggerBar('long', 'stop_loss'),
        { t: T0 + 60_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
        { t: T0 + 120_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
      ];
      const h = await mountProductionController(initial, repository, undefined, barReader(bars));
      await h.select();

      if (movement === 'step') {
        expect(await act(async () => h.runtime.stepForward())).toBe(true);
      } else if (movement === 'goto') {
        expect(await act(async () => h.runtime.goTo(T0 + 120_000))).toBe(true);
      } else {
        await h.playFrame(120_000);
      }

      expect(h.runtime.getSnapshot().nowUtcMs).toBe(TRIGGER_UTC_MS);
      expect(h.runtime.getSnapshot().playState).toBe('paused');
      expect(repository.protectiveTriggerCalls).toHaveLength(1);
      expect(repository.sessions[0].cursorUtcMs).toBe(TRIGGER_UTC_MS);
      await h.unmount();
    });
  }

  for (const movement of ['step', 'play', 'goto'] as const) {
    it(`${movement} triggers an Auto-Bracket SL through the unchanged shared resolver`, async () => {
      const initial = autoBracketSession();
      const repository = new RepositoryStub([initial]);
      const bars = [
        protectiveTriggerBar('long', 'stop_loss'),
        { t: T0 + 60_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
        { t: T0 + 120_000, o: 100, h: 100, l: 100, c: 100, v: 1 },
      ];
      const h = await mountProductionController(initial, repository, undefined, barReader(bars));
      await h.select();
      if (movement === 'step') await act(async () => h.runtime.stepForward());
      else if (movement === 'goto') await act(async () => h.runtime.goTo(T0 + 120_000));
      else await h.playFrame(120_000);
      expect(repository.sessions[0].protectionEvents.slice(-2).map((event) => event.kind))
        .toEqual(['FILLED', 'CANCELLED']);
      expect(repository.sessions[0].cursorUtcMs).toBe(TRIGGER_UTC_MS);
      await h.unmount();
    });
  }


  it('Step triggers an Auto-Bracket Take Profit and cancels its SL sibling', async () => {
    const initial = autoBracketSession();
    const repository = new RepositoryStub([initial]);
    const bars = [protectiveTriggerBar('long', 'take_profit')];
    const h = await mountProductionController(initial, repository, undefined, barReader(bars));
    await h.select();
    await act(async () => h.runtime.stepForward());
    expect(repository.sessions[0].protectionEvents.slice(-2)).toMatchObject([
      { kind: 'FILLED', protectiveOrderId: TAKE_ID },
      { kind: 'CANCELLED', protectiveOrderId: STOP_ID },
    ]);
    await h.unmount();
  });
});

describe('B2e-c3 — fresh repository authority', () => {
  it('scans an order the local snapshot has never seen', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);

    h.repository.replace(orderSession());
    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(reader.reads.length).toBeGreaterThan(0);
    expect(h.repository.fillCalls).toHaveLength(1);
    expect(h.repository.fillCalls[0].expectedRevision).toBe(orderSession().revision);
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    await h.unmount();
  });

  it('settles on a fill another writer already made durable, without writing', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);

    h.repository.replace(remotelyFilledSession());
    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(h.repository.fillCalls).toHaveLength(0);
    expect(reader.reads).toHaveLength(0);
    await h.unmount();
  });

  it('proceeds past a durable fill outside the proposed interval', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.replace(remotelyFilledSession());

    let before!: ForwardResolution;
    let after!: ForwardResolution;
    await act(async () => { before = await h.runtime.resolveForward(TRIGGER_UTC_MS, TRIGGER_UTC_MS + 60_000); });
    await act(async () => { after = await h.runtime.resolveForward(T0 - 120_000, T0 - 60_000); });

    expect(before).toEqual({ kind: 'proceed' });
    expect(after).toEqual({ kind: 'proceed' });
    expect(h.repository.fillCalls).toHaveLength(0);
    await h.unmount();
  });

  it('proceeds when another writer cancelled the order', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);

    h.repository.replace(cancelledOrderSession());
    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.repository.fillCalls).toHaveLength(0);
    // B2e-c4 supersedes the released zero-read expectation. A terminal order
    // means nothing is working, but the interval may still contain canonical
    // closes crossed without certification, and proceeding past them requires
    // proving one way or the other through the canonical reader.
    expect(reader.reads.length).toBeGreaterThan(0);
    await h.unmount();
  });

  it('selects the earliest durable fill decision inside the interval', () => {
    const filled = remotelyFilledSession();
    expect(earliestPendingFillDecisionUtcMs(filled, T0, T0 + 120_000)).toBe(TRIGGER_UTC_MS);
    expect(earliestPendingFillDecisionUtcMs(filled, TRIGGER_UTC_MS, T0 + 120_000)).toBeNull();
    expect(earliestPendingFillDecisionUtcMs(filled, T0, TRIGGER_UTC_MS - 1)).toBeNull();
    const twice: BacktestSession = {
      ...filled,
      actions: [...filled.actions, {
        ...filled.actions[0], actionId: AID, tradeId: TID, sequence: 2,
        fill: { ...filled.actions[0].fill, decisionUtcMs: T0 + 120_000 },
      }],
      orderEvents: [...filled.orderEvents, { kind: 'filled', orderId: OID, eventUtcMs: T0 + 120_000, actionId: AID }],
    };
    expect(earliestPendingFillDecisionUtcMs(twice, T0, T0 + 180_000)).toBe(TRIGGER_UTC_MS);
  });
});

describe('B2e-c3 — working-order scan', () => {
  it('proceeds on no trigger and scans incrementally thereafter', async () => {
    const reader = barReader(FLAT_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.replace(orderSession());

    let first!: ForwardResolution;
    let second!: ForwardResolution;
    await act(async () => { first = await h.runtime.resolveForward(T0, T0 + 120_000); });
    await act(async () => { second = await h.runtime.resolveForward(T0 + 120_000, T0 + 180_000); });

    expect(first).toEqual({ kind: 'proceed' });
    expect(second).toEqual({ kind: 'proceed' });
    expect(h.repository.fillCalls).toHaveLength(0);
    // B2e-c4: the certification floor is the DURABLE frontier, not the
    // controller's in-memory watermark. The order was created at T0 with the
    // frontier still there, so the first scan floors at `max(F, C) = T0`.
    expect(reader.reads[0].fromUtcMs).toBe(T0 - 60_000 + 1);
    // Certifying the first interval raised the frontier to its target, so the
    // SECOND movement scans only the newly uncertified remainder.
    expect(h.repository.frontierCalls.map((call) => call.targetUtcMs)).toEqual([T0 + 120_000, T0 + 180_000]);
    const secondScan = reader.reads.find((read, index) => index > 0 && read.fromUtcMs === T0 + 120_000 - 60_000 + 1);
    expect(secondScan, 'the second movement scans from the advanced frontier').toBeDefined();
    expect(storedFrontier(h)).toBe(T0 + 180_000);
    await h.unmount();
  });

  it('aborts without writing when the scan fails', async () => {
    const reader = barReader(PENDING_BARS, true);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.replace(orderSession());

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'abort' });
    expect(h.repository.fillCalls).toHaveLength(0);
    await h.unmount();
  });

  it('aborts when no canonical reader is available', async () => {
    const h = await mountController([session()], new RepositoryStub([session()]));
    await select(h);
    h.repository.replace(orderSession());

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'abort' });
    expect(h.repository.fillCalls).toHaveLength(0);
    await h.unmount();
  });
});

describe('B2e-c3 — checkpoint handshake', () => {
  it('cancels the queued checkpoint and reads only after the running mutation settles', async () => {
    const reader = barReader(FLAT_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);

    const save = deferred<BacktestRepositoryResult<BacktestSession>>();
    await startCheckpoint(h, T0 + 5_000, save);
    expect(h.repository.saveCalls).toHaveLength(1);
    // A second cursor change arms the coalesced timer the resolver must drop.
    await h.setSnapshot({ nowUtcMs: T0 + 6_000 });

    const listsBefore = h.repository.listCalls;
    let outcome!: ForwardResolution;
    await act(async () => {
      const running = h.runtime.resolveForward(T0 + 6_000, T0 + 66_000);
      await Promise.resolve();
      // The fresh read has not happened yet: the resolver is behind the tail.
      expect(h.repository.listCalls).toBe(listsBefore);
      const saved = { ...h.repository.sessions[0], cursorUtcMs: T0 + 5_000, revision: 2 };
      h.repository.replace(saved);
      save.resolve({ ok: true, value: saved });
      outcome = await running;
    });

    expect(h.repository.listCalls).toBe(listsBefore + 1);
    expect(outcome).toEqual({ kind: 'proceed' });
    // The armed checkpoint was dropped rather than written: nothing persisted a
    // cursor while the movement was still being decided. Re-arming afterwards is
    // the released cadence and is deliberately not suppressed here.
    expect(h.repository.saveCalls).toHaveLength(1);
    await h.unmount();
  });

  it('rejects createCurrentSession and recover while the forward barrier is held', async () => {
    const h = await mountController([session()]);
    await select(h);
    await h.setSnapshot({ canonicalBarrier: 'pending_fill' });

    const creates = h.repository.createCalls.length;
    const lists = h.repository.listCalls;
    await act(async () => { await h.state().createCurrentSession(); });
    await act(async () => { await h.state().recover(); });

    expect(h.repository.createCalls).toHaveLength(creates);
    expect(h.repository.listCalls).toBe(lists);
    await h.unmount();
  });
});

describe('B2e-c3 — pending-fill identity and recovery', () => {
  const staleRevision: BacktestPendingFillResult = { ok: false, code: 'stale_revision', message: 'stale_revision' };
  const outcomeUnknown: BacktestPendingFillResult = { ok: false, code: 'outcome_unknown', message: 'outcome_unknown' };
  const invalidOrder: BacktestPendingFillResult = { ok: false, code: 'invalid_order', message: 'invalid_order' };

  async function withWorkingOrder(): Promise<MountedHarness> {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.replace(orderSession());
    return h;
  }

  function sameIdentity(h: MountedHarness) {
    const [first, second] = h.repository.fillCalls;
    expect(second.command.actionId).toBe(first.command.actionId);
    expect(second.command.tradeId).toBe(first.command.tradeId);
    expect(second.command.clientCreatedAt).toBe(first.command.clientCreatedAt);
    expect(second.command.bar).toEqual(first.command.bar);
  }

  it('retries stale_revision exactly once with the identical command', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(staleRevision));

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(h.repository.fillCalls).toHaveLength(2);
    sameIdentity(h);
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    await h.unmount();
  });

  it('does not retry stale_revision once the order became terminal', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(staleRevision));
    h.repository.fillHook = () => { h.repository.replace(cancelledOrderSession()); h.repository.fillHook = undefined; };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(h.repository.fillCalls).toHaveLength(1);
    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('safety-blocks on a second stale_revision', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(staleRevision), Promise.resolve(staleRevision));

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(h.repository.fillCalls).toHaveLength(2);
    sameIdentity(h);
    expect(outcome).toEqual({ kind: 'abort' });
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });

  it('recovers an outcome_unknown write that actually landed, without duplicating it', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(outcomeUnknown));
    h.repository.fillHook = (command) => {
      h.repository.replace(appendPendingOrderFill(orderSession(), command, '2026-08-14T12:05:00.000Z'));
      h.repository.fillHook = undefined;
    };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(h.repository.fillCalls).toHaveLength(2);
    sameIdentity(h);
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    const durable = h.repository.sessions.find((item) => item.sessionId === SID)!;
    expect(durable.actions).toHaveLength(1);
    expect(durable.orderEvents.filter((event) => event.kind === 'filled')).toHaveLength(1);
    await h.unmount();
  });

  it('performs the one real commit when an outcome_unknown write did not land', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(outcomeUnknown));

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(h.repository.fillCalls).toHaveLength(2);
    sameIdentity(h);
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    const durable = h.repository.sessions.find((item) => item.sessionId === SID)!;
    expect(durable.actions).toHaveLength(1);
    await h.unmount();
  });

  it('fails closed on an unresolved outcome_unknown and starts no second candidate', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(outcomeUnknown), Promise.resolve(outcomeUnknown));

    let outcome!: ForwardResolution;
    let again!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });
    await act(async () => { again = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'abort' });
    expect(again).toEqual({ kind: 'abort' });
    // The ambiguous fill owns the session; no new identity is ever minted for it.
    expect(h.repository.fillCalls).toHaveLength(2);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });

  it('adopts a cancel that won the repository race, and never retries the fill', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(invalidOrder));
    h.repository.fillHook = () => { h.repository.replace(cancelledOrderSession()); h.repository.fillHook = undefined; };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(h.repository.fillCalls).toHaveLength(1);
    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.state().activeSession?.orderEvents.some((event) => event.kind === 'cancelled')).toBe(true);
    await h.unmount();
  });

  it('settles on a fill that won the repository race under another identity', async () => {
    const h = await withWorkingOrder();
    h.repository.fillQueue.push(Promise.resolve(invalidOrder));
    h.repository.fillHook = () => { h.repository.replace(remotelyFilledSession()); h.repository.fillHook = undefined; };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(h.repository.fillCalls).toHaveLength(1);
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    await h.unmount();
  });
});

describe('B2e-c3 — late detection of a crossed trigger', () => {
  it('does not permanently forget a trigger crossed by an order created after a fresh read', async () => {
    // ACCEPTED INTERIM RACE. The first interval below is NOT protected: the
    // controller read fresh state before the order existed, and no ordering
    // between a forward movement and a concurrent CREATE exists to consult.
    // What is proven is that the crossed trigger is found on the NEXT interval,
    // because a first observation is always floored at CREATED.
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);

    let unprotected!: ForwardResolution;
    await act(async () => { unprotected = await h.runtime.resolveForward(T0, T0 + 120_000); });
    expect(unprotected).toEqual({ kind: 'proceed' });

    h.repository.replace(orderSession());
    let detected!: ForwardResolution;
    await act(async () => { detected = await h.runtime.resolveForward(T0 + 120_000, T0 + 180_000); });

    // The trigger is at or before the already-published cursor, so the durable
    // execution is committed but the movement aborts: c2 refuses a settled
    // cursor outside `(A,B]`, and rewinding to it would invent a movement.
    expect(h.repository.fillCalls).toHaveLength(1);
    expect(h.repository.fillCalls[0].command.bar).toEqual(PENDING_BARS[1]);
    const durable = h.repository.sessions.find((item) => item.sessionId === SID)!;
    expect(durable.orderEvents.some((event) => event.kind === 'filled' && event.eventUtcMs === TRIGGER_UTC_MS)).toBe(true);
    expect(detected).toEqual({ kind: 'abort' });
    await h.unmount();
  });

  it('leaves the production runtime cursor untouched when a crossed trigger is committed', async () => {
    const stored: BacktestSession = { ...session(), cursorUtcMs: T0 + 120_000 };
    const repository = new RepositoryStub([stored]);
    const h = await mountProductionController(stored, repository, undefined, barReader(PENDING_BARS));
    await h.select();
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(T0 + 120_000);

    repository.replace(orderSession());
    let moved!: boolean;
    await act(async () => { moved = await h.runtime.goTo(T0 + 180_000); });

    expect(moved).toBe(false);
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(T0 + 120_000);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(repository.fillCalls).toHaveLength(1);
    const durable = repository.sessions.find((item) => item.sessionId === SID)!;
    expect(durable.cursorUtcMs).toBe(TRIGGER_UTC_MS);
    await h.unmount();
  });

  it('settles the production runtime at a trigger inside the proposed interval', async () => {
    const stored = orderSession();
    const repository = new RepositoryStub([stored]);
    const h = await mountProductionController(stored, repository, undefined, barReader(PENDING_BARS));
    await h.select();
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(T0);

    let moved!: boolean;
    await act(async () => { moved = await h.runtime.goTo(T0 + 120_000); });

    expect(moved).toBe(true);
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(TRIGGER_UTC_MS);
    expect(repository.fillCalls).toHaveLength(1);
    await h.unmount();
  });
});

describe('B2e-c3 — resume resolves pending history before any cursor is exposed', () => {
  it('fills at the trigger and resumes there, never at the stored cursor', async () => {
    const stored = orderSession(T0 + 120_000);
    const reader = barReader(PENDING_BARS);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await select(h);

    expect(h.repository.fillCalls).toHaveLength(1);
    expect(h.runtime.resumeCalls).toEqual([{ series: stored.series, cursorUtcMs: TRIGGER_UTC_MS }]);
    // The bar CLOSING at the creation instant also triggers; excluding it is
    // what makes the first eligible bar the one STARTING at C.
    expect(h.repository.fillCalls[0].command.bar).toEqual(PENDING_BARS[1]);
    expect(reader.reads[0].fromUtcMs).toBe(T0 - 60_000 + 1);
    await h.unmount();
  });

  it('resumes the stored cursor when nothing triggered', async () => {
    const stored = orderSession(T0 + 120_000);
    const reader = barReader(FLAT_BARS);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await select(h);

    expect(h.repository.fillCalls).toHaveLength(0);
    expect(h.runtime.resumeCalls).toEqual([{ series: stored.series, cursorUtcMs: T0 + 120_000 }]);
    await h.unmount();
  });

  it('does not resume at all when the scan fails', async () => {
    const stored = orderSession(T0 + 120_000);
    const reader = barReader(PENDING_BARS, true);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await select(h);

    expect(h.repository.fillCalls).toHaveLength(0);
    expect(h.runtime.resumeCalls).toHaveLength(0);
    expect(h.state().activeSession).toBeNull();
    await h.unmount();
  });

  it('never rescans an order a durable fill already closed', async () => {
    const filled = remotelyFilledSession();
    const reader = barReader(PENDING_BARS);
    const h = await mountController([filled], new RepositoryStub([filled]), async () => reader);
    await select(h);

    expect(h.repository.fillCalls).toHaveLength(0);
    expect(reader.reads).toHaveLength(0);
    expect(h.runtime.resumeCalls).toEqual([{ series: filled.series, cursorUtcMs: filled.cursorUtcMs }]);
    await h.unmount();
  });

  it('reads the session afresh instead of resuming a stale local copy', async () => {
    const stored = orderSession(T0 + 120_000);
    const reader = barReader(FLAT_BARS);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    h.repository.replace({ ...cancelledOrderSession(), cursorUtcMs: T0 + 180_000, revision: 9 });
    await select(h);

    expect(h.repository.fillCalls).toHaveLength(0);
    expect(h.runtime.resumeCalls).toEqual([{ series: stored.series, cursorUtcMs: T0 + 180_000 }]);
    await h.unmount();
  });
});

describe('B2e-c3 — stale results are never adopted across a session switch', () => {
  it('discards a resolution whose session was left mid-flight', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.replace(orderSession());

    const list = deferred<BacktestRepositoryResult<BacktestSession[]>>();
    h.repository.listQueue.push(list.promise);
    let outcome!: ForwardResolution;
    await act(async () => {
      const running = h.runtime.resolveForward(T0, T0 + 120_000);
      await h.state().leaveSession();
      list.resolve({ ok: true, value: [clone(orderSession())] });
      outcome = await running;
    });

    expect(outcome).toEqual({ kind: 'abort' });
    expect(h.repository.fillCalls).toHaveLength(0);
    expect(h.state().activeSession).toBeNull();
    await h.unmount();
  });
});

describe('B2e-c3 — a retry may only replay the terms its candidate was chosen against', () => {
  const divergentTerms = (patch: Partial<PendingOrderCreatedEvent>): BacktestSession => {
    const base = orderSession();
    return {
      ...base,
      orderEvents: base.orderEvents.map((event) => (event.kind === 'created' ? { ...event, ...patch } : event)),
    };
  };

  // One case per immutable CREATED term, so each comparison is independently
  // load-bearing: dropping any single one of them fails exactly its own case.
  it.each([
    ['type', { type: 'sell_limit' } as Partial<PendingOrderCreatedEvent>],
    ['price', { price: 200 } as Partial<PendingOrderCreatedEvent>],
    ['quantity', { quantity: 2 } as Partial<PendingOrderCreatedEvent>],
    ['eventUtcMs', { eventUtcMs: T0 + 60_000 } as Partial<PendingOrderCreatedEvent>],
  ])('treats a divergent %s as different terms for the same order id', (_field, patch) => {
    expect(samePendingOrderTerms(orderSession(), divergentTerms(patch), OID)).toBe(false);
  });

  it('matches identical terms, and never matches across identity', () => {
    expect(samePendingOrderTerms(orderSession(), orderSession(), OID)).toBe(true);
    // A terminal order keeps its CREATED event untouched: append-only history.
    expect(samePendingOrderTerms(orderSession(), cancelledOrderSession(), OID)).toBe(true);
    // A missing CREATED event on either side is a divergence, not a match.
    expect(samePendingOrderTerms(orderSession(), session(), OID)).toBe(false);
    expect(samePendingOrderTerms(session(), orderSession(), OID)).toBe(false);
    // A different orderId cannot borrow another order's CREATED event.
    expect(samePendingOrderTerms(orderSession(), orderSession(), AID)).toBe(false);
  });

  it('does not retry a stale_revision against divergent order terms', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.replace(orderSession());
    h.repository.fillQueue.push(Promise.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' }));
    h.repository.fillHook = () => {
      const base = orderSession();
      h.repository.replace({
        ...base, revision: base.revision + 1,
        orderEvents: base.orderEvents.map((event) => (event.kind === 'created' ? { ...event, price: 200 } : event)),
      });
      h.repository.fillHook = undefined;
    };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    // The candidate was selected against the old terms; replaying it against
    // new ones could commit a later fill than the canonical earliest trigger.
    expect(h.repository.fillCalls).toHaveLength(1);
    expect(outcome).toEqual({ kind: 'abort' });
    await h.unmount();
  });
});

describe('B2e-c3 — scan watermarks are session-scoped authority', () => {
  /**
   * An orderId is unique only WITHIN a session, so two sessions may legally hold
   * the SAME orderId on different terms. Session A scans its order forward to a
   * watermark W; session B then acquires the same orderId with a trigger that
   * lies BEHIND W. If the watermark were keyed by orderId alone, B's first scan
   * would start at W, skip its own order's entire earlier lifetime, and report
   * no trigger — permanently losing an execution.
   */
  it('never lets one session watermark become another session scan floor for the same order id', async () => {
    const reader = barReader(PENDING_BARS);
    // Priced so no bar can ever trigger it: this order only advances a watermark.
    const sessionA = orderSessionAt(SID, T0 - 60_000, T0 - 60_000, 50);
    const sessionB = plainSessionAt(SID_B, T0 + 180_000);
    const h = await mountController(
      [sessionA, sessionB], new RepositoryStub([sessionA, sessionB]), async () => reader,
    );

    await select(h, SID);
    let a!: ForwardResolution;
    await act(async () => { a = await h.runtime.resolveForward(T0 - 60_000, T0 + 180_000); });
    expect(a).toEqual({ kind: 'proceed' });
    expect(h.repository.fillCalls).toHaveLength(0);

    // Session A's watermark now stands at T0 + 180_000.
    await select(h, SID_B);
    // Another writer gives session B the SAME orderId, created far behind that
    // watermark, with a trigger at T0 + 60_000 inside the skipped span.
    h.repository.replace(orderSessionAt(SID_B, T0 + 180_000, T0, ORDER_PRICE));
    const readsBefore = reader.reads.length;

    let b!: ForwardResolution;
    await act(async () => { b = await h.runtime.resolveForward(T0 + 180_000, T0 + 240_000); });

    // Floored at session B's OWN creation instant, not session A's watermark.
    expect(reader.reads[readsBefore].fromUtcMs).toBe(T0 - 60_000 + 1);
    expect(h.repository.fillCalls).toHaveLength(1);
    expect(h.repository.fillCalls[0].sessionId).toBe(SID_B);
    expect(h.repository.fillCalls[0].command.bar).toEqual(PENDING_BARS[1]);
    const durable = h.repository.sessions.find((item) => item.sessionId === SID_B)!;
    expect(durable.orderEvents.some((event) => event.kind === 'filled' && event.eventUtcMs === TRIGGER_UTC_MS)).toBe(true);
    // The trigger is behind the published cursor, so the frozen defensive path
    // applies: the execution is committed and the movement aborts.
    expect(b).toEqual({ kind: 'abort' });
    await h.unmount();
  });

  it('keeps a session own watermark usable after visiting another session that holds the same order id', async () => {
    const reader = barReader(FLAT_BARS);
    const sessionA = orderSessionAt(SID, T0, T0, ORDER_PRICE);
    const sessionB = plainSessionAt(SID_B, T0 + 180_000);
    const h = await mountController(
      [sessionA, sessionB], new RepositoryStub([sessionA, sessionB]), async () => reader,
    );

    await select(h, SID);
    await act(async () => { await h.runtime.resolveForward(T0, T0 + 120_000); });

    // Session B carries the same orderId, already terminal there. Its resolver
    // prunes only its OWN entries, so session A's authority is untouched.
    await select(h, SID_B);
    h.repository.replace({ ...cancelledOrderSession(), sessionId: SID_B, cursorUtcMs: T0 + 180_000 });
    await act(async () => { await h.runtime.resolveForward(T0 + 180_000, T0 + 240_000); });

    // Back on A, with A's durable cursor where its last scan reached, so resume
    // re-establishes the same floor and the next interval stays incremental.
    h.repository.replace({ ...orderSessionAt(SID, T0 + 120_000, T0, ORDER_PRICE), revision: 9 });
    await select(h, SID);
    const readsBefore = reader.reads.length;
    let again!: ForwardResolution;
    await act(async () => { again = await h.runtime.resolveForward(T0 + 120_000, T0 + 180_000); });

    expect(again).toEqual({ kind: 'proceed' });
    expect(reader.reads[readsBefore].fromUtcMs).toBe(T0 + 120_000 - 60_000 + 1);
    expect(h.repository.fillCalls).toHaveLength(0);
    await h.unmount();
  });
});

describe('B2e-c4 — canonical-opportunity certification', () => {
  /**
   * The interval crosses a canonical close, so the movement crossed a real
   * trigger opportunity and may not publish until that is durably certified.
   */
  it('certifies before publishing when the interval crosses a canonical close', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.repository.frontierCalls.map((call) => call.targetUtcMs)).toEqual([T0 + 120_000]);
    expect(storedFrontier(h)).toBe(T0 + 120_000);
    await h.unmount();
  });

  /**
   * THE SAFE OPPORTUNITY-COMMUTING INTERLEAVING.
   *
   * A sub-bar movement that crosses no canonical close crosses no trigger
   * opportunity, so it needs no durable ordering against a concurrent CREATE:
   * an order placed anywhere inside it has every earlier close temporally
   * ineligible and every later close still ahead of it. This is NOT a
   * linearization of the raw cursor movement, and asserting zero writes is the
   * whole point — restoring a raw-cursor fence here would make it fail.
   */
  it('publishes a sub-bar movement with zero frontier writes, and a CREATE inside it stays safe', async () => {
    const reader = barReader(PENDING_BARS);
    // The frontier already stands at the last crossed close, so `(F, B]` below
    // holds no canonical close at all.
    const certified = { ...session(), conditionalOrderFrontierUtcMs: T0 + 60_000 };
    const h = await mountController([certified], new RepositoryStub([certified]), async () => reader);
    await select(h);
    const writesBefore = h.repository.frontierCalls.length;

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0 + 70_000, T0 + 100_000); });

    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.repository.frontierCalls).toHaveLength(writesBefore);
    expect(storedFrontier(h)).toBe(T0 + 60_000);

    // A CREATE landing inside that interval — after the no-close proof and
    // before the target would publish — is admitted, because C >= F.
    const placed = await h.repository.placePendingOrder(
      SID, storedRevision(h), {
        orderId: OID, type: 'buy_limit', price: ORDER_PRICE, quantity: 1, capturedReferencePrice: 101,
      },
      { cursorUtcMs: T0 + 80_000, displayTimeframe: '1m', speed: 1 }, ISO,
    );
    expect(placed.ok).toBe(true);
    // Nothing was skipped: there is no canonical close in `(80s, 100s]` for it
    // to have missed, and the next movement that does cross one resolves it.
    await h.unmount();
  });

  it('skips certification entirely when the target is already inside the frontier', async () => {
    const reader = barReader(PENDING_BARS);
    const certified = { ...session(), conditionalOrderFrontierUtcMs: T0 + 600_000 };
    const h = await mountController([certified], new RepositoryStub([certified]), async () => reader);
    await select(h);
    const readsBefore = reader.reads.length;

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'proceed' });
    // Already-certified history needs neither a reader query nor a write.
    expect(reader.reads).toHaveLength(readsBefore);
    expect(h.repository.frontierCalls).toHaveLength(0);
    await h.unmount();
  });

  /**
   * CREATE WINS. Its write moves the revision, so the frontier command this
   * movement had planned is stale. The controller must not retry it blindly:
   * it re-reads, discovers the working order, and scans it before anything is
   * allowed to publish.
   */
  it('reclassifies and scans when a CREATE wins the lock before the frontier write', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    // The concurrent CREATE lands between this movement's classification and
    // its certification write.
    h.repository.frontierHook = () => {
      h.repository.replace(orderSession());
      h.repository.frontierHook = undefined;
    };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    // The order existed from T0 and its trigger lies inside the interval, so
    // the movement settles at that execution rather than publishing past it.
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(h.repository.fillCalls).toHaveLength(1);
    await h.unmount();
  });

  /**
   * A satisfied frontier postcondition proves the FRONTIER and nothing else.
   * These two pin that it can never authorize publication on its own.
   */
  it('settles on a durable fill discovered only after the frontier reported success', async () => {
    const reader = barReader(FLAT_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.frontierHook = () => {
      // Another writer certified further AND committed a fill inside `(A,B]`.
      h.repository.replace({ ...remotelyFilledSession(), conditionalOrderFrontierUtcMs: T0 + 600_000 });
      h.repository.frontierHook = undefined;
    };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    await h.unmount();
  });

  it('never proceeds on the frontier alone when authority moved without a revision change', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    // Selection authority moves WITHOUT the session bytes changing at all, so a
    // rule keyed on revision inequality would sail straight past it.
    h.repository.frontierHook = () => {
      void h.state().leaveSession();
      h.repository.frontierHook = undefined;
    };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'abort' });
    await h.unmount();
  });

  /**
   * The certification floor is the DURABLE frontier, never the in-memory scan
   * watermark. A watermark standing ABOVE the frontier would silently skip
   * `(F, watermark]` and lose a trigger nobody ever certified.
   */
  it('scans a working order from the durable frontier, not from a higher watermark', async () => {
    const reader = barReader(PENDING_BARS);
    // Created far back, with the frontier still at its creation instant.
    const stored = orderSessionAt(SID, T0 - 60_000, T0 - 60_000, ORDER_PRICE);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await select(h);

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0 + 120_000, T0 + 180_000); });

    // The scan floors at the frontier `T0 - 60_000`, so the earlier trigger at
    // T0 + 60_000 is found even though the movement itself starts after it.
    expect(reader.reads[0].fromUtcMs).toBe(T0 - 60_000 - 60_000 + 1);
    expect(h.repository.fillCalls).toHaveLength(1);
    // The execution is canonically true and is committed, but it lies before
    // the interval, so the movement aborts rather than inventing a rewind.
    expect(outcome).toEqual({ kind: 'abort' });
    await h.unmount();
  });

  it('resumes a stored cursor behind the frontier without teleporting or lowering it', async () => {
    const reader = barReader(PENDING_BARS);
    // A frontier committed before a publication that then failed, leaving the
    // durable cursor behind it. Both facts are legitimate and must survive.
    const stored = { ...session(), cursorUtcMs: T0, conditionalOrderFrontierUtcMs: T0 + 600_000 };
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await select(h);

    expect(h.state().activeSession?.cursorUtcMs).toBe(T0);
    expect(h.state().activeSession?.conditionalOrderFrontierUtcMs).toBe(T0 + 600_000);
    expect(h.repository.frontierCalls).toHaveLength(0);
    // Re-crossing already-certified history writes nothing.
    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });
    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.repository.frontierCalls).toHaveLength(0);
    expect(storedFrontier(h)).toBe(T0 + 600_000);
    await h.unmount();
  });

  it('aborts without publishing when certification cannot be established', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    h.repository.frontierQueue.push(Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));
    h.repository.frontierQueue.push(Promise.resolve({ ok: false, code: 'outcome_unknown', message: 'unknown' }));

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    // Ambiguity twice over is never resolved into a publication.
    expect(outcome).toEqual({ kind: 'abort' });
    expect(storedFrontier(h)).toBe(T0);
    await h.unmount();
  });
});

/**
 * B2e-c4 — a session another writer COMPLETES mid-movement.
 *
 * Completion is a legitimate concurrent transition, not damage. The frontier
 * command truthfully refuses to certify a completed session, and the controller
 * must read that as "re-classify me", never as a hard failure: a completed
 * session stays navigable, and a durable fill inside the interval still wins.
 */
describe('B2e-c4 — concurrent completion during certification', () => {
  /** Completes the stored session exactly once, from inside the frontier command. */
  const completeMidFlight = (h: { repository: RepositoryStub }, extra: Partial<BacktestSession> = {}) => {
    h.repository.frontierHook = () => {
      const current = h.repository.sessions.find((item) => item.sessionId === SID)!;
      h.repository.replace({ ...current, ...extra, status: 'completed', revision: current.revision + 1 });
      h.repository.frontierHook = undefined;
    };
  };

  it('proceeds through an inert completed session instead of safety-blocking', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    // Classification saw an ACTIVE order-free session and a crossed canonical
    // close, so certification is required — and the completion lands first.
    completeMidFlight(h);

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    // The refused certification is reclassified, not reported as damage. A
    // completed session can hold no working order and can never acquire one, so
    // there is nothing left to certify and navigation continues.
    expect(outcome).toEqual({ kind: 'proceed' });
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBeNull();
    // Exactly one certification attempt: the reclassification must not retry it.
    expect(h.repository.frontierCalls).toHaveLength(1);
    expect(storedFrontier(h)).toBe(T0);
    await h.unmount();
  });

  /**
   * A session that is genuinely COMPLETED and still carries its durable pending
   * fill at `TRIGGER_UTC_MS`.
   *
   * Built the only way the domain actually permits: the pending fill opens the
   * position, a closing Exit returns it to flat, and only THEN does completion
   * apply — mirroring the repository's own completion transform. Forcing
   * `status: 'completed'` onto the still-open filled session would produce bytes
   * the reader rejects outright, so the race would never be reachable.
   */
  const completedWithDurableFill = (): BacktestSession => {
    const filled = remotelyFilledSession();
    const exitUtcMs = TRIGGER_UTC_MS + 60_000;
    const closed = appendBacktestAction(filled, {
      actionVersion: 1, actionId: '88888888-8888-4888-8888-888888888888',
      tradeId: '77777777-7777-4777-8777-777777777777', sessionId: SID, sequence: 2, kind: 'exit', quantity: 1,
      fill: {
        decisionUtcMs: exitUtcMs, sourceBarStartUtcMs: TRIGGER_UTC_MS,
        sourceBarCloseUtcMs: exitUtcMs, price: 150, basis: 'revealed_1m_close',
      },
      clientCreatedAt: ISO,
    }, { cursorUtcMs: exitUtcMs, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:04:00.000Z');
    // The released completion transform, applied to a session that is genuinely
    // flat and whose cursor is not behind the canonical high-water.
    return {
      ...closed, cursorUtcMs: exitUtcMs, status: 'completed',
      revision: closed.revision + 1, updatedAt: '2026-08-14T12:05:00.000Z',
    };
  };

  it('still settles on a durable fill when the completed session contains one', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    const completed = completedWithDurableFill();
    // The fixture must be a state production could actually return: the reader
    // validates every stored session, so an unreachable one would prove nothing.
    expect(validateBacktestSession(completed)).toBe(true);
    expect(projectBacktestSession(completed, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
    // ...and it still carries the durable fill this movement must settle on.
    expect(earliestPendingFillDecisionUtcMs(completed, T0, T0 + 120_000)).toBe(TRIGGER_UTC_MS);

    // The same race, but the winning writer's session also carries that fill.
    h.repository.frontierHook = () => {
      h.repository.replace(completed);
      h.repository.frontierHook = undefined;
    };

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    // Completed status must NOT short-circuit durable-fill precedence: the
    // execution the shared session already contains still settles the interval.
    expect(outcome).toEqual({ kind: 'settled', cursorUtcMs: TRIGGER_UTC_MS });
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('keeps failing closed on results that are genuinely not reclassifiable', async () => {
    const reader = barReader(PENDING_BARS);
    const h = await mountController([session()], new RepositoryStub([session()]), async () => reader);
    await select(h);
    // Damaged storage is not a race and must never be reclassified away.
    h.repository.frontierQueue.push(Promise.resolve({ ok: false, code: 'corrupt', message: 'corrupt' }));

    let outcome!: ForwardResolution;
    await act(async () => { outcome = await h.runtime.resolveForward(T0, T0 + 120_000); });

    expect(outcome).toEqual({ kind: 'abort' });
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });
});

/**
 * B2e-d — the pending-order PLACE controller.
 *
 * Everything here goes through the real hook, the real domain and the released
 * repository double. The surface passes three values; the controller owns the
 * identity, the cursor, the revision and every canonical event.
 */
describe('B2e-d placePendingOrder', () => {
  const PRICE = 99.75;

  /** A flat, order-free session whose frontier sits at its own creation cursor. */
  const flatSession = (cursorUtcMs = T0) => createBacktestSession({
    sessionId: SID, series: session().series,
    progress: { cursorUtcMs, displayTimeframe: '1m', speed: 1 }, createdAt: ISO,
  });

  async function mountFlat(sessions: BacktestSession[] = [flatSession()]) {
    const repository = new RepositoryStub(sessions);
    const h = await mountController(sessions, repository);
    await h.state().selectSession(sessions[0].sessionId);
    return h;
  }

  it('rejects a BUY LIMIT above the captured canonical 1-minute reference without a repository call', async () => {
    const h = await mountFlat();
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });
    const before = structuredClone(h.repository.sessions[0]);
    await act(async () => { await h.state().placePendingOrder('buy_limit', 100.25, 1); });
    expect(h.repository.placeCalls).toHaveLength(0);
    expect(h.repository.sessions[0]).toEqual(before);
    expect(h.state().activeSession!.revision).toBe(before.revision);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('places each of the four types with the cursor, identity and side it owns', async () => {
    const types: PendingOrderPlacement['type'][] = ['buy_limit', 'sell_limit', 'buy_stop', 'sell_stop'];
    for (const type of types) {
      const h = await mountFlat();
      const price = type === 'buy_limit' || type === 'sell_stop' ? 99.75 : 100.25;
      await act(async () => { await h.state().placePendingOrder(type, price, 3); });
      const call = h.repository.placeCalls[0];
      expect(call.order).toMatchObject({ type, price, quantity: 3, capturedReferencePrice: 100 });
      // The controller minted the identity; the surface supplied none.
      expect(call.order.orderId).toMatch(/^[0-9a-f-]{36}$/);
      // The cursor is the CAPTURED one, never re-read from a later snapshot.
      expect(call.progress).toEqual({ cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 });
      const working = workingPendingOrders(h.state().activeSession!);
      expect(working).toHaveLength(1);
      expect(working[0]).toMatchObject({ type, price, quantity: 3, createdAtUtcMs: T0 });
      await h.unmount();
    }
  });

  it('holds the action barrier for the whole command and ends released and PAUSED', async () => {
    const h = await mountFlat();
    h.runtime.pause.mockClear(); h.runtime.releaseCanonicalCommand.mockClear();
    await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(h.runtime.executionCaptures).toBe(1);
    expect(h.runtime.releaseCanonicalCommand).toHaveBeenCalled();
    expect(h.runtime.pause).toHaveBeenCalled();
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    expect(h.state().pending).toBe(false);
    await h.unmount();
  });

  it('accepts C == F and refuses C < F without touching the repository', async () => {
    // F is raised to T0 + 5m; the cursor stays at T0, strictly behind it.
    const behind = advanceConditionalOrderFrontier(flatSession(T0), T0 + 300_000);
    const h = await mountFlat([behind]);
    await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(h.repository.placeCalls).toHaveLength(0);       // gated before any write
    expect(h.state().safetyBlocked).toBe(false);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    await h.unmount();

    // Exactly AT the frontier is legal: no eligible close exists at or before C.
    const atFrontier = { ...advanceConditionalOrderFrontier(flatSession(T0), T0), cursorUtcMs: T0 };
    const equal = await mountFlat([atFrontier]);
    await act(async () => { await equal.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(workingPendingOrders(equal.state().activeSession!)).toHaveLength(1);
    await equal.unmount();
  });

  it('converges softly on a behind_frontier RACE, without safety-blocking', async () => {
    const h = await mountFlat();
    // Another tab certifies past our captured cursor after we passed the gate.
    h.repository.placeHook = () => {
      const current = h.repository.sessions.find((item) => item.sessionId === SID)!;
      h.repository.replace(advanceConditionalOrderFrontier(current, T0 + 600_000));
    };
    await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(h.repository.placeCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('The Replay cursor is behind resolved pending-order history.');
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    // Nothing was invented locally: the durable session is what is shown.
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    await h.unmount();
  });

  it('refuses a SECOND working order and never reaches the repository for it', async () => {
    const h = await mountFlat();
    await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(h.repository.placeCalls).toHaveLength(1);
    await act(async () => { await h.state().placePendingOrder('sell_stop', PRICE + 100, 1); });
    expect(h.repository.placeCalls).toHaveLength(1);       // withheld, not attempted
    expect(h.state().safetyBlocked).toBe(false);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(1);
    await h.unmount();
  });

  it('converges softly when ANOTHER tab created an order first', async () => {
    const h = await mountFlat();
    // The remote CREATE lands between our eligibility read and our write.
    h.repository.placeHook = () => {
      const current = h.repository.sessions.find((item) => item.sessionId === SID)!;
      h.repository.replace(appendPendingOrderCreated(current,
        { orderId: OID, type: 'buy_limit', price: 100, quantity: 1 },
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    await act(async () => { await h.state().placePendingOrder('sell_stop', PRICE, 1); });
    expect(h.state().safetyBlocked).toBe(false);
    // The remote order won, and it is what the controller now shows.
    const working = workingPendingOrders(h.state().activeSession!);
    expect(working).toHaveLength(1);
    expect(working[0].orderId).toBe(OID);
    await h.unmount();
  });

  it('retries stale_revision ONCE with the SAME orderId and no second order', async () => {
    const h = await mountFlat();
    h.repository.placeHook = () => { h.runtime.fillPrice = 200; };
    h.repository.placeQueue = [Promise.resolve({ ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' })];
    await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(h.repository.placeCalls).toHaveLength(2);
    expect(h.repository.placeCalls[1].order.orderId).toBe(h.repository.placeCalls[0].order.orderId);
    expect(h.repository.placeCalls.map((call) => call.order.capturedReferencePrice)).toEqual([100, 100]);
    expect(h.runtime.executionCaptures).toBe(1);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('recovers an outcome_unknown write idempotently, never placing twice', async () => {
    const h = await mountFlat();
    // The write LANDED and then reported an unknown outcome. The retry reissues
    // the identical command and the repository recognizes its own event.
    h.repository.placeHook = (order) => {
      const current = h.repository.sessions.find((item) => item.sessionId === SID)!;
      if (current.orderEvents.length === 0) {
        h.repository.replace(appendPendingOrderCreated(current,
          { orderId: order.orderId, type: order.type, price: order.price, quantity: order.quantity },
          { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
      }
    };
    h.repository.placeQueue = [Promise.resolve({ ok: false as const, code: 'outcome_unknown' as const, message: 'outcome_unknown' })];
    await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(h.repository.placeCalls).toHaveLength(2);
    expect(h.repository.placeCalls[1].order.orderId).toBe(h.repository.placeCalls[0].order.orderId);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('hard-fails on storage damage and on an identity collision', async () => {
    for (const code of ['corrupt', 'verification_failed', 'owner_mismatch', 'id_collision'] as const) {
      const h = await mountFlat();
      h.repository.placeQueue = [Promise.resolve({ ok: false as const, code, message: code })];
      await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
      expect(h.state().safetyBlocked, code).toBe(true);
      // The barrier belongs to `recover` now; the command never releases it.
      expect(h.runtime.getSnapshot().canonicalBarrier, code).toBe('action');
      await h.unmount();
    }
  });

  it('is refused outright while a canonical barrier is already held', async () => {
    const h = await mountFlat();
    h.runtime.snapshot = { ...h.runtime.snapshot, canonicalBarrier: 'pending_fill' };
    await h.setSnapshot({ canonicalBarrier: 'pending_fill' });
    await act(async () => { await h.state().placePendingOrder('buy_limit', PRICE, 1); });
    expect(h.repository.placeCalls).toHaveLength(0);
    expect(h.runtime.pendingCaptures).toBe(0);
    await h.unmount();
  });
});

/**
 * B2e-d — the pending-order CANCEL controller.
 *
 * The interesting half is `K > F`: a cancel beyond certified history must
 * certify `(F, K]` FIRST, because CANCELLED is final and could otherwise bury a
 * real trigger forever.
 */
describe('B2e-d cancelPendingOrder', () => {
  async function mountWithOrder(
    sessions: BacktestSession[], bars: HistoricalBar[] = FLAT_BARS, failReads = false,
  ) {
    const repository = new RepositoryStub(sessions);
    const reader = barReader(bars, failReads);
    const h = await mountController(sessions, repository, async () => reader);
    await h.state().selectSession(sessions[0].sessionId);
    return { ...h, reader };
  }

  it('cancels DIRECTLY when K <= F, with no scan and no frontier write', async () => {
    // Order created at T0; F is already certified through T0 + 2m; K = T0 + 1m.
    const stored = { ...advanceConditionalOrderFrontier(orderSession(T0, T0), T0 + 120_000), cursorUtcMs: T0 + 60_000 };
    const h = await mountWithOrder([stored]);
    h.reader.reads.length = 0; h.repository.frontierCalls.length = 0;
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.reader.reads).toHaveLength(0);                // K <= F: nothing to certify
    expect(h.repository.frontierCalls).toHaveLength(0);
    expect(h.repository.cancelCalls).toHaveLength(1);
    expect(h.repository.cancelCalls[0].progress.cursorUtcMs).toBe(T0 + 60_000);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('passes NO orderId from the surface — the controller reads which order works', async () => {
    const stored = { ...orderSession(T0, T0) };
    const h = await mountWithOrder([stored]);
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.repository.cancelCalls[0].orderId).toBe(OID);
    await h.unmount();
  });

  it('K > F, no trigger: SCANS, advances F through K, RECLASSIFIES, then cancels', async () => {
    /*
     * The cursor moves AFTER selection, deliberately. Resuming a STORED cursor
     * ahead of F certifies that span during `selectSession`, which would leave
     * K <= F and exercise the wrong branch entirely.
     */
    const h = await mountWithOrder([orderSession(T0, T0)], FLAT_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000 });
    h.reader.reads.length = 0; h.repository.frontierCalls.length = 0;
    await act(async () => { await h.state().cancelPendingOrder(); });
    // The order was proven not to trigger anywhere in (F, K] before anything final.
    expect(h.reader.reads.length).toBeGreaterThan(0);
    expect(h.repository.frontierCalls).toEqual([
      { sessionId: SID, expectedRevision: expect.any(Number), targetUtcMs: T0 + 180_000 },
    ]);
    // The frontier write happened BEFORE the cancel write, never after.
    expect(h.repository.cancelCalls).toHaveLength(1);
    expect(h.repository.cancelCalls[0].progress.cursorUtcMs).toBe(T0 + 180_000);
    const fresh = h.state().activeSession!;
    expect(workingPendingOrders(fresh)).toHaveLength(0);
    expect(fresh.conditionalOrderFrontierUtcMs).toBeGreaterThanOrEqual(T0 + 180_000);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('advances the frontier even when the interval holds no canonical close', async () => {
    /*
     * Cancel's repository precondition is literally K <= F, so an EMPTY interval
     * still needs F advanced through K. Eliding the write with a
     * `findLatestCanonicalClose` shortcut would produce 'frontier_unresolved'.
     */
    // (T0, T0 + 30s] holds no canonical bar close at all: the bar starting at T0
    // does not close until T0 + 60s.
    const h = await mountWithOrder([orderSession(T0, T0)], FLAT_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 30_000 });
    h.repository.frontierCalls.length = 0;
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.repository.frontierCalls.map((call) => call.targetUtcMs)).toEqual([T0 + 30_000]);
    expect(h.repository.cancelCalls).toHaveLength(1);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    await h.unmount();
  });

  it('K > F, trigger at T <= K: the FILL wins, no CANCELLED, no runtime rewind', async () => {
    // PENDING_BARS[1] starts at T0 and triggers, closing at T0 + 1m.
    const h = await mountWithOrder([orderSession(T0, T0)], PENDING_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000 });
    const cursorBefore = h.runtime.getSnapshot().nowUtcMs;
    await act(async () => { await h.state().cancelPendingOrder(); });
    // The atomic fill path ran, and no cancellation was ever attempted.
    expect(h.repository.fillCalls).toHaveLength(1);
    expect(h.repository.cancelCalls).toHaveLength(0);
    const fresh = h.state().activeSession!;
    expect(fresh.orderEvents.some((event) => event.kind === 'cancelled')).toBe(false);
    expect(fresh.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    // FILLED + its linked Entry, exactly one of each.
    expect(fresh.actions.filter((action) => action.kind === 'entry')).toHaveLength(1);
    // The user asked to cancel, not to navigate: the cursor did not move.
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(cursorBefore);
    expect(h.runtime.resumeCalls).toHaveLength(1);         // only the initial select
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('never derives a trigger from the runtime buffer — a failed READ cancels nothing', async () => {
    // The runtime snapshot carries triggering bars; the canonical reader refuses.
    // The command must abstain rather than reason from anything the runtime holds.
    const h = await mountWithOrder([orderSession(T0, T0)], PENDING_BARS, true);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000, bars: PENDING_BARS });
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.repository.cancelCalls).toHaveLength(0);
    expect(h.repository.fillCalls).toHaveLength(0);
    expect(h.repository.frontierCalls).toHaveLength(0);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);           // a read failure is not damage
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('converges truthfully when another tab already FILLED the order', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    // The remote terminalization lands before our fresh read.
    h.repository.replace(remotelyFilledSession());
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.repository.cancelCalls).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('The pending order is no longer working; the saved state was reloaded.');
    expect(h.state().activeSession!.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('converges truthfully when another tab already CANCELLED the order', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.repository.replace(cancelledOrderSession());
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.repository.cancelCalls).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    await h.unmount();
  });

  it('reclassifies rather than blocking when the cancel write races a terminal event', async () => {
    const h = await mountWithOrder([{ ...orderSession(T0, T0) }]);
    // Our own cancel write arrives after a remote fill: 'invalid_order' is a
    // race here, not damage.
    h.repository.cancelQueue = [Promise.resolve({ ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' })];
    h.repository.cancelHook = () => { h.repository.replace(remotelyFilledSession()); };
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().activeSession!.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('retries a contended cancel ONCE and hard-fails only on real damage', async () => {
    const contended = await mountWithOrder([{ ...orderSession(T0, T0) }]);
    contended.repository.cancelQueue = [Promise.resolve({ ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' })];
    await act(async () => { await contended.state().cancelPendingOrder(); });
    expect(contended.repository.cancelCalls).toHaveLength(2);
    expect(workingPendingOrders(contended.state().activeSession!)).toHaveLength(0);
    expect(contended.state().safetyBlocked).toBe(false);
    await contended.unmount();

    const damaged = await mountWithOrder([{ ...orderSession(T0, T0) }]);
    damaged.repository.cancelQueue = [Promise.resolve({ ok: false as const, code: 'corrupt' as const, message: 'corrupt' })];
    await act(async () => { await damaged.state().cancelPendingOrder(); });
    expect(damaged.state().safetyBlocked).toBe(true);
    expect(damaged.runtime.getSnapshot().canonicalBarrier).toBe('action');   // owned by `recover`
    await damaged.unmount();
  });

  it('is withheld while the cursor cannot SEE the order it would cancel', async () => {
    // Created five minutes ahead of the stored cursor: full history blocks
    // mutations, and the cursor-gated view shows nothing to cancel.
    const ahead = orderSessionAt(SID, T0, T0 + 300_000, ORDER_PRICE);
    const h = await mountWithOrder([ahead]);
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(h.repository.cancelCalls).toHaveLength(0);
    expect(h.runtime.pendingCaptures).toBe(0);
    await h.unmount();
  });
});

/**
 * B2e-d — the invalid-action UX defect this checkpoint closes.
 *
 * Each of these reached a repository path that rejects with an `invalid_*` code
 * and therefore SAFETY-BLOCKED a perfectly healthy session.
 */
describe('B2e-d market actions while a pending order works', () => {
  async function mountOrdered(stored = orderSession(T0, T0)) {
    const repository = new RepositoryStub([stored]);
    const h = await mountController([stored], repository);
    await h.state().selectSession(SID);
    return h;
  }

  it('withholds a flat Market Entry without writing or blocking', async () => {
    const h = await mountOrdered();
    await act(async () => { await h.state().enter('long', 1, null); });
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before entering at market.');
    expect(h.runtime.executionCaptures).toBe(0);           // no barrier was even taken
    await h.unmount();
  });

  it('withholds a Scale In on the same authority', async () => {
    /*
     * Hand-built: the domain refuses an order while a position is open, so valid
     * storage cannot hold this pair. The gate is defence in depth, and it must
     * hold on the working set alone.
     */
    const open = openSession();
    const withOrder: BacktestSession = {
      ...open,
      orderEvents: [{ kind: 'created', orderId: OID, eventUtcMs: T0, type: 'buy_limit', price: ORDER_PRICE, quantity: 1 }],
    };
    const h = await mountOrdered(withOrder);
    await act(async () => { await h.state().enter('long', 1, null); });
    expect(h.repository.appendCalls).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.executionCaptures).toBe(0);
    // Exit is deliberately UNCHANGED. It is not exercised against THIS fixture,
    // which is not a valid stored session; the Exit path stays pinned by the
    // released suites and by the detailed panel's own gating tests.
    await h.unmount();
  });

  it('withholds Complete Session without writing or blocking', async () => {
    const h = await mountOrdered();
    await act(async () => { await h.state().complete(); });
    expect(h.repository.completeCalls).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before completing the session.');
    expect(h.runtime.completionCaptures).toBe(0);
    await h.unmount();
  });

  it('restores Market Entry and Complete once the order is cancelled', async () => {
    const repository = new RepositoryStub([orderSession(T0, T0)]);
    const reader = barReader(FLAT_BARS);
    const h = await mountController([orderSession(T0, T0)], repository, async () => reader);
    await h.state().selectSession(SID);
    await act(async () => { await h.state().cancelPendingOrder(); });
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    await act(async () => { await h.state().complete(); });
    expect(repository.completeCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });
});

/**
 * B2e-d remediation — CONTROLLER CROSS-TAB RACES.
 *
 * B2e-d made a working pending order the owner of the whole full history: no
 * Entry — flat open or Scale In — and no completion may be recorded while one
 * exists. The controller's click-time gates read this tab's own `activeRef`,
 * which proves nothing about what another tab did since, and the repository
 * reports the refusal as 'invalid_action'/'invalid_session' — codes that
 * SAFETY-BLOCK a perfectly healthy session.
 *
 * These pin that the frozen command cursor is reconciled against FRESH durable
 * state after the barrier is taken, and that cancel recovery is driven by
 * semantic reclassification rather than by revision replacement.
 */
describe('B2e-d remediation — Entry and Complete reconcile against fresh durable state', () => {
  const flatSession = () => createBacktestSession({
    sessionId: SID, series: session().series,
    progress: { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, createdAt: ISO,
  });

  /** The CREATED event another tab appended after THIS tab last read the session. */
  const remoteOrderOn = (repository: RepositoryStub) => {
    const current = repository.sessions.find((item) => item.sessionId === SID)!;
    repository.replace(appendPendingOrderCreated(
      current, { orderId: OID, type: 'buy_limit', price: ORDER_PRICE, quantity: 1 },
      { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:05:00.000Z',
    ));
  };

  it('withholds a flat Market Entry when another tab placed an order after the barrier', async () => {
    const stored = flatSession();
    const repository = new RepositoryStub([stored]);
    const h = await mountController([stored], repository);
    await act(async () => { await h.state().selectSession(SID); });
    // Tab A's local view still says FLAT and ORDER-FREE, so every click-time
    // gate passes and the canonical barrier is genuinely taken.
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    remoteOrderOn(repository);
    // What the repository WOULD answer if the stale local guard let the command
    // through — the exact code that used to safety-block a healthy session.
    repository.appendQueue = [Promise.resolve({ ok: false as const, code: 'invalid_action' as const, message: 'invalid_action' })];

    await act(async () => { await h.state().enter('long', 1, null); });

    expect(h.runtime.executionCaptures).toBe(1);            // the barrier WAS taken
    expect(repository.appendCalls).toHaveLength(0);         // no Entry ever attempted
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before entering at market.');
    // The fresh durable session — remote order and all — is what is published.
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('withholds a Scale In on the same fresh durable authority', async () => {
    /*
     * Scale In shares ONE `intent.kind === 'entry'` branch with the flat open,
     * so this pins the aggregate-bearing half of it rather than a second
     * mechanism: same barrier, same fresh read, same full-history refusal, and
     * the aggregate's tradeId never reaches the repository.
     */
    const open = openSession();
    const repository = new RepositoryStub([open]);
    const h = await mountController([open], repository);
    await act(async () => { await h.state().selectSession(SID); });
    expect(h.state().projection!.openAggregate).not.toBeNull();
    // Hand-built, exactly as the released Scale-In gate test is: the domain
    // refuses an order while a position is open, so valid storage cannot hold
    // this pair and the gate must hold on the working set alone.
    const current = repository.sessions.find((item) => item.sessionId === SID)!;
    repository.replace({
      ...current, revision: current.revision + 1, updatedAt: '2026-08-14T12:05:00.000Z',
      orderEvents: [{ kind: 'created', orderId: OID, eventUtcMs: T0, type: 'buy_limit', price: ORDER_PRICE, quantity: 1 }],
    });
    repository.appendQueue = [Promise.resolve({ ok: false as const, code: 'invalid_action' as const, message: 'invalid_action' })];

    await act(async () => { await h.state().enter('long', 1, null); });

    expect(h.runtime.executionCaptures).toBe(1);
    expect(repository.appendCalls).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before entering at market.');
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('keeps an unprotected Exit on the ordinary append path after fresh classification', async () => {
    const open = openSession();
    const repository = new RepositoryStub([open]);
    const h = await mountController([open], repository);
    await act(async () => { await h.state().selectSession(SID); });
    const listsBefore = repository.listCalls;
    await act(async () => { await h.state().exit(1); });
    expect(repository.appendCalls).toHaveLength(1);
    expect(repository.appendCalls[0].action.kind).toBe('exit');
    expect(repository.listCalls).toBe(listsBefore + 1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('withholds Complete when another tab placed an order after the barrier', async () => {
    const stored = flatSession();
    const repository = new RepositoryStub([stored]);
    const h = await mountController([stored], repository);
    await act(async () => { await h.state().selectSession(SID); });
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    remoteOrderOn(repository);
    repository.completeQueue = [Promise.resolve({ ok: false as const, code: 'invalid_session' as const, message: 'invalid_session' })];

    await act(async () => { await h.state().complete(); });

    expect(h.runtime.completionCaptures).toBe(1);           // the barrier WAS taken
    expect(repository.completeCalls).toHaveLength(0);       // completeSession never reached
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before completing the session.');
    expect(h.state().activeSession!.status).toBe('active');
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });
});

/**
 * B2e-d remediation — CANCEL RECOVERY IS SEMANTIC, NEVER REVISION-ONLY.
 *
 * `orderId` is captured once, before the operation begins, and stays this
 * command's target for its whole lifetime. A contended or ambiguous cancel
 * proves that something moved and nothing about WHAT, so every recovery
 * reclassifies fresh durable state before any second destructive write.
 */
describe('B2e-d remediation — cancel recovery reclassifies before retrying', () => {
  const OID_2 = '88888888-8888-4888-8888-888888888888';
  const CURSOR: SessionProgress = { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 };

  async function mountCancellable() {
    const stored = orderSession(T0, T0);
    const repository = new RepositoryStub([stored]);
    const reader = barReader(FLAT_BARS);
    const h = await mountController([stored], repository, async () => reader);
    await act(async () => { await h.state().selectSession(SID); });
    return h;
  }

  const currentSession = (h: { repository: RepositoryStub }) =>
    h.repository.sessions.find((item) => item.sessionId === SID)!;

  it('never cancels a replacement O2 after O1 was terminalized elsewhere', async () => {
    const h = await mountCancellable();
    h.repository.cancelQueue = [Promise.resolve({ ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' })];
    // Tab B cancels O1 and places O2 at the SAME semantic cursor while Tab A's
    // first cancel write is in flight.
    let replaced = false;
    h.repository.cancelHook = () => {
      if (replaced) return;
      replaced = true;
      h.repository.replace(appendPendingOrderCreated(
        appendPendingOrderCancelled(currentSession(h), OID, CURSOR, '2026-08-14T12:04:00.000Z'),
        { orderId: OID_2, type: 'buy_limit', price: ORDER_PRICE, quantity: 2 },
        CURSOR, '2026-08-14T12:05:00.000Z',
      ));
    };

    await act(async () => { await h.state().cancelPendingOrder(); });

    // The load-bearing assertion: no SECOND destructive write at all. A
    // revision-only retry would reissue the cancel here and — because Tab B's
    // CANCELLED for O1 sits at this very cursor — converge as a success it
    // never performed, while O2 kept working underneath it.
    expect(h.repository.cancelCalls).toHaveLength(1);
    // And no retry ever targets anything but the intended order.
    expect(h.repository.cancelCalls.every((call) => call.orderId === OID)).toBe(true);
    // O2 is durable truth to ADOPT and render, never something to terminalize.
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID_2]);
    expect(workingPendingOrders(currentSession(h)).map((order) => order.orderId)).toEqual([OID_2]);
    expect(h.state().error).toBe('A different pending order is now working; nothing was cancelled.');
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('still retries — bounded, against O1 — once reclassification proves O1 works', async () => {
    const h = await mountCancellable();
    h.repository.cancelQueue = [Promise.resolve({ ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' })];
    const baseRevision = currentSession(h).revision;
    // An UNRELATED durable change bumps the revision; O1 is untouched.
    let bumped = false;
    h.repository.cancelHook = () => {
      if (bumped) return;
      bumped = true;
      h.repository.replace({ ...currentSession(h), revision: baseRevision + 1, updatedAt: '2026-08-14T12:06:00.000Z' });
    };

    await act(async () => { await h.state().cancelPendingOrder(); });

    expect(h.repository.cancelCalls).toHaveLength(2);
    expect(h.repository.cancelCalls[1].orderId).toBe(OID);
    expect(h.repository.cancelCalls[1].expectedRevision).toBe(baseRevision + 1);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('recovers an outcome_unknown cancel that LANDED, with no second write', async () => {
    const h = await mountCancellable();
    h.repository.cancelQueue = [Promise.resolve({ ok: false as const, code: 'outcome_unknown' as const, message: 'outcome_unknown' })];
    // The write landed and then reported an unknown outcome.
    let landed = false;
    h.repository.cancelHook = () => {
      if (landed) return;
      landed = true;
      h.repository.replace(appendPendingOrderCancelled(currentSession(h), OID, CURSOR, '2026-08-14T12:04:00.000Z'));
    };

    await act(async () => { await h.state().cancelPendingOrder(); });

    // Fresh history proved the exact CANCELLED for O1 exists, so the operation
    // converged idempotently instead of reissuing a destructive command.
    expect(h.repository.cancelCalls).toHaveLength(1);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('lets a remote FILL win during recovery, appending no CANCELLED', async () => {
    const h = await mountCancellable();
    h.repository.cancelQueue = [Promise.resolve({ ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' })];
    let filled = false;
    h.repository.cancelHook = () => {
      if (filled) return;
      filled = true;
      h.repository.replace(remotelyFilledSession());
    };

    await act(async () => { await h.state().cancelPendingOrder(); });

    expect(h.repository.cancelCalls).toHaveLength(1);
    const adopted = h.state().activeSession!;
    expect(adopted.orderEvents.some((event) => event.kind === 'filled' && event.orderId === OID)).toBe(true);
    expect(adopted.orderEvents.some((event) => event.kind === 'cancelled')).toBe(false);
    expect(currentSession(h).orderEvents.some((event) => event.kind === 'cancelled')).toBe(false);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });
});

/**
 * B2e-d remediation — the POST-READ / PRE-WRITE pending-order race.
 *
 * The reconciliation pinned above injects the competing CREATE BEFORE the
 * command's own fresh read, so it only reproduces the stale-at-command-start
 * window. This suite closes the remaining one: the CREATE lands AFTER that read
 * returned and BEFORE `expectedRevision` is validated, so the durable revision
 * moves under a command that read correctly and the refusal arrives as
 * 'stale_revision' — never as the 'invalid_action'/'invalid_session' the earlier
 * reconciliation was written to pre-empt.
 *
 * Every expectation here is SEMANTIC. Nothing converges on the strength of a
 * revision number or a failure code; the outcome is chosen from one fresh
 * durable read, and a 'stale_revision' that does not resolve into a proven
 * working-order conflict keeps the fail-safe classification it has always had.
 */
describe('B2e-d remediation — post-read/pre-write pending-order race', () => {
  const CURSOR: SessionProgress = { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 };
  const REMOTE_ISO = '2026-08-14T12:05:00.000Z';

  const flatSession = () => createBacktestSession({
    sessionId: SID, series: session().series, progress: CURSOR, createdAt: ISO,
  });

  /** Tab B's CREATE, applied through the real domain command. */
  const injectRemoteOrder = (repository: RepositoryStub) => {
    const current = repository.sessions.find((item) => item.sessionId === SID)!;
    repository.replace(appendPendingOrderCreated(
      current, { orderId: OID, type: 'buy_limit', price: ORDER_PRICE, quantity: 1 },
      CURSOR, REMOTE_ISO,
    ));
  };

  /** A competing writer that bumps the revision WITHOUT creating any order. */
  const injectBenignRevisionBump = (repository: RepositoryStub) => {
    const current = repository.sessions.find((item) => item.sessionId === SID)!;
    repository.replace({ ...current, revision: current.revision + 1, updatedAt: REMOTE_ISO });
  };

  /** Fires ONCE, inside the first write only, so no recovery read is shadowed. */
  const once = (run: () => void) => {
    let fired = false;
    return () => { if (fired) return; fired = true; run(); };
  };

  async function mountSelected(stored: BacktestSession) {
    const repository = new RepositoryStub([stored]);
    const h = await mountController([stored], repository);
    await act(async () => { await h.state().selectSession(SID); });
    return { h, repository };
  }

  it('converges softly when a pending order lands between the Entry read and the Entry write', async () => {
    const stored = flatSession();
    const { h, repository } = await mountSelected(stored);
    // Tab A's fresh read WILL see an order-free session: the CREATE has not
    // happened yet and cannot be pre-empted by any amount of reading.
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    const revisionAtRead = h.state().activeSession!.revision;
    const listsBefore = repository.listCalls;
    repository.appendHook = once(() => injectRemoteOrder(repository));

    await act(async () => { await h.state().enter('long', 1, null); });

    // The race really happened: the Entry was submitted against R, and R+1 with
    // a working order is what the repository held by the time it was validated.
    expect(repository.appendCalls).toHaveLength(1);
    expect(repository.appendCalls[0].expectedRevision).toBe(revisionAtRead);
    expect(repository.sessions.find((item) => item.sessionId === SID)!.revision).toBe(revisionAtRead + 1);
    // Exactly ONE recovery read follows the pre-write reconciliation read.
    expect(repository.listCalls).toBe(listsBefore + 2);
    // Soft convergence: no second Entry write, no safety block, barrier released.
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before entering at market.');
    expect(h.state().pending).toBe(false);
    expect(h.state().activeSession!.revision).toBe(revisionAtRead + 1);
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('converges softly when a Scale In loses the same post-read/pre-write race', async () => {
    /*
     * Scale In needs its OWN durable sequence, not a copy of the flat one: the
     * domain refuses a CREATE while a position is open, so the only reachable
     * race is a competing writer that first closes the trade and THEN places the
     * order. That makes the fresh state materially distinct from the flat case —
     * the aggregate this command captured is gone as well as blocked — and it
     * must still converge softly rather than safety-block.
     */
    const open = p3Open(2, null);
    const { h, repository } = await mountSelected(open);
    expect(h.state().projection!.openAggregate).not.toBeNull();
    const revisionAtRead = h.state().activeSession!.revision;
    repository.appendHook = once(() => {
      const current = repository.sessions.find((item) => item.sessionId === SID)!;
      const closed = appendBacktestAction(current, p3ExitAction(P3_EXIT_A, 2, 2, T0), CURSOR, REMOTE_ISO);
      repository.replace(appendPendingOrderCreated(
        closed, { orderId: OID, type: 'buy_limit', price: ORDER_PRICE, quantity: 1 }, CURSOR, REMOTE_ISO,
      ));
    });

    await act(async () => { await h.state().enter('long', 1, null); });

    expect(repository.appendCalls).toHaveLength(1);
    // The captured Scale In was submitted on the aggregate's tradeId and was
    // never re-minted, re-sequenced or reissued against the fresh revision.
    expect(repository.appendCalls[0].action).toMatchObject({ kind: 'entry', tradeId: TID, sequence: 2 });
    expect(repository.appendCalls[0].expectedRevision).toBe(revisionAtRead);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before entering at market.');
    expect(h.state().projection!.openAggregate).toBeNull();
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('converges softly when a pending order lands between the Complete read and the Complete write', async () => {
    const stored = flatSession();
    const { h, repository } = await mountSelected(stored);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    const revisionAtRead = h.state().activeSession!.revision;
    const listsBefore = repository.listCalls;
    repository.completeHook = once(() => injectRemoteOrder(repository));

    await act(async () => { await h.state().complete(); });

    expect(repository.completeCalls).toHaveLength(1);
    expect(repository.completeCalls[0].expectedRevision).toBe(revisionAtRead);
    expect(repository.listCalls).toBe(listsBefore + 2);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('Cancel the working pending order before completing the session.');
    expect(h.state().pending).toBe(false);
    // Not completed by us, and the durable session is still active.
    expect(h.state().activeSession!.status).toBe('active');
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('converges on a completion another writer landed first, without retrying', async () => {
    // The outcome this command asked for is already durably true. Adopting it is
    // convergence, not a manufactured success — and `completeSession` carries no
    // idempotent branch to replay into, so nothing is reissued.
    const stored = flatSession();
    const { h, repository } = await mountSelected(stored);
    repository.completeHook = once(() => {
      const current = repository.sessions.find((item) => item.sessionId === SID)!;
      repository.replace({ ...current, status: 'completed', revision: current.revision + 1, updatedAt: REMOTE_ISO });
    });

    await act(async () => { await h.state().complete(); });

    expect(repository.completeCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('The Replay session was already completed in another tab; the saved state was reloaded.');
    expect(h.state().activeSession!.status).toBe('completed');
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('still fails closed on an Entry stale_revision that is NOT a pending-order conflict', async () => {
    // The remediation is narrow ON PURPOSE. A competing writer that leaves the
    // fresh session active, order-free and on the same contract proves nothing
    // benign, so the released fail-safe — safety block plus an action recovery
    // record — is exactly what must still happen.
    const open = p3Open(2, null);
    const { h, repository } = await mountSelected(open);
    repository.appendHook = once(() => {
      const current = repository.sessions.find((item) => item.sessionId === SID)!;
      repository.replace(appendBacktestAction(current, p3ExitAction(P3_EXIT_A, 2, 2, T0), CURSOR, REMOTE_ISO));
    });

    await act(async () => { await h.state().enter('long', 3, null); });

    expect(repository.appendCalls).toHaveLength(1);
    expect(workingPendingOrders(repository.sessions.find((item) => item.sessionId === SID)!)).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(true);
    expect(h.state().error).toBe('This session changed in another tab. Reload the session before continuing.');
    // The recovery record survives, so `recover` can still classify the write.
    await act(async () => { await h.state().recover(); });
    expect(h.state().safetyBlocked).toBe(false);
    expect(repository.appendCalls).toHaveLength(1);
    await h.unmount();
  });

  it('still fails closed on a Complete stale_revision that is NOT a pending-order conflict', async () => {
    const stored = flatSession();
    const { h, repository } = await mountSelected(stored);
    repository.completeHook = once(() => injectBenignRevisionBump(repository));

    await act(async () => { await h.state().complete(); });

    expect(repository.completeCalls).toHaveLength(1);
    const durable = repository.sessions.find((item) => item.sessionId === SID)!;
    expect(durable.status).toBe('active');
    expect(workingPendingOrders(durable)).toHaveLength(0);
    expect(h.state().safetyBlocked).toBe(true);
    expect(h.state().error).toBe('This session changed in another tab. Reload the session before continuing.');
    await h.unmount();
  });

  it('keeps an unrelated generic Exit stale race on the released fail-safe', async () => {
    const open = p3Open(2, null);
    const { h, repository } = await mountSelected(open);
    const listsBefore = repository.listCalls;
    repository.appendHook = once(() => injectBenignRevisionBump(repository));

    await act(async () => { await h.state().exit(1); });

    expect(repository.appendCalls).toHaveLength(1);
    // One fresh classification read, then one bounded read proving the stale
    // result was not the specific generic -> protected escalation.
    expect(repository.listCalls).toBe(listsBefore + 2);
    expect(h.state().safetyBlocked).toBe(true);
    await h.unmount();
  });
});

/**
 * B2e-e — the pending-order PRICE-REPLACEMENT controller.
 *
 * The interesting halves are the frontier trichotomy and identity. `E === F` is
 * the transform's only legal state, `E > F` must be CERTIFIED first (and a
 * trigger found there makes the FILL win outright), and `E < F` is a soft
 * convergence no certification could rescue. Throughout, O1 and O2 are both
 * frozen for the command's whole lifetime.
 */
describe('B2e-e replacePendingOrderPrice', () => {
  const NEW_PRICE = 99.5;
  const OID_3 = '88888888-8888-4888-8888-888888888888';

  async function mountWithOrder(
    sessions: BacktestSession[], bars: HistoricalBar[] = FLAT_BARS, failReads = false,
  ) {
    const repository = new RepositoryStub(sessions);
    const reader = barReader(bars, failReads);
    const h = await mountController(sessions, repository, async () => reader);
    await h.state().selectSession(sessions[0].sessionId);
    return { ...h, reader };
  }

  /** Another tab cancelled O1 and placed its own replacement O3. */
  const remoteO3Session = (): BacktestSession => appendPendingOrderCreated(
    cancelledOrderSession(), { orderId: OID_3, type: 'buy_limit', price: 101, quantity: 1 },
    { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, '2026-08-14T12:05:00.000Z');

  it('rejects a SELL LIMIT replacement below the captured canonical 1-minute reference without a repository call', async () => {
    const placed = appendPendingOrderCreated(
      createBacktestSession({
        sessionId: SID, series: session().series,
        progress: { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, createdAt: ISO,
      }),
      { orderId: OID, type: 'sell_limit', price: 101, quantity: 1 },
      { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO,
    );
    const h = await mountWithOrder([placed]);
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });
    const before = structuredClone(h.repository.sessions[0]);
    await act(async () => { await h.state().replacePendingOrderPrice(OID, 99.75); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.repository.sessions[0]).toEqual(before);
    expect(h.state().activeSession!.revision).toBe(before.revision);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('replaces DIRECTLY when E === F, with no scan and no frontier write', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.reader.reads.length = 0; h.repository.frontierCalls.length = 0;
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.reader.reads).toHaveLength(0);
    expect(h.repository.frontierCalls).toHaveLength(0);
    expect(h.repository.replaceCalls).toHaveLength(1);
    expect(h.repository.replaceCalls[0].progress.cursorUtcMs).toBe(T0);
    expect(h.repository.replaceCalls[0].replacement.orderId).toBe(OID);
    expect(h.repository.replaceCalls[0].replacement.price).toBe(NEW_PRICE);
    // Neither the cancel nor the place command was used to compose it.
    expect(h.repository.cancelCalls).toHaveLength(0);
    expect(h.repository.placeCalls).toHaveLength(0);
    const fresh = h.state().activeSession!;
    const working = workingPendingOrders(fresh);
    expect(working).toHaveLength(1);
    expect(working[0]).toMatchObject({ price: NEW_PRICE, type: 'buy_limit', quantity: 1 });
    expect(working[0].orderId).toBe(h.repository.replaceCalls[0].replacement.newOrderId);
    expect(h.state().error).toBeNull();
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('writes ONE atomic pair burning ONE revision, never a cancel then a place', async () => {
    const stored = orderSession(T0, T0);
    const h = await mountWithOrder([stored]);
    const before = h.repository.sessions.find((item) => item.sessionId === SID)!.revision;
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    const fresh = h.state().activeSession!;
    expect(fresh.revision).toBe(before + 1);
    expect(fresh.orderEvents.map((event) => [event.kind, event.eventUtcMs]))
      .toEqual([['created', T0], ['cancelled', T0], ['created', T0]]);
    expect(fresh.schemaVersion).toBe(5);
    await h.unmount();
  });

  it('mints O2 in the CONTROLLER, never from the caller', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    const minted = h.repository.replaceCalls[0].replacement.newOrderId;
    expect(minted).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(minted).not.toBe(OID);
    await h.unmount();
  });

  /*
   * SAME-PRICE NO-OP. No barrier, no uuid, no repository call, no revision, no
   * error. The command never leaves the controller at all.
   */
  it('does nothing at all for the price the order already carries', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    const before = h.repository.sessions.find((item) => item.sessionId === SID)!.revision;
    const captures = h.runtime.executionCaptures;
    await act(async () => { await h.state().replacePendingOrderPrice(OID, ORDER_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.runtime.executionCaptures).toBe(captures);    // no canonical command acquired
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.repository.sessions.find((item) => item.sessionId === SID)!.revision).toBe(before);
    expect(h.state().error).toBeNull();
    await h.unmount();
  });

  it('E > F, no trigger: SCANS, advances F through E, RECLASSIFIES, then replaces', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)], FLAT_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000 });
    h.repository.frontierHook = () => { h.runtime.fillPrice = 200; };
    h.reader.reads.length = 0; h.repository.frontierCalls.length = 0;
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.reader.reads.length).toBeGreaterThan(0);
    expect(h.repository.frontierCalls).toEqual([
      { sessionId: SID, expectedRevision: expect.any(Number), targetUtcMs: T0 + 180_000 },
    ]);
    // The certification write happened BEFORE the replacement, never after.
    expect(h.repository.replaceCalls).toHaveLength(1);
    expect(h.repository.replaceCalls[0].progress.cursorUtcMs).toBe(T0 + 180_000);
    expect(h.repository.replaceCalls[0].replacement.capturedReferencePrice).toBe(100);
    expect(h.runtime.executionCaptures).toBe(1);
    const fresh = h.state().activeSession!;
    expect(fresh.conditionalOrderFrontierUtcMs).toBeGreaterThanOrEqual(T0 + 180_000);
    expect(workingPendingOrders(fresh)[0].price).toBe(NEW_PRICE);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('E > F scans first, then rejects an invalid side without a frontier or replacement write', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)], FLAT_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000 });
    const before = structuredClone(h.repository.sessions[0]);
    await act(async () => { await h.state().replacePendingOrderPrice(OID, 100.25); });
    expect(h.reader.reads.length).toBeGreaterThan(0);
    expect(h.repository.frontierCalls).toHaveLength(0);
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.repository.sessions[0]).toEqual(before);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('advances the frontier even when the interval holds no canonical close', async () => {
    // The transform's precondition is literally E === F, so an interval holding
    // no close still needs F advanced through E. A `findLatestCanonicalClose`
    // elision here would simply produce 'frontier_unresolved'.
    const h = await mountWithOrder([orderSession(T0, T0)], FLAT_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 30_000 });
    h.repository.frontierCalls.length = 0;
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.frontierCalls.map((call) => call.targetUtcMs)).toEqual([T0 + 30_000]);
    expect(h.repository.replaceCalls).toHaveLength(1);
    expect(workingPendingOrders(h.state().activeSession!)[0].price).toBe(NEW_PRICE);
    await h.unmount();
  });

  /*
   * FILL BEFORE EDIT. Exactly analogous to a certified cancel: the fill is
   * canonically true, so it wins outright and the edit produces nothing.
   */
  it('E > F, trigger at T <= E: the FILL wins, no replacement, no CANCELLED, no rewind', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)], PENDING_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000 });
    const cursorBefore = h.runtime.getSnapshot().nowUtcMs;
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.fillCalls).toHaveLength(1);
    expect(h.repository.replaceCalls).toHaveLength(0);
    const fresh = h.state().activeSession!;
    // No replacement O2 exists, and the edit appended no CANCELLED of its own.
    expect(fresh.orderEvents.filter((event) => event.kind === 'created')).toHaveLength(1);
    expect(fresh.orderEvents.some((event) => event.kind === 'cancelled')).toBe(false);
    expect(fresh.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    expect(fresh.actions.filter((entry) => entry.kind === 'entry')).toHaveLength(1);
    // The user asked to move a price, not to navigate. No rewind to T.
    expect(h.runtime.getSnapshot().nowUtcMs).toBe(cursorBefore);
    expect(h.runtime.resumeCalls).toHaveLength(1);
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('E > F lets an old-order fill win before rejecting the new price side', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)], PENDING_BARS);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000 });
    await act(async () => { await h.state().replacePendingOrderPrice(OID, 100.25); });
    expect(h.repository.fillCalls).toHaveLength(1);
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.state().activeSession!.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    expect(h.state().activeSession!.orderEvents.some((event) => event.kind === 'cancelled')).toBe(false);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('never derives a trigger from the runtime buffer — a failed READ replaces nothing', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)], PENDING_BARS, true);
    await h.setSnapshot({ nowUtcMs: T0 + 180_000, bars: PENDING_BARS });
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.repository.fillCalls).toHaveLength(0);
    expect(h.repository.frontierCalls).toHaveLength(0);
    expect(workingPendingOrders(h.state().activeSession!)[0].price).toBe(ORDER_PRICE);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  /*
   * E < F. The click-time gate reads THIS tab's view of the frontier; another
   * tab can advance it between that render and the command's own fresh read.
   */
  it('E < F: soft behind_frontier — no write, no rebase, no safety block', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    // Certified far past our frozen edit cursor by another writer.
    h.repository.replace(advanceConditionalOrderFrontier(orderSession(T0, T0), T0 + 600_000));
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.repository.frontierCalls).toHaveLength(0);          // never certified backwards
    expect(h.state().error).toBe('The Replay cursor is behind resolved pending-order history.');
    expect(h.state().safetyBlocked).toBe(false);
    // Fresh durable truth was adopted, and the order still carries its old price.
    expect(h.state().activeSession!.conditionalOrderFrontierUtcMs).toBe(T0 + 600_000);
    expect(workingPendingOrders(h.state().activeSession!)[0].price).toBe(ORDER_PRICE);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('converges truthfully when another tab already FILLED or CANCELLED O1', async () => {
    const filled = await mountWithOrder([orderSession(T0, T0)]);
    filled.repository.replace(remotelyFilledSession());
    await act(async () => { await filled.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(filled.repository.replaceCalls).toHaveLength(0);
    expect(filled.state().safetyBlocked).toBe(false);
    expect(filled.state().error).toBe('The pending order is no longer working; the saved state was reloaded.');
    expect(filled.state().activeSession!.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    await filled.unmount();

    const cancelled = await mountWithOrder([orderSession(T0, T0)]);
    cancelled.repository.replace(cancelledOrderSession());
    await act(async () => { await cancelled.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(cancelled.repository.replaceCalls).toHaveLength(0);
    expect(cancelled.state().safetyBlocked).toBe(false);
    expect(workingPendingOrders(cancelled.state().activeSession!)).toHaveLength(0);
    await cancelled.unmount();
  });

  /*
   * NO TARGET SUBSTITUTION. O1's identity is frozen for the command's whole
   * lifetime; a replacement O3 another tab placed is durable truth to adopt,
   * never something this edit may re-price on O1's behalf.
   */
  it('never re-prices a DIFFERENT working order that replaced O1 elsewhere', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.repository.replace(remoteO3Session());
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.state().error).toBe('A different pending order is now working; nothing was changed.');
    expect(h.state().safetyBlocked).toBe(false);
    const working = workingPendingOrders(h.state().activeSession!);
    expect(working.map((order) => order.orderId)).toEqual([OID_3]);
    expect(working[0].price).toBe(101);                       // O3 untouched
    await h.unmount();
  });

  it('refuses an intended order that is not the durable working one', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    await act(async () => { await h.state().replacePendingOrderPrice(OID_3, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.runtime.pendingCaptures).toBe(0);                // no barrier was ever taken
    expect(workingPendingOrders(h.state().activeSession!)[0].price).toBe(ORDER_PRICE);
    await h.unmount();
  });

  it('reclassifies rather than blocking when the write races a terminal event', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.repository.replaceQueue = [Promise.resolve({ ok: false as const, code: 'invalid_order' as const, message: 'invalid_order' })];
    h.repository.replaceHook = () => { h.repository.replace(remotelyFilledSession()); };
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().activeSession!.orderEvents.some((event) => event.kind === 'filled')).toBe(true);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('retries a contended write ONCE, carrying the SAME O2 uuid', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.repository.replaceQueue = [Promise.resolve({ ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' })];
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(2);
    // A fresh id on the retry would create a SECOND order rather than recover.
    expect(h.repository.replaceCalls[1].replacement.newOrderId)
      .toBe(h.repository.replaceCalls[0].replacement.newOrderId);
    expect(h.repository.replaceCalls[1].replacement.orderId).toBe(OID);
    expect(h.repository.replaceCalls[1].replacement.price).toBe(NEW_PRICE);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(1);
    expect(workingPendingOrders(h.state().activeSession!)[0].price).toBe(NEW_PRICE);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('never blind-retries a contention it cannot classify as the same command', async () => {
    // The revision moved BECAUSE another tab replaced O1 with its own O3.
    // Copying the newer revision and reissuing would re-price a stranger.
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.repository.replaceQueue = [Promise.resolve({ ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' })];
    h.repository.replaceHook = () => { h.repository.replace(remoteO3Session()); };
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(1);
    expect(h.state().error).toBe('A different pending order is now working; nothing was changed.');
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID_3]);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  /*
   * OUTCOME_UNKNOWN. The write landed; the fresh read PROVES the exact pair, so
   * the command recovers as an idempotent success with no second write and no
   * error at all.
   */
  it('recovers an outcome_unknown replacement that actually landed', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.repository.replaceHook = (replacement) => {
      if (h.repository.replaceCalls.length !== 1) return;
      const current = h.repository.sessions.find((item) => item.sessionId === SID)!;
      h.repository.replace(appendPendingOrderReplaced(current, replacement,
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    h.repository.replaceQueue = [Promise.resolve({ ok: false as const, code: 'outcome_unknown' as const, message: 'outcome_unknown' })];
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    // Recognized from fresh durable truth; no second write was needed.
    expect(h.repository.replaceCalls).toHaveLength(1);
    const working = workingPendingOrders(h.state().activeSession!);
    expect(working).toHaveLength(1);
    expect(working[0].price).toBe(NEW_PRICE);
    expect(working[0].orderId).toBe(h.repository.replaceCalls[0].replacement.newOrderId);
    expect(h.state().error).toBeNull();
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });

  it('still recognizes its landed pair after O2 has itself become terminal', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    h.repository.replaceHook = (replacement) => {
      if (h.repository.replaceCalls.length !== 1) return;
      const current = h.repository.sessions.find((item) => item.sessionId === SID)!;
      const landed = appendPendingOrderReplaced(current, replacement,
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO);
      // O2 cancelled afterwards. LATER history cannot unmake the pair.
      h.repository.replace(appendPendingOrderCancelled(landed, replacement.newOrderId,
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    h.repository.replaceQueue = [Promise.resolve({ ok: false as const, code: 'outcome_unknown' as const, message: 'outcome_unknown' })];
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(1);
    expect(h.state().error).toBeNull();
    expect(h.state().safetyBlocked).toBe(false);
    expect(workingPendingOrders(h.state().activeSession!)).toHaveLength(0);
    await h.unmount();
  });

  it('hard-fails on storage damage and on an identity collision', async () => {
    for (const code of ['corrupt', 'verification_failed', 'owner_mismatch', 'id_collision'] as const) {
      const h = await mountWithOrder([orderSession(T0, T0)]);
      h.repository.replaceQueue = [Promise.resolve({ ok: false as const, code, message: code })];
      await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
      expect(h.state().safetyBlocked, code).toBe(true);
      // The barrier belongs to `recover` now; the command never releases it.
      expect(h.runtime.getSnapshot().canonicalBarrier, code).toBe('action');
      await h.unmount();
    }
  });

  it('is refused outright while a canonical barrier is already held', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    await h.setSnapshot({ canonicalBarrier: 'pending_fill' });
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.runtime.pendingCaptures).toBe(0);
    await h.unmount();
  });

  it('is withheld while the cursor cannot SEE the order it would re-price', async () => {
    const ahead = orderSessionAt(SID, T0, T0 + 300_000, ORDER_PRICE);
    const h = await mountWithOrder([ahead]);
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(0);
    expect(h.runtime.pendingCaptures).toBe(0);
    await h.unmount();
  });

  it('abandons without retrying when OWNER authority is lost mid-write', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    const stub = h.repository;
    const gate = deferred<BacktestPendingReplaceResult>();
    stub.replaceQueue = [gate.promise];
    let command!: Promise<void>;
    await act(async () => { command = h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    // The signed-in owner changes while the write is still in flight, which
    // resets the controller and releases every barrier it owned.
    await h.render(OWNER_B, new RepositoryStub([]));
    await act(async () => {
      gate.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' });
      await command;
    });
    // No retry was issued under the lost authority, nothing was blocked, and the
    // abandoned command never released a barrier a newer owner might hold.
    expect(stub.replaceCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('ends every committed outcome paused, with the barrier released', async () => {
    for (const [label, bars, cursor] of [
      ['direct', FLAT_BARS, T0], ['certified', FLAT_BARS, T0 + 180_000], ['fill wins', PENDING_BARS, T0 + 180_000],
    ] as Array<[string, HistoricalBar[], number]>) {
      const h = await mountWithOrder([orderSession(T0, T0)], bars);
      if (cursor !== T0) await h.setSnapshot({ nowUtcMs: cursor });
      await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
      expect(h.runtime.getSnapshot().canonicalBarrier, label).toBeNull();
      expect(h.runtime.getSnapshot().playState, label).toBe('paused');
      expect(h.state().pending, label).toBe(false);
      expect(h.state().safetyBlocked, label).toBe(false);
      await h.unmount();
    }
  });

  it('preserves the type and quantity of every order type it re-prices', async () => {
    for (const type of ['buy_limit', 'sell_limit', 'buy_stop', 'sell_stop'] as const) {
      const placed = appendPendingOrderCreated(
        createBacktestSession({
          sessionId: SID, series: session().series,
          progress: { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, createdAt: ISO,
        }),
        { orderId: OID, type, price: ORDER_PRICE, quantity: 4 },
        { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO,
      );
      const h = await mountWithOrder([placed]);
      const price = type === 'buy_limit' || type === 'sell_stop' ? 99.5 : 100.5;
      await act(async () => { await h.state().replacePendingOrderPrice(OID, price); });
      // The command surface carries neither, so neither can be changed by it.
      expect(Object.keys(h.repository.replaceCalls[0].replacement).sort())
        .toEqual(['capturedReferencePrice', 'newOrderId', 'orderId', 'price']);
      expect(workingPendingOrders(h.state().activeSession!)[0])
        .toMatchObject({ type, quantity: 4, price });
      await h.unmount();
    }
  });

  /*
   * OUR OWN O2 UUID IS SEMANTIC IDENTITY, NOT JUST ANOTHER ORDER.
   *
   * The uuid is minted by this command and by nothing else, so finding it in
   * fresh durable history under terms we never commanded is evidence about US,
   * not about another writer. It is not remote convergence, not 'a different
   * order is working now', and not an ordinary contended write: it is damage,
   * and it takes the same 'id_collision' hard-failure policy the repository
   * applies. Only the EXACT five-part pair recovers as a success.
   */
  const PROGRESS_T0 = { cursorUtcMs: T0, displayTimeframe: '1m' as const, speed: 1 as const };
  type Mounted = Awaited<ReturnType<typeof mountWithOrder>>;

  /**
   * Makes the FIRST write report 'outcome_unknown' while `build` decides what
   * durable history the recovery read then finds.
   */
  const recoverInto = (
    h: Mounted, build: (replacement: PendingOrderReplacement, current: BacktestSession) => BacktestSession,
  ) => {
    h.repository.replaceHook = (replacement) => {
      if (h.repository.replaceCalls.length !== 1) return;
      const current = h.repository.sessions.find((item) => item.sessionId === SID)!;
      h.repository.replace(build(replacement, current));
    };
    h.repository.replaceQueue = [Promise.resolve(
      { ok: false as const, code: 'outcome_unknown' as const, message: 'outcome_unknown' })];
  };

  /** One O2 CREATED carrying OUR uuid, appended after a legal cancel of O1. */
  const damagedO2 = (
    current: BacktestSession, newOrderId: string,
    order: { type: PendingOrderType; price: number; quantity: number },
    createdAtUtcMs = T0,
  ): BacktestSession => appendPendingOrderCreated(
    appendPendingOrderCancelled(current, OID, PROGRESS_T0, ISO),
    { orderId: newOrderId, ...order }, { ...PROGRESS_T0, cursorUtcMs: createdAtUtcMs }, ISO);

  const expectCollision = (h: Mounted, label: string) => {
    expect(h.state().safetyBlocked, label).toBe(true);
    expect(h.state().error, label)
      .toBe('A saved action identity conflicts with this command. The session is safety-blocked.');
    expect(h.state().pending, label).toBe(false);
    // No second write, and the damaged history was never adopted or published.
    expect(h.repository.replaceCalls, label).toHaveLength(1);
    expect(h.state().activeSession!.orderEvents, label).toHaveLength(1);
    // The barrier belongs to `recover` now; the command never releases it.
    expect(h.runtime.getSnapshot().canonicalBarrier, label).toBe('action');
  };

  it('recovers ONLY the EXACT five-part pair as a landed success', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    recoverInto(h, (replacement, current) =>
      appendPendingOrderReplaced(current, replacement, PROGRESS_T0, ISO));
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(1);
    expect(h.state().error).toBeNull();
    expect(h.state().safetyBlocked).toBe(false);
    const working = workingPendingOrders(h.state().activeSession!);
    expect(working[0].price).toBe(NEW_PRICE);
    expect(working[0].orderId).toBe(h.repository.replaceCalls[0].replacement.newOrderId);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('hard-fails id_collision when OUR O2 uuid landed at a divergent PRICE', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    recoverInto(h, (replacement, current) =>
      appendPendingOrderReplaced(current, {
        ...replacement, price: 101, capturedReferencePrice: undefined,
      }, PROGRESS_T0, ISO));
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expectCollision(h, 'price');
    await h.unmount();
  });

  it('hard-fails id_collision when OUR O2 uuid landed at a divergent INSTANT', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    // O1 CANCELLED at E, but O2 CREATED a minute later: not the atomic pair.
    recoverInto(h, (replacement, current) => damagedO2(
      current, replacement.newOrderId,
      { type: 'buy_limit', price: NEW_PRICE, quantity: 1 }, T0 + 60_000));
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expectCollision(h, 'instant');
    await h.unmount();
  });

  it('hard-fails id_collision on a divergent TYPE or QUANTITY under our uuid', async () => {
    for (const [label, order] of [
      ['type', { type: 'sell_stop' as const, price: NEW_PRICE, quantity: 1 }],
      ['quantity', { type: 'buy_limit' as const, price: NEW_PRICE, quantity: 9 }],
    ] as Array<[string, { type: PendingOrderType; price: number; quantity: number }]>) {
      const h = await mountWithOrder([orderSession(T0, T0)]);
      recoverInto(h, (replacement, current) => damagedO2(current, replacement.newOrderId, order));
      await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
      expectCollision(h, label);
      await h.unmount();
    }
  });

  it('leaves a DIFFERENT uuid to the ordinary soft convergence during recovery', async () => {
    // O3 is a stranger's replacement, not our identity under strange terms. It
    // is durable truth to adopt and render, and no substitution target.
    const h = await mountWithOrder([orderSession(T0, T0)]);
    recoverInto(h, () => remoteO3Session());
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    expect(h.repository.replaceCalls).toHaveLength(1);
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().error).toBe('A different pending order is now working; nothing was changed.');
    expect(workingPendingOrders(h.state().activeSession!).map((order) => order.orderId)).toEqual([OID_3]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  /*
   * SERIES BEFORE THE LANDED CLASSIFICATION. Authority is established
   * outside-in, and bytes that satisfy the pair say nothing if they belong to a
   * contract this command never commanded.
   */
  it('validates the SERIES before it will read a replacement pair as landed', async () => {
    const h = await mountWithOrder([orderSession(T0, T0)]);
    recoverInto(h, (replacement, current) => {
      const landed = appendPendingOrderReplaced(current, replacement, PROGRESS_T0, ISO);
      return { ...landed, series: { ...landed.series, expiryMonth: 12 } };
    });
    await act(async () => { await h.state().replacePendingOrderPrice(OID, NEW_PRICE); });
    // Never declared landed, never published as our success under that contract.
    expect(h.state().error).toBe('The Replay contract changed; the pending order was not changed.');
    expect(h.state().safetyBlocked).toBe(false);
    expect(h.state().pending).toBe(false);
    expect(h.repository.replaceCalls).toHaveLength(1);            // no retry either
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    await h.unmount();
  });
});

describe('protective product create/cancel API', () => {
  it('replaces the exact protective identity and mints one P2 for one release intent', async () => {
    const stored = protectedSession('long', ['stop_loss', 'take_profit']);
    const h = await mountController([stored]);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 98.5); });
    const working = workingProtectiveOrders(h.state().activeSession!.protectionEvents);
    expect(working.find((order) => order.type === 'stop_loss')).toMatchObject({ price: 98.5 });
    expect(working.find((order) => order.type === 'take_profit')?.protectiveOrderId).toBe(TAKE_ID);
    expect(new Set(h.repository.protectiveReplaceCalls
      .map((call) => call.replacement.newProtectiveOrderId)).size).toBe(1);
    await h.unmount();
  });

  it('performs a fresh same-price no-op without minting P2 or writing', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const h = await mountController([stored]);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99.5, c: 100, v: 1 }] });
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 99); });
    expect(uuid).not.toHaveBeenCalled();
    expect(h.repository.protectiveReplaceCalls).toHaveLength(0);
    expect(h.state()).toMatchObject({ pending: false, error: null, safetyBlocked: false });
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    uuid.mockRestore();
    await h.unmount();
  });

  it.each([
    ['off tick', 98.6],
    ['Q equality', 100],
    ['wrong Q side', 100.25],
  ] as const)('rejects %s before minting or writing', async (_label, candidate) => {
    const stored = protectedSession('long', ['stop_loss']);
    const h = await mountController([stored]);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99.5, c: 100, v: 1 }] });
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, candidate); });
    expect(uuid).not.toHaveBeenCalled();
    expect(h.repository.protectiveReplaceCalls).toHaveLength(0);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)[0].protectiveOrderId).toBe(STOP_ID);
    uuid.mockRestore();
    await h.unmount();
  });

  it('certifies K > F then replaces exact P1 at K when the old set does not trigger', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const quiet = { t: T0, o: 100, h: 100.5, l: 99.25, c: 100, v: 1 };
    const h = await mountController([stored], new RepositoryStub([stored]), async () => barReader([quiet]));
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [quiet] });
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 98.5); });
    expect(h.repository.frontierCalls).toEqual([
      expect.objectContaining({ targetUtcMs: T0 + 60_000 }),
    ]);
    expect(h.repository.protectiveReplaceCalls).toHaveLength(1);
    expect(h.state().activeSession!.protectionEvents.slice(-2)).toEqual([
      { kind: 'CANCELLED', protectiveOrderId: STOP_ID, eventUtcMs: T0 + 60_000 },
      expect.objectContaining({ kind: 'CREATED', eventUtcMs: T0 + 60_000, price: 98.5 }),
    ]);
    await h.unmount();
  });

  it('rejects a captured replacement when fresh runtime Q changes during frontier contention', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const entryRevision = stored.revision;
    const quiet = { t: T0, o: 100, h: 100.5, l: 99.25, c: 100, v: 1 };
    const changedQ = { ...quiet, l: 98.25, c: 98.5 };
    const repository = new RepositoryStub([stored]);
    const frontierGate = deferred<BacktestRepositoryResult<BacktestSession>>();
    repository.frontierQueue.push(frontierGate.promise);
    const h = await mountController([stored], repository, async () => barReader([quiet]));
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [quiet] });
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');

    let command!: Promise<void>;
    await act(async () => {
      command = h.state().replaceProtectiveOrderPrice!(STOP_ID, 98.5);
      for (let turn = 0; turn < 12 && repository.frontierCalls.length === 0; turn += 1) {
        await Promise.resolve();
      }
    });
    expect(repository.frontierCalls).toHaveLength(1);
    expect(repository.protectiveReplaceCalls).toHaveLength(0);
    expect(uuid).toHaveBeenCalledTimes(1);
    const discardedP2 = uuid.mock.results[0].value;

    // A competing authority advances F while the real command is awaiting its
    // certification write. The source-bar close meaning for Q changes before
    // the controller is allowed to reclassify that contended result.
    const advanced = advanceConditionalOrderFrontier(repository.sessions[0], T0 + 60_000);
    repository.replace(advanced);
    h.runtime.snapshot = { ...h.runtime.snapshot, bars: [changedQ] };
    await act(async () => {
      frontierGate.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' });
      await command;
    });

    expect(repository.protectiveReplaceCalls).toHaveLength(0);
    expect(repository.sessions[0].protectionEvents).toEqual(stored.protectionEvents);
    expect(repository.sessions[0].revision).toBe(entryRevision + 1);
    expect(h.state().activeSession?.revision).toBe(repository.sessions[0].revision);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents))
      .toEqual([expect.objectContaining({ protectiveOrderId: STOP_ID, price: 99 })]);
    expect(h.state()).toMatchObject({
      pending: false, safetyBlocked: false,
      error: 'Replay authority changed; the protective order was not changed.',
    });
    expect(h.runtime.getSnapshot()).toMatchObject({ canonicalBarrier: null, playState: 'paused' });

    // A later, independently released intent gets a fresh identity; the
    // discarded P2 is neither persisted nor reused.
    h.runtime.snapshot = { ...h.runtime.snapshot, bars: [quiet] };
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 98.5); });
    expect(uuid).toHaveBeenCalledTimes(2);
    expect(uuid.mock.results[1].value).not.toBe(discardedP2);
    expect(repository.protectiveReplaceCalls).toHaveLength(1);
    expect(repository.protectiveReplaceCalls[0].replacement.newProtectiveOrderId)
      .toBe(uuid.mock.results[1].value);
    expect(repository.sessions[0].protectionEvents.some(
      (event) => event.protectiveOrderId === discardedP2,
    )).toBe(false);
    uuid.mockRestore();
    await h.unmount();
  });

  it('revalidates a captured replacement against a fresh sibling after frontier contention', async () => {
    const stored = protectedSession('long', ['stop_loss', 'take_profit']);
    const entryRevision = stored.revision;
    const quiet = { t: T0, o: 100, h: 100.5, l: 99.25, c: 100, v: 1 };
    const repository = new RepositoryStub([stored]);
    const frontierGate = deferred<BacktestRepositoryResult<BacktestSession>>();
    repository.frontierQueue.push(frontierGate.promise);
    const h = await mountController([stored], repository, async () => barReader([quiet]));
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [quiet] });
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');

    let command!: Promise<void>;
    await act(async () => {
      command = h.state().replaceProtectiveOrderPrice!(STOP_ID, 99.5);
      for (let turn = 0; turn < 12 && repository.frontierCalls.length === 0; turn += 1) {
        await Promise.resolve();
      }
    });
    expect(repository.frontierCalls).toHaveLength(1);
    expect(repository.protectiveReplaceCalls).toHaveLength(0);
    expect(uuid).toHaveBeenCalledTimes(1);
    const discardedP2 = uuid.mock.results[0].value;

    // The competing writer preserves exact P1 but replaces S1 with S2 at the
    // certified cursor. Candidate 99.5 was valid below S1=101; equality with
    // fresh S2=99.5 must now reject it.
    const siblingS2 = 'abababab-abab-4bab-8bab-abababababab';
    const advanced = advanceConditionalOrderFrontier(repository.sessions[0], T0 + 60_000);
    const withFreshSibling = appendProtectiveOrderReplaced(advanced, {
      protectiveOrderId: TAKE_ID, newProtectiveOrderId: siblingS2,
      price: 99.5, capturedReferencePrice: 99.25,
    }, { cursorUtcMs: T0 + 60_000, displayTimeframe: '1m', speed: 1 }, ISO);
    repository.replace(withFreshSibling);
    await act(async () => {
      frontierGate.resolve({ ok: false, code: 'stale_revision', message: 'stale_revision' });
      await command;
    });

    expect(repository.protectiveReplaceCalls).toHaveLength(0);
    expect(repository.sessions[0].revision).toBe(entryRevision + 2);
    expect(h.state().activeSession?.revision).toBe(repository.sessions[0].revision);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)).toEqual([
      expect.objectContaining({ protectiveOrderId: STOP_ID, price: 99 }),
      expect.objectContaining({ protectiveOrderId: siblingS2, price: 99.5 }),
    ]);
    expect(h.state()).toMatchObject({
      pending: false, safetyBlocked: false,
      error: 'Fresh protective authority rejects the proposed price; nothing was changed.',
    });
    expect(h.runtime.getSnapshot()).toMatchObject({ canonicalBarrier: null, playState: 'paused' });

    // A later valid move mints a distinct P2 and leaves fresh S2 untouched.
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 99.25); });
    expect(uuid).toHaveBeenCalledTimes(2);
    expect(uuid.mock.results[1].value).not.toBe(discardedP2);
    expect(repository.protectiveReplaceCalls).toHaveLength(1);
    expect(repository.protectiveReplaceCalls[0].replacement.newProtectiveOrderId)
      .toBe(uuid.mock.results[1].value);
    expect(repository.sessions[0].protectionEvents.some(
      (event) => event.protectiveOrderId === discardedP2,
    )).toBe(false);
    expect(workingProtectiveOrders(repository.sessions[0].protectionEvents))
      .toContainEqual(expect.objectContaining({ protectiveOrderId: siblingS2, price: 99.5 }));
    uuid.mockRestore();
    await h.unmount();
  });

  it('lets an old-P1 trigger exactly at K win and writes no replacement pair', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const trigger = protectiveTriggerBar('long', 'stop_loss', false, T0);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => barReader([trigger]));
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [trigger] });
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 98.5); });
    expect(h.repository.protectiveReplaceCalls).toHaveLength(0);
    expect(h.state().activeSession!.protectionEvents.filter((event) => event.kind === 'FILLED'))
      .toHaveLength(1);
    expect(h.state().activeSession!.protectionEvents.filter((event) => event.kind === 'CANCELLED'))
      .toHaveLength(0);
    await h.unmount();
  });

  it('never retroactively scans P2 across (F,K]', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    // Old P1=99 is safe; proposed P2=99.5 would have triggered on this bar.
    const p2OnlyTrigger = { t: T0, o: 100, h: 100.5, l: 99.25, c: 100, v: 1 };
    const h = await mountController([stored], new RepositoryStub([stored]),
      async () => barReader([p2OnlyTrigger]));
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [p2OnlyTrigger] });
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 99.5); });
    expect(h.repository.protectiveTriggerCalls).toHaveLength(0);
    expect(h.repository.protectiveReplaceCalls).toHaveLength(1);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)[0]).toMatchObject({ price: 99.5 });
    await h.unmount();
  });

  it('retries an ambiguous not-landed write with the exact same once-minted P2', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const repository = new RepositoryStub([stored]);
    repository.protectiveReplaceQueue.push({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' });
    const h = await mountController([stored], repository);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99.5, c: 100, v: 1 }] });
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 98.5); });
    expect(repository.protectiveReplaceCalls).toHaveLength(2);
    expect(repository.protectiveReplaceCalls[1].replacement.newProtectiveOrderId)
      .toBe(repository.protectiveReplaceCalls[0].replacement.newProtectiveOrderId);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)).toHaveLength(1);
    await h.unmount();
  });

  it('never retargets stale P1 onto another tab replacement P3', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const repository = new RepositoryStub([stored]);
    const P3 = 'abababab-abab-4bab-8bab-abababababab';
    repository.protectiveReplaceHook = () => {
      repository.protectiveReplaceHook = undefined;
      repository.replace(appendProtectiveOrderReplaced(repository.sessions[0], {
        protectiveOrderId: STOP_ID, newProtectiveOrderId: P3,
        price: 98.75, capturedReferencePrice: 100,
      }, { cursorUtcMs: T0, displayTimeframe: '1m', speed: 1 }, ISO));
    };
    const h = await mountController([stored], repository);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99.5, c: 100, v: 1 }] });
    await act(async () => { await h.state().replaceProtectiveOrderPrice!(STOP_ID, 98.5); });
    expect(repository.protectiveReplaceCalls).toHaveLength(1);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents))
      .toEqual([expect.objectContaining({ protectiveOrderId: P3, price: 98.75 })]);
    expect(h.state().safetyBlocked).toBe(false);
    await h.unmount();
  });

  it('fully exits after the product-reachable same-cursor protective create/cancel sequence', async () => {
    const h = await mountController([openSession()]);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });

    await act(async () => { await h.state().createProtectiveOrder('stop_loss', 99, 100); });
    const firstStopId = h.repository.protectiveCreateCalls[0].creation.protectiveOrderId;
    await act(async () => { await h.state().cancelProtectiveOrder(firstStopId); });
    await act(async () => { await h.state().createProtectiveOrder('take_profit', 101, 100); });
    const takeId = h.repository.protectiveCreateCalls[1].creation.protectiveOrderId;
    await act(async () => { await h.state().createProtectiveOrder('stop_loss', 99, 100); });
    const siblingStopId = h.repository.protectiveCreateCalls[2].creation.protectiveOrderId;
    await act(async () => { await h.state().cancelProtectiveOrder(takeId); });
    await act(async () => { await h.state().cancelProtectiveOrder(siblingStopId); });
    await act(async () => { await h.state().exit(1); });

    const durable = h.repository.sessions[0];
    expect(h.repository.appendCalls).toHaveLength(1);
    expect(h.repository.appendCalls[0]).toMatchObject({
      action: { kind: 'exit', quantity: 1 }, progress: { cursorUtcMs: T0 },
    });
    expect(projectBacktestSession(durable, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
    expect(workingProtectiveOrders(durable.protectionEvents)).toEqual([]);
    expect(durable.protectionEvents).toEqual([
      expect.objectContaining({ kind: 'CREATED', protectiveOrderId: firstStopId, eventUtcMs: T0 }),
      { kind: 'CANCELLED', protectiveOrderId: firstStopId, eventUtcMs: T0 },
      expect.objectContaining({ kind: 'CREATED', protectiveOrderId: takeId, eventUtcMs: T0 }),
      expect.objectContaining({ kind: 'CREATED', protectiveOrderId: siblingStopId, eventUtcMs: T0 }),
      { kind: 'CANCELLED', protectiveOrderId: takeId, eventUtcMs: T0 },
      { kind: 'CANCELLED', protectiveOrderId: siblingStopId, eventUtcMs: T0 },
    ]);
    expect(validateBacktestSession(durable)).toBe(true);
    expect(h.state()).toMatchObject({ error: null, safetyBlocked: false, pending: false });
    await h.unmount();
  });

  it('captures exact type, price and advisory Q, then cancels the exact durable id', async () => {
    const h = await mountController([openSession()]);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });
    await act(async () => { await h.state().createProtectiveOrder('stop_loss', 99, 100); });
    expect(h.repository.protectiveCreateCalls).toHaveLength(1);
    expect(h.repository.protectiveCreateCalls[0]).toMatchObject({
      creation: { tradeId: TID, type: 'stop_loss', price: 99, capturedReferencePrice: 100 },
      progress: { cursorUtcMs: T0 },
    });
    const id = h.repository.protectiveCreateCalls[0].creation.protectiveOrderId;
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)
      .map((order) => order.protectiveOrderId)).toEqual([id]);
    await act(async () => { await h.state().cancelProtectiveOrder(id); });
    expect(h.repository.protectiveCancelCalls).toEqual([
      expect.objectContaining({ cancellation: { protectiveOrderId: id, tradeId: TID } }),
    ]);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)).toEqual([]);
    expect(h.runtime.getSnapshot().canonicalBarrier).toBeNull();
    await h.unmount();
  });

  it('reuses one identity after an ambiguous create and performs one real application', async () => {
    const repository = new RepositoryStub([openSession()]);
    repository.protectiveCreateQueue.push({ ok: false, code: 'outcome_unknown', message: 'outcome_unknown' });
    const h = await mountController([openSession()], repository);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });
    await act(async () => { await h.state().createProtectiveOrder('take_profit', 101, 100); });
    expect(repository.protectiveCreateCalls).toHaveLength(2);
    expect(repository.protectiveCreateCalls[1].creation.protectiveOrderId)
      .toBe(repository.protectiveCreateCalls[0].creation.protectiveOrderId);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)).toHaveLength(1);
    await h.unmount();
  });

  it('never reports protective creation success after a definite repository rejection', async () => {
    const repository = new RepositoryStub([openSession()]);
    repository.protectiveCreateQueue.push({ ok: false, code: 'write_failed', message: 'write_failed' });
    const h = await mountController([openSession()], repository);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });
    await act(async () => { await h.state().createProtectiveOrder('stop_loss', 99, 100); });
    expect(repository.protectiveCreateCalls).toHaveLength(1);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)).toEqual([]);
    expect(h.state()).toMatchObject({ pending: false, safetyBlocked: true, error: 'Replay sessions could not be written.' });
    expect(h.runtime.getSnapshot().canonicalBarrier).toBe('action');
    await h.unmount();
  });

  it('never redirects targeted cancellation to the sibling', async () => {
    const stored = protectedSession('long', ['stop_loss', 'take_profit']);
    const h = await mountController([stored]);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ bars: [{ t: T0 - 60_000, o: 100, h: 101, l: 99, c: 100, v: 1 }] });
    await act(async () => { await h.state().cancelProtectiveOrder(STOP_ID); });
    expect(h.repository.protectiveCancelCalls[0].cancellation.protectiveOrderId).toBe(STOP_ID);
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)
      .map((order) => order.protectiveOrderId)).toEqual([TAKE_ID]);
    await h.unmount();
  });

  it('lets a trigger in (F,K] win over targeted cancellation', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const reader = barReader([protectiveTriggerBar('long', 'stop_loss', false, T0)]);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [protectiveTriggerBar('long', 'stop_loss', false, T0)] });
    await act(async () => { await h.state().cancelProtectiveOrder(STOP_ID); });
    expect(h.repository.protectiveCancelCalls).toHaveLength(0);
    expect(h.state().activeSession!.protectionEvents.filter((event) => event.kind === 'FILLED')).toHaveLength(1);
    expect(projectBacktestSession(h.state().activeSession!, Number.MAX_SAFE_INTEGER).openAggregate).toBeNull();
    await h.unmount();
  });

  it('certifies (F,K] before creating a sibling and preserves the frozen terms', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const quiet = { t: T0, o: 100, h: 100.5, l: 99.5, c: 100, v: 1 };
    const reader = barReader([quiet]);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [quiet] });
    await act(async () => { await h.state().createProtectiveOrder('take_profit', 101, 100); });
    expect(h.repository.frontierCalls[0]).toMatchObject({ targetUtcMs: T0 + 60_000 });
    expect(h.repository.protectiveCreateCalls).toHaveLength(1);
    expect(h.repository.protectiveCreateCalls[0].creation).toMatchObject({
      type: 'take_profit', price: 101, capturedReferencePrice: 100, tradeId: TID,
    });
    expect(workingProtectiveOrders(h.state().activeSession!.protectionEvents)).toHaveLength(2);
    await h.unmount();
  });

  it('lets a trigger in (F,K] win over sibling creation', async () => {
    const stored = protectedSession('long', ['stop_loss']);
    const trigger = protectiveTriggerBar('long', 'stop_loss', false, T0);
    const reader = barReader([trigger]);
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await act(async () => { await h.state().selectSession(SID); });
    await h.setSnapshot({ nowUtcMs: T0 + 60_000, bars: [trigger] });
    await act(async () => { await h.state().createProtectiveOrder('take_profit', 101, 100); });
    expect(h.repository.protectiveCreateCalls).toHaveLength(0);
    expect(h.state().activeSession!.protectionEvents.filter((event) => event.kind === 'FILLED')).toHaveLength(1);
    await h.unmount();
  });
});

describe('Gate A — unsupported-schema controller hydration', () => {
  it('Gate A 13 — pauses and safety-blocks unsupported-schema hydration without exposing sessions or mutating', async () => {
    const repository = new RepositoryStub([session()]);
    repository.listQueue.push(Promise.resolve({
      ok: false, code: 'unsupported_schema', message: 'Stored Replay sessions use an unsupported schema.',
    }));
    const h = await mountController([session()], repository);

    expect(h.state()).toMatchObject({
      hydrated: true,
      pending: false,
      safetyBlocked: true,
      sessions: [],
      activeSession: null,
      error: 'Stored Replay-session data uses an unsupported schema.',
    });
    expect(h.runtime.pause).toHaveBeenCalledTimes(1);
    expect(h.runtime.getSnapshot().playState).toBe('paused');
    expect(h.runtime.setSessionSafetyBlock).toHaveBeenLastCalledWith(true);
    expect(repository.listCalls).toBe(1);
    expect(repository.createCalls).toEqual([]);
    expect(repository.saveCalls).toEqual([]);
    expect(repository.appendCalls).toEqual([]);
    expect(repository.completeCalls).toEqual([]);
    expect(repository.placeCalls).toEqual([]);
    expect(repository.protectiveCreateCalls).toEqual([]);
    await h.unmount();
  });
});
