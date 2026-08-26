import React, { act, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  advancePendingOrderFrontier, appendBacktestAction, appendPendingOrderCancelled, appendPendingOrderCreated,
  appendPendingOrderFill, createBacktestSession, projectBacktestSession, validateBacktestSession,
  workingPendingOrders, type PendingOrderFill, type PendingOrderPlacement,
} from '@calculations/backtestSession.js';
import { submitReplayEntryIntent } from '@components/replay/ReplayTradingPanel.js';
import {
  REPLAY_CHECKPOINT_INTERVAL_MS, buildCanonicalReplayAction, captureReplayProgress, coalesceReplayCheckpoint,
  earliestPendingFillDecisionUtcMs, resolvePendingActionRecovery, samePendingOrderTerms, shouldPersistReplayCheckpoint,
  useReplaySessions, type ReplaySessionsState,
} from './useReplaySessions.js';
import { UserStorageProvider } from '@contexts/UserStorageContext.js';
import { createUserStorageScope, type RawStorage, type UserStorageScope } from '@services/storageNamespace.js';
import {
  BACKTEST_SESSIONS_STORAGE_KEY, createBacktestSessionRepository,
  type BacktestPendingCancelResult, type BacktestPendingFillResult, type BacktestPendingOrderCommands,
  type BacktestPendingPlaceResult, type BacktestSessionRepository, type BacktestRepositoryResult,
} from '@services/backtestSessionRepository.js';
import type { ForwardResolution, ForwardResolver, ReplayRuntime } from '@services/replayRuntime.js';
import { createReplayRuntime } from '@services/replayRuntime.js';
import type {
  HistoricalAvailability, HistoricalBarReader, HistoricalReadRequest, HistoricalReadResult,
} from '@services/historicalBarReader.js';
import type { HistoricalBar, HistoricalSeriesIdentity } from '@apptypes/marketData.js';
import type { PendingOrderCreatedEvent } from '@apptypes/pendingOrder.js';
import type { BacktestAction, BacktestEntryAction, BacktestSession, SessionProgress } from '@apptypes/backtestSession.js';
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

interface RecordingReader extends HistoricalBarReader { reads: HistoricalReadRequest[] }

function barReader(bars: HistoricalBar[], failReads = false): RecordingReader {
  const reads: HistoricalReadRequest[] = [];
  return {
    reads,
    async getLocalAvailability(): Promise<HistoricalAvailability> {
      return { available: true, observedFirstUtcMs: bars[0].t, observedLastUtcMs: bars[bars.length - 1].t, observedDays: ['2023-11-14'] };
    },
    async readBars(request: HistoricalReadRequest): Promise<HistoricalReadResult> {
      reads.push(request);
      if (failReads) return { ok: false, reason: 'read_failed', message: 'read_failed' };
      return productionRead(bars.filter((bar) => bar.t >= request.fromUtcMs && bar.t < request.toUtcMs));
    },
  };
}

class RepositoryStub implements BacktestSessionRepository, BacktestPendingOrderCommands {
  sessions: BacktestSession[];
  listCalls = 0;
  createCalls: BacktestSession[] = [];
  saveCalls: Array<{ sessionId: string; expectedRevision: number; progress: SessionProgress }> = [];
  appendCalls: Array<{ sessionId: string; expectedRevision: number; action: BacktestAction; progress: SessionProgress }> = [];
  completeCalls: Array<{ sessionId: string; expectedRevision: number; progress: SessionProgress }> = [];
  listQueue: Array<Promise<BacktestRepositoryResult<BacktestSession[]>>> = [];
  saveQueue: Array<Promise<BacktestRepositoryResult<BacktestSession>>> = [];
  appendQueue: Array<Promise<BacktestRepositoryResult<BacktestSession>>> = [];
  completeQueue: Array<Promise<BacktestRepositoryResult<BacktestSession>>> = [];
  fillCalls: Array<{ sessionId: string; expectedRevision: number; command: PendingOrderFill }> = [];
  fillQueue: Array<Promise<BacktestPendingFillResult>> = [];
  /** Runs INSIDE the fill command, so a concurrent writer can be simulated mid-flight. */
  fillHook: ((command: PendingOrderFill) => void) | undefined = undefined;
  frontierCalls: Array<{ sessionId: string; expectedRevision: number; targetUtcMs: number }> = [];
  frontierQueue: Array<Promise<BacktestRepositoryResult<BacktestSession>>> = [];
  /** Runs INSIDE the frontier command, so a concurrent writer can be simulated mid-flight. */
  frontierHook: ((targetUtcMs: number) => void) | undefined = undefined;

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

  async appendAction(sessionId: string, expectedRevision: number, value: BacktestAction, progress: SessionProgress, updatedAt: string) {
    this.appendCalls.push({ sessionId, expectedRevision, action: clone(value), progress: clone(progress) });
    const queued = this.appendQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const next = appendBacktestAction(current, value, progress, updatedAt);
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async completeSession(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string) {
    this.completeCalls.push({ sessionId, expectedRevision, progress: clone(progress) });
    const queued = this.completeQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const next: BacktestSession = { ...current, ...progress, status: 'completed', revision: current.revision + 1, updatedAt };
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async placePendingOrder(sessionId: string, _expectedRevision: number, order: PendingOrderPlacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingPlaceResult> {
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const next = appendPendingOrderCreated(current, order, progress, updatedAt);
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async cancelPendingOrder(sessionId: string, _expectedRevision: number, orderId: string, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingCancelResult> {
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    const next = appendPendingOrderCancelled(current, orderId, progress, updatedAt);
    this.replace(next); return { ok: true as const, value: clone(next) };
  }

  async advancePendingOrderFrontier(sessionId: string, expectedRevision: number, targetUtcMs: number): Promise<BacktestRepositoryResult<BacktestSession>> {
    this.frontierCalls.push({ sessionId, expectedRevision, targetUtcMs });
    const hook = this.frontierHook; if (hook !== undefined) hook(targetUtcMs);
    const queued = this.frontierQueue.shift(); if (queued) return queued;
    const current = this.sessions.find((item) => item.sessionId === sessionId)!;
    // The idempotent path the real command decides ahead of its revision and
    // status checks: no write, no revision bump.
    if (current.pendingOrderFrontierUtcMs >= targetUtcMs) {
      return { ok: true as const, value: clone(current), idempotent: true };
    }
    // STATUS BEFORE REVISION, exactly as the real command orders them. Without
    // this a concurrent completion could only ever surface as 'stale_revision'
    // here, and the controller's handling of the real code would go unexercised.
    if (current.status === 'completed') return { ok: false as const, code: 'invalid_session' as const, message: 'Completed sessions are immutable.' };
    if (current.revision !== expectedRevision) return { ok: false as const, code: 'stale_revision' as const, message: 'stale_revision' };
    const next = advancePendingOrderFrontier(current, targetUtcMs);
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
type SessionRepositoryPort = BacktestSessionRepository & BacktestPendingOrderCommands;

interface ProductionMountedHarness<T extends SessionRepositoryPort = RepositoryStub> {
  repository: T;
  runtime: ReplayRuntime;
  state(): ReplaySessionsState;
  select(sessionId?: string): Promise<void>;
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
  const runtime = createReplayRuntime({
    openReader, monotonicNow: () => 0,
    requestFrame: () => { frameId += 1; return frameId; }, cancelFrame: () => {},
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
  return h.repository.sessions.find((item) => item.sessionId === sessionId)!.pendingOrderFrontierUtcMs;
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
        schemaVersion: 3,
        ownerUserId: OWNER_A,
        sessions: {
          [generatedSessionId]: expect.objectContaining({
            schemaVersion: 3, sessionId: generatedSessionId, series: loadedSeries,
            status: 'active', revision: 1, actions: [], orderEvents: [],
          }),
        },
      });
      expect(currentState.sessions).toHaveLength(1);
      expect(currentState.sessions[0]).toMatchObject({
        schemaVersion: 3, sessionId: generatedSessionId, series: loadedSeries,
        status: 'active', revision: 1, actions: [], orderEvents: [],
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
    const certified = { ...session(), pendingOrderFrontierUtcMs: T0 + 60_000 };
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
      SID, storedRevision(h), { orderId: OID, type: 'buy_limit', price: ORDER_PRICE, quantity: 1 },
      { cursorUtcMs: T0 + 80_000, displayTimeframe: '1m', speed: 1 }, ISO,
    );
    expect(placed.ok).toBe(true);
    // Nothing was skipped: there is no canonical close in `(80s, 100s]` for it
    // to have missed, and the next movement that does cross one resolves it.
    await h.unmount();
  });

  it('skips certification entirely when the target is already inside the frontier', async () => {
    const reader = barReader(PENDING_BARS);
    const certified = { ...session(), pendingOrderFrontierUtcMs: T0 + 600_000 };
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
      h.repository.replace({ ...remotelyFilledSession(), pendingOrderFrontierUtcMs: T0 + 600_000 });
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
    const stored = { ...session(), cursorUtcMs: T0, pendingOrderFrontierUtcMs: T0 + 600_000 };
    const h = await mountController([stored], new RepositoryStub([stored]), async () => reader);
    await select(h);

    expect(h.state().activeSession?.cursorUtcMs).toBe(T0);
    expect(h.state().activeSession?.pendingOrderFrontierUtcMs).toBe(T0 + 600_000);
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
