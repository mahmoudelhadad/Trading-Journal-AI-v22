import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useUserStorage } from '@contexts/UserStorageContext.js';
import {
  canonicalActionEqual, createBacktestSession, deriveMarketEntryProtectionPrices, isPendingOrderPriceSemanticallyValid,
  projectBacktestSession, sameSessionSeries,
  validateBacktestSession, validateInitialStop,
  workingPendingOrders,
  type MarketEntryWithProtection, type PendingOrderFill, type PendingOrderPlacement, type PendingOrderReplacement,
  type ProtectiveOrderCancellation, type ProtectiveOrderCreation, type ProtectiveOrderReplacement, type ProtectiveTrigger,
} from '@calculations/backtestSession.js';
import { workingProtectiveOrders } from '@calculations/protectiveOrder.js';
import {
  canCancelPendingOrder, canCancelProtectiveOrder, canEditPendingOrderPrice, canEditProtectiveOrderPrice,
  canPlacePendingOrder, canPlaceProtectiveOrder,
  durableWorkingPendingOrder, lastRevealedClose, roundPriceToTick,
  isPendingOrderBlockingMarketAction,
} from '@calculations/replayWorkspace.js';
import { findLatestCanonicalClose, scanPendingOrderForward } from '@services/pendingOrderResolver.js';
import { scanProtectiveOrdersForward } from '@services/protectiveOrderResolver.js';
import {
  createBacktestSessionRepository, type BacktestCertifiedManualExitCommands, type BacktestProtectedEntryCommands,
  type BacktestPendingFillFailureCode, type BacktestProtectiveOrderCommands,
  type BacktestProtectiveTriggerFailureCode,
  type BacktestPendingOrderCommands, type BacktestSessionRepository, type CertifiedManualExitRequest,
} from '@services/backtestSessionRepository.js';
import type { ForwardResolution, ReplayRuntime } from '@services/replayRuntime.js';
import type { HistoricalBarReader } from '@services/historicalBarReader.js';
import type { HistoricalBar } from '@apptypes/marketData.js';
import type {
  PendingOrderCreatedEvent, PendingOrderType, ProjectedPendingOrder,
} from '@apptypes/pendingOrder.js';
import type { ProtectiveOrderCreatedEvent, ProtectiveOrderType } from '@apptypes/protectiveOrder.js';
import type { ReplaySnapshot, ReplaySpeed, ReplayTimeframe } from '@apptypes/replay.js';
import type {
  BacktestAction, BacktestSession, SessionProgress,
} from '@apptypes/backtestSession.js';
import type { ExecutionFill } from '@apptypes/backtestSession.js';
import { getFuturesInstrument } from '@constants/futuresInstruments.js';

interface PendingRecovery {
  kind: 'action' | 'completion';
  action?: BacktestAction;
}

/**
 * The smallest in-memory record that identifies ONE ambiguous pending fill.
 *
 * It exists so an interrupted fill is retried as the SAME fill rather than
 * minted afresh, and so no new candidate is started while one is unresolved.
 * It is deliberately not persisted: if the durable write landed, the fresh
 * session proves it through the FILLED event and its linked Entry; if it did
 * not land, the order is still working and a deterministic rescan may safely
 * mint a new identity.
 */
interface PendingFillRecovery {
  sessionId: string;
  orderId: string;
  bar: HistoricalBar;
  actionId: string;
  tradeId: string;
  clientCreatedAt: string;
}

/** What ONE pending-fill commit attempt sequence established. */
type PendingFillCommit =
  | { kind: 'committed'; session: BacktestSession; decisionUtcMs: number }
  /** Another writer terminalized the order; the caller re-reasons from this session. */
  | { kind: 'reclassify'; session: BacktestSession }
  /** Nothing was established. The controller has already failed closed. */
  | { kind: 'abandoned' };

/** What ONE protective-trigger command attempt sequence established. */
type ProtectiveTriggerCommit =
  | { kind: 'committed'; session: BacktestSession; decisionUtcMs: number }
  | { kind: 'reclassify'; session: BacktestSession }
  | { kind: 'abandoned' };

type CertifiedManualExitCommit =
  | { kind: 'committed'; session: BacktestSession }
  | { kind: 'reclassify'; session: BacktestSession }
  | { kind: 'abandoned' };

export interface ReplaySessionsState {
  sessions: BacktestSession[];
  activeSession: BacktestSession | null;
  projection: ReturnType<typeof projectBacktestSession> | null;
  hydrated: boolean;
  pending: boolean;
  safetyBlocked: boolean;
  error: string | null;
  createCurrentSession(): Promise<void>;
  selectSession(sessionId: string): Promise<void>;
  leaveSession(): Promise<void>;
  /**
   * Flat: opens a new trade with a new tradeId and the supplied stop.
   * Open: same-side Scale In on the existing aggregate tradeId. The side must
   * match the open aggregate, and `initialStopPrice` is ignored because the
   * episode's stop contract is immutable and inherited from the first Entry.
   */
  enter(side: 'long' | 'short', quantity: number, initialStopPrice: number | null): Promise<void>;
  enterWithProtection(
    side: 'long' | 'short', quantity: number, initialStopPrice: number | null,
    stopLossTicks: number, takeProfitTicks: number,
  ): Promise<void>;
  /**
   * Exits `quantity` contracts. Omitting it means "exit all": the remaining
   * quantity verified at intent-capture time is frozen into the candidate and
   * never recomputed afterwards.
   */
  exit(quantity?: number): Promise<void>;
  complete(): Promise<void>;
  /**
   * B2e-d — places ONE working pending order at the frozen command cursor.
   *
   * The caller supplies only the three things a user actually chose. The
   * `orderId`, the session, the revision, the cursor, the side (derived from the
   * type) and every event object are the controller's, so no surface can mint an
   * identity, rebase a cursor or construct a canonical event.
   */
  placePendingOrder(type: PendingOrderType, price: number, quantity: number): Promise<void>;
  /**
   * B2e-d — cancels THE working pending order. No `orderId` argument exists,
   * because at most one order can ever be working in the full history and the
   * controller reads which one from fresh durable state rather than from the
   * caller's possibly stale view.
   */
  cancelPendingOrder(): Promise<void>;
  createProtectiveOrder(type: ProtectiveOrderType, price: number, capturedReferencePrice: number): Promise<void>;
  cancelProtectiveOrder(intendedProtectiveOrderId: string): Promise<void>;
  replaceProtectiveOrderPrice?(intendedProtectiveOrderId: string, candidatePrice: number): Promise<void>;
  /**
   * B2e-e — changes THE working pending order's PRICE, atomically.
   *
   * The caller supplies only the two things a user actually expressed: WHICH
   * order they grabbed, and WHAT normalized price they dropped it at. The
   * session, the semantic edit cursor E, the revision, the replacement order's
   * uuid, forward certification, durable reclassification and every retry are
   * the controller's, so no surface can mint an identity, rebase a cursor,
   * re-type or re-size an order, or substitute a different target.
   *
   * `intendedOrderId` is a PROOF OBLIGATION, not a lookup key: the command runs
   * only while that id is still the durable working order, and it is never
   * quietly redirected onto whatever is working instead.
   */
  replacePendingOrderPrice(intendedOrderId: string, candidatePrice: number): Promise<void>;
  recover(): Promise<void>;
}

/**
 * Every code any Replay command can surface. The place and cancel surfaces are
 * declared apart from the fill surface in the repository, so the union is
 * restated here rather than inherited from one of them.
 */
type ReplayFailureCode =
  | BacktestPendingFillFailureCode | BacktestProtectiveTriggerFailureCode | 'behind_frontier' | 'frontier_unresolved'
  | 'protective_certification_required' | 'protection_working' | 'position_open';

const resultMessage = (code: ReplayFailureCode) => (({
  stale_revision: 'This session changed in another tab. Reload the session before continuing.',
  outcome_unknown: 'The save outcome is unknown. Reload the session to resolve it safely.',
  id_collision: 'A saved action identity conflicts with this command. The session is safety-blocked.',
  corrupt: 'Stored Replay-session data is corrupt and was preserved unchanged.',
  unsupported_schema: 'Stored Replay-session data uses an unsupported schema.',
  owner_mismatch: 'Stored Replay-session ownership does not match the signed-in user.',
  lock_unavailable: 'Safe cross-tab storage locking is unavailable.',
  quota_exceeded: 'Local storage is full; the session was not confirmed saved.',
  read_failed: 'Replay sessions could not be read.',
  write_failed: 'Replay sessions could not be written.',
  verification_failed: 'The Replay-session save could not be verified.',
  not_found: 'The Replay session no longer exists.',
  already_exists: 'That Replay session already exists.',
  invalid_session: 'The Replay session is not valid for this command.',
  invalid_action: 'The simulated action is invalid.',
  invalid_order: 'The pending order is not valid for this command.',
  pending_trigger_mismatch: 'The pending order no longer resolves against the scanned bar.',
  behind_frontier: 'The Replay cursor is behind resolved pending-order history.',
  frontier_unresolved: 'Pending history is not resolved through that instant yet.',
  invalid_protection: 'Protective order terms are no longer valid.',
} as Partial<Record<ReplayFailureCode, string>>)[code] ?? code);

export const REPLAY_CHECKPOINT_INTERVAL_MS = 1000;

const FORWARD_PROCEED: ForwardResolution = { kind: 'proceed' };
const FORWARD_ABORT: ForwardResolution = { kind: 'abort' };

export function captureReplayProgress(snapshot: ReplaySnapshot): SessionProgress {
  return { cursorUtcMs: snapshot.nowUtcMs, displayTimeframe: snapshot.timeframe, speed: snapshot.speed };
}

export function coalesceReplayCheckpoint(_previous: SessionProgress | null, newest: SessionProgress): SessionProgress {
  return newest;
}

export function shouldPersistReplayCheckpoint(
  session: BacktestSession | null,
  snapshot: ReplaySnapshot,
  safetyBlocked: boolean,
): boolean {
  return !safetyBlocked && session !== null && session.status === 'active'
    && snapshot.canonicalBarrier === null && sameSessionSeries(session.series, snapshot.series)
    && (snapshot.nowUtcMs !== session.cursorUtcMs || snapshot.timeframe !== session.displayTimeframe || snapshot.speed !== session.speed);
}

export function resolvePendingActionRecovery(fresh: BacktestSession, pendingAction: BacktestAction): 'committed' | 'absent' | 'collision' {
  const found = fresh.actions.find((action) => action.actionId === pendingAction.actionId);
  if (found === undefined) return 'absent';
  return canonicalActionEqual(found, pendingAction) ? 'committed' : 'collision';
}

/**
 * The EARLIEST durable pending-fill decision instant inside `(previous, target]`,
 * or null.
 *
 * The canonical FILLED event carries only the linkage; the Entry action it
 * points at owns the fill truth, so the instant is read from that action. No
 * validation is repeated here — a validated stored session is already proven to
 * hold both halves of every pair, and a session that somehow does not simply
 * contributes nothing rather than being repaired.
 *
 * This is what makes a fill another tab already committed settle THIS tab's
 * movement. Concluding `proceed` merely because no order is still working would
 * publish a cursor past an execution the shared session already contains.
 */
export function earliestPendingFillDecisionUtcMs(
  session: BacktestSession,
  previousCursorUtcMs: number,
  targetCursorUtcMs: number,
): number | null {
  let earliest: number | null = null;
  for (const event of session.orderEvents) {
    if (event.kind !== 'filled') continue;
    const entry = session.actions.find((action) => action.actionId === event.actionId);
    if (entry === undefined) continue;
    const decisionUtcMs = entry.fill.decisionUtcMs;
    if (!(decisionUtcMs > previousCursorUtcMs && decisionUtcMs <= targetCursorUtcMs)) continue;
    if (earliest === null || decisionUtcMs < earliest) earliest = decisionUtcMs;
  }
  return earliest;
}

/** Earliest already-durable automatic protective execution in `(previous, target]`. */
export function earliestProtectiveTriggerDecisionUtcMs(
  session: BacktestSession,
  previousCursorUtcMs: number,
  targetCursorUtcMs: number,
): number | null {
  let earliest: number | null = null;
  for (const action of session.actions) {
    if (action.kind !== 'exit' || action.fill.basis !== 'protective_order_trigger') continue;
    const decisionUtcMs = action.fill.decisionUtcMs;
    if (!(decisionUtcMs > previousCursorUtcMs && decisionUtcMs <= targetCursorUtcMs)) continue;
    if (earliest === null || decisionUtcMs < earliest) earliest = decisionUtcMs;
  }
  return earliest;
}

/**
 * Per-session, per-order in-memory scan watermarks.
 *
 * Scoped by BOTH ids because an `orderId` is unique only WITHIN one session:
 * `appendPendingOrderCreated` rejects a duplicate against that session's own
 * events alone, `placePendingOrder` probes only the session it was handed, and
 * envelope decoding validates each stored session independently. Nothing
 * anywhere makes an orderId unique across sessions, so a map keyed by orderId
 * alone would let one session's watermark become another session's scan floor
 * and silently skip that order's unscanned lifetime. The nesting makes the
 * scope structural rather than a property of how ids happen to be minted.
 */
type ScannedThrough = Map<string, Map<string, number>>;

function recordScannedThrough(scanned: ScannedThrough, sessionId: string, orderId: string, cursorUtcMs: number): void {
  const perSession = scanned.get(sessionId) ?? new Map<string, number>();
  perSession.set(orderId, cursorUtcMs);
  scanned.set(sessionId, perSession);
}

function forgetScannedThrough(scanned: ScannedThrough, sessionId: string, orderId: string): void {
  const perSession = scanned.get(sessionId);
  if (perSession === undefined) return;
  perSession.delete(orderId);
  if (perSession.size === 0) scanned.delete(sessionId);
}

/**
 * Drop watermarks for orders no longer working in THIS session.
 *
 * Only this session's own entries are ever inspected or removed, so another
 * session's authority cannot be discarded merely because the same orderId is
 * terminal or absent here.
 */
function pruneScannedThrough(
  scanned: ScannedThrough, sessionId: string, working: readonly { orderId: string }[],
): void {
  const perSession = scanned.get(sessionId);
  if (perSession === undefined) return;
  for (const orderId of [...perSession.keys()]) {
    if (!working.some((order) => order.orderId === orderId)) perSession.delete(orderId);
  }
  if (perSession.size === 0) scanned.delete(sessionId);
}

/**
 * Whether both sessions carry the SAME CREATED terms for `orderId`.
 *
 * A stored CREATED event is append-only and its orderId is unique per session,
 * so through every released command this is invariably true for a surviving
 * order. It is proven rather than assumed because it is the precondition a
 * pending-fill retry rests on: the candidate bar was chosen against these exact
 * terms, and replaying it against different ones could commit a later fill than
 * the canonical earliest trigger. A missing event on either side is a
 * divergence like any other, and is reported as one.
 */
export function samePendingOrderTerms(
  left: BacktestSession, right: BacktestSession, orderId: string,
): boolean {
  const before = left.orderEvents.find((event) => event.kind === 'created' && event.orderId === orderId);
  const after = right.orderEvents.find((event) => event.kind === 'created' && event.orderId === orderId);
  if (before === undefined || after === undefined || before.kind !== 'created' || after.kind !== 'created') return false;
  return before.type === after.type && before.price === after.price
    && before.quantity === after.quantity && before.eventUtcMs === after.eventUtcMs;
}

/** A fully resolved canonical intent. Every quantity here is already explicit. */
export type ReplayActionIntent =
  | { kind: 'entry'; side: 'long' | 'short'; quantity: number; initialStopPrice: number | null }
  | { kind: 'exit'; quantity: number };

export function buildCanonicalReplayAction(
  latest: BacktestSession,
  fill: ExecutionFill,
  identity: { actionId: string; tradeId: string; clientCreatedAt: string },
  intent: ReplayActionIntent,
): BacktestAction {
  const base = {
    actionVersion: 1 as const, ...identity, sessionId: latest.sessionId,
    sequence: latest.actions.length + 1,
    quantity: intent.quantity,
    fill,
  };
  return intent.kind === 'entry'
    ? { ...base, kind: 'entry', side: intent.side, initialStopPrice: intent.initialStopPrice }
    : { ...base, kind: 'exit' };
}

export interface ReplaySessionsDependencies {
  /**
   * The pending-order commands are declared apart from the released port, so
   * the intersection is named explicitly. Only `appendPendingFill` is consumed:
   * B2e-c3 exposes no place or cancel command.
   */
  repository?: BacktestSessionRepository & BacktestPendingOrderCommands & BacktestProtectiveOrderCommands
    & BacktestCertifiedManualExitCommands & BacktestProtectedEntryCommands;
  /** The composition's memoized canonical reader. Absent means no scan is possible. */
  openReader?: () => Promise<HistoricalBarReader>;
}

export function useReplaySessions(
  runtime: ReplayRuntime,
  snapshot: ReplaySnapshot,
  dependencies: ReplaySessionsDependencies = {},
): ReplaySessionsState {
  const { scope } = useUserStorage();
  const repository = useMemo(() => dependencies.repository ?? createBacktestSessionRepository(scope), [dependencies.repository, scope]);
  const ownerGeneration = useRef(0);
  const selectionAuthority = useRef(0);
  const [sessions, setSessions] = useState<BacktestSession[]>([]);
  const sessionsRef = useRef<BacktestSession[]>([]);
  const [activeSession, setActiveSession] = useState<BacktestSession | null>(null);
  const activeRef = useRef<BacktestSession | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [pending, setPending] = useState(false);
  const [safetyBlocked, setSafetyBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recovery = useRef<PendingRecovery | null>(null);
  const mutationTail = useRef<Promise<boolean>>(Promise.resolve(true));
  const checkpointTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCheckpoint = useRef<SessionProgress | null>(null);
  const pendingFillRecovery = useRef<PendingFillRecovery | null>(null);
  /**
   * Per-order, IN-MEMORY only: the canonical cursor through which THIS
   * controller has successfully scanned that working order.
   *
   * It is not repository freshness, not a persisted `resolvedThrough`, and not
   * any kind of cross-tab ordering guarantee — it is solely a record of this
   * controller's own completed scans, so a long-lived order is not rescanned
   * from creation on every interval. Losing it (a refresh) is safe: the floor
   * falls back to the order's CREATED instant and the whole lifetime is scanned
   * again, which is exactly what a fresh page already has to do.
   */
  const scannedThrough = useRef<ScannedThrough>(new Map());
  /**
   * Mutable authority the ONE stable forward resolver reads through. c2 treats
   * every `setForwardResolver` call — including one handed the same function —
   * as a cancellation, so the resolver may never be rebuilt per render, and may
   * therefore never close over a render-scoped value.
   */
  const runtimeRef = useRef(runtime);
  const repositoryRef = useRef(repository);
  const openReaderRef = useRef<(() => Promise<HistoricalBarReader>) | null>(dependencies.openReader ?? null);
  useEffect(() => { runtimeRef.current = runtime; }, [runtime]);
  useEffect(() => { repositoryRef.current = repository; }, [repository]);
  useEffect(() => { openReaderRef.current = dependencies.openReader ?? null; }, [dependencies.openReader]);

  const mergeCanonicalSession = useCallback((session: BacktestSession) => {
    const next = [session, ...sessionsRef.current.filter((item) => item.sessionId !== session.sessionId)]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    sessionsRef.current = next;
    setSessions(next);
  }, []);

  const adopt = useCallback((session: BacktestSession) => {
    mergeCanonicalSession(session);
    activeRef.current = session;
    setActiveSession(session);
  }, [mergeCanonicalSession]);

  // Reads the runtime through its ref so this stays identity-stable for the
  // hook's whole life; the forward resolver depends on it.
  const hardFail = useCallback((code: ReplayFailureCode, pendingRecovery: PendingRecovery | null = null) => {
    runtimeRef.current.pause();
    runtimeRef.current.setSessionSafetyBlock(true);
    setSafetyBlocked(true);
    setError(resultMessage(code));
    recovery.current = pendingRecovery;
  }, []);

  const hydrate = useCallback(async () => {
    const generation = ownerGeneration.current;
    const result = await repository.listSessions();
    if (generation !== ownerGeneration.current) return;
    if (!result.ok) { hardFail(result.code); setHydrated(true); return; }
    sessionsRef.current = result.value; setSessions(result.value);
    setHydrated(true);
  }, [repository, hardFail]);

  useEffect(() => {
    ownerGeneration.current += 1;
    selectionAuthority.current += 1;
    activeRef.current = null;
    sessionsRef.current = []; setActiveSession(null); setSessions([]); setHydrated(false); setPending(false); setSafetyBlocked(false); setError(null);
    runtime.releaseCanonicalCommand(); runtime.setSessionSafetyBlock(false); runtime.setSessionMutationBlocked(false); runtime.setSessionSeriesLock(null);
    recovery.current = null; mutationTail.current = Promise.resolve(true);
    pendingFillRecovery.current = null; scannedThrough.current = new Map();
    void hydrate();
    return () => { ownerGeneration.current += 1; if (checkpointTimer.current !== null) clearTimeout(checkpointTimer.current); };
  }, [scope, hydrate, runtime]);

  const projection = activeSession === null ? null : projectBacktestSession(activeSession, snapshot.nowUtcMs);
  useEffect(() => { runtime.setSessionMutationBlocked(projection?.rewound ?? false); }, [runtime, projection?.rewound]);

  const runCheckpoint = useCallback((captured: SessionProgress): Promise<boolean> => {
    const generation = ownerGeneration.current;
    const operation = mutationTail.current.then(async (priorOk) => {
      if (!priorOk) return false;
      const current = activeRef.current;
      if (current === null || current.status === 'completed' || runtime.getSnapshot().canonicalBarrier !== null) return true;
      const mutationSessionId = current.sessionId;
      const result = await repository.saveProgress(current.sessionId, current.revision, captured, new Date().toISOString());
      if (generation !== ownerGeneration.current) return false;
      if (!result.ok) { hardFail(result.code); return false; }
      mergeCanonicalSession(result.value);
      if (activeRef.current?.sessionId === mutationSessionId) {
        activeRef.current = result.value;
        setActiveSession(result.value);
      }
      return true;
    });
    mutationTail.current = operation;
    return operation;
  }, [hardFail, mergeCanonicalSession, repository, runtime]);

  useEffect(() => {
    if (!hydrated || !shouldPersistReplayCheckpoint(activeSession, snapshot, safetyBlocked)) return;
    pendingCheckpoint.current = coalesceReplayCheckpoint(pendingCheckpoint.current, captureReplayProgress(snapshot));
    if (checkpointTimer.current !== null) return;
    checkpointTimer.current = setTimeout(() => {
      checkpointTimer.current = null;
      const captured = pendingCheckpoint.current;
      pendingCheckpoint.current = null;
      if (captured !== null) void runCheckpoint(captured);
    }, REPLAY_CHECKPOINT_INTERVAL_MS);
  }, [activeSession, hydrated, runCheckpoint, safetyBlocked, snapshot]);

  const cancelPendingCheckpoint = () => {
    pendingCheckpoint.current = null;
    if (checkpointTimer.current !== null) { clearTimeout(checkpointTimer.current); checkpointTimer.current = null; }
  };

  /**
   * Commit ONE pending fill through the existing atomic repository command.
   *
   * `actionId`, `tradeId` and `clientCreatedAt` are minted ONCE here and
   * replayed verbatim, which is the whole reason an interrupted fill is
   * recoverable: `appendPendingFill` decides exact-pair recovery BEFORE both the
   * terminal-order classification and the revision check, so re-issuing the
   * identical command either recognizes the write that landed or performs the
   * one that did not. At most one retry is authorized, and a new identity is
   * never minted for the same candidate.
   *
   * No fill price, side, quantity or cursor is supplied — the command derives
   * all of them from the one canonical bar, under its own lock.
   */
  const commitPendingFill = useCallback(async (
    base: BacktestSession,
    orderId: string,
    bar: HistoricalBar,
    view: { displayTimeframe: ReplayTimeframe; speed: ReplaySpeed },
    isCurrent: () => boolean,
  ): Promise<PendingFillCommit> => {
    const repositoryNow = repositoryRef.current;
    const actionId = crypto.randomUUID();
    const tradeId = crypto.randomUUID();
    const clientCreatedAt = new Date().toISOString();
    const command: PendingOrderFill = {
      orderId, bar, actionId, tradeId, clientCreatedAt,
      displayTimeframe: view.displayTimeframe, speed: view.speed,
    };
    pendingFillRecovery.current = { sessionId: base.sessionId, orderId, bar, actionId, tradeId, clientCreatedAt };
    let expectedRevision = base.revision;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const operation = repositoryNow.appendPendingFill(base.sessionId, expectedRevision, command, new Date().toISOString());
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) return { kind: 'abandoned' };
      if (result.ok) {
        pendingFillRecovery.current = null;
        const entry = result.value.actions.find((action) => action.actionId === actionId);
        if (entry === undefined) { hardFail('corrupt'); return { kind: 'abandoned' }; }
        return { kind: 'committed', session: result.value, decisionUtcMs: entry.fill.decisionUtcMs };
      }
      const retryable = attempt === 0 && (result.code === 'stale_revision' || result.code === 'outcome_unknown');
      // Everything else is a truthful hard failure, reported under its own code.
      if (!retryable && result.code !== 'invalid_order') { hardFail(result.code); return { kind: 'abandoned' }; }
      const listed = await repositoryNow.listSessions();
      if (!isCurrent()) return { kind: 'abandoned' };
      if (!listed.ok) { hardFail(listed.code); return { kind: 'abandoned' }; }
      const refreshed = listed.value.find((item) => item.sessionId === base.sessionId);
      if (refreshed === undefined) { hardFail('not_found'); return { kind: 'abandoned' }; }
      // Another writer made the order terminal. There is nothing to retry; the
      // caller re-reasons from the durable state that won.
      if (result.code === 'invalid_order') return { kind: 'reclassify', session: refreshed };
      const stillWorking = workingPendingOrders(refreshed).some((order) => order.orderId === orderId);
      const ourPairLanded = refreshed.orderEvents.some(
        (event) => event.kind === 'filled' && event.orderId === orderId && event.actionId === actionId,
      );
      if (!sameSessionSeries(refreshed.series, base.series)) { hardFail('invalid_session'); return { kind: 'abandoned' }; }
      if (refreshed.status !== 'active' && !ourPairLanded) { hardFail('invalid_session'); return { kind: 'abandoned' }; }
      // The candidate bar was selected against the terms this attempt started
      // from, so it may only be replayed against those same terms. Recovering
      // our OWN landed pair needs no such proof: the durable pair already IS
      // the answer, whatever the order looks like now.
      if (!ourPairLanded && !(stillWorking && samePendingOrderTerms(base, refreshed, orderId))) {
        return { kind: 'reclassify', session: refreshed };
      }
      // Retry the IDENTICAL command against the revision now stored.
      expectedRevision = refreshed.revision;
    }
    // Unreachable: the second attempt always returns from inside the loop.
    return { kind: 'abandoned' };
  }, [hardFail]);

  /**
   * Commit ONE canonical protective trigger without ever rebuilding its scan
   * evidence or retargeting its identity. An ambiguous first result is retried
   * as the byte-for-byte same semantic command; any durable semantic change is
   * returned to the shared classifier instead of revision-rebasing the stale
   * candidate.
   */
  const commitProtectiveTrigger = useCallback(async (
    base: BacktestSession,
    commandEvidence: Pick<ProtectiveTrigger, 'decision' | 'bar'>,
    open: NonNullable<ReturnType<typeof projectBacktestSession>['openAggregate']>,
    protectiveOrderIds: readonly string[],
    view: { displayTimeframe: ReplayTimeframe; speed: ReplaySpeed },
    isCurrent: () => boolean,
  ): Promise<ProtectiveTriggerCommit> => {
    const repositoryNow = repositoryRef.current;
    const triggerId = commandEvidence.decision.protectiveOrderId;
    const siblings = protectiveOrderIds.filter((id) => id !== triggerId);
    if (siblings.length > 1) { hardFail('corrupt'); return { kind: 'abandoned' }; }
    const command: ProtectiveTrigger = {
      protectiveOrderId: triggerId,
      expectedTradeId: open.tradeId,
      expectedSide: open.side,
      expectedRemainingQuantity: open.remainingQuantity,
      expectedSiblingProtectiveOrderId: siblings[0] ?? null,
      decision: commandEvidence.decision,
      bar: commandEvidence.bar,
      actionId: crypto.randomUUID(),
      clientCreatedAt: new Date().toISOString(),
      displayTimeframe: view.displayTimeframe,
      speed: view.speed,
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const operation = repositoryNow.resolveProtectiveTrigger(
        base.sessionId, base.revision, command, new Date().toISOString(),
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) return { kind: 'abandoned' };
      if (result.ok) {
        const exit = result.value.actions.find((action) => action.actionId === command.actionId);
        if (exit?.kind !== 'exit' || exit.fill.decisionUtcMs !== command.decision.decisionUtcMs) {
          hardFail('corrupt'); return { kind: 'abandoned' };
        }
        return { kind: 'committed', session: result.value, decisionUtcMs: exit.fill.decisionUtcMs };
      }
      if (result.code === 'outcome_unknown' && attempt === 0) continue;

      const reclassifiable = result.code === 'stale_revision'
        || result.code === 'invalid_protection' || result.code === 'protective_trigger_mismatch';
      if (!reclassifiable) { hardFail(result.code); return { kind: 'abandoned' }; }
      const listed = await repositoryNow.listSessions();
      if (!isCurrent()) return { kind: 'abandoned' };
      if (!listed.ok) { hardFail(listed.code); return { kind: 'abandoned' }; }
      const refreshed = listed.value.find((item) => item.sessionId === base.sessionId);
      if (refreshed === undefined) { hardFail('not_found'); return { kind: 'abandoned' }; }
      // A fresh durable read converted the failed candidate into an ordinary
      // semantic race. It must not poison the local mutation queue as though a
      // write had failed; the shared classifier now owns the refreshed truth.
      mutationTail.current = Promise.resolve(true);
      return { kind: 'reclassify', session: refreshed };
    }
    return { kind: 'abandoned' };
  }, [hardFail]);

  /** Commit one already-classified protected manual Exit without rebasing it. */
  const commitCertifiedManualExit = useCallback(async (
    base: BacktestSession,
    command: CertifiedManualExitRequest,
    isCurrent: () => boolean,
  ): Promise<CertifiedManualExitCommit> => {
    const repositoryNow = repositoryRef.current;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const operation = repositoryNow.certifiedManualExit(
        base.sessionId, base.revision, command, new Date().toISOString(),
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) return { kind: 'abandoned' };
      if (result.ok) {
        const exit = result.value.actions.find((action) => action.actionId === command.actionId);
        if (exit?.kind !== 'exit' || exit.fill.decisionUtcMs !== command.decisionUtcMs) {
          hardFail('corrupt'); return { kind: 'abandoned' };
        }
        return { kind: 'committed', session: result.value };
      }
      if (result.code === 'outcome_unknown' && attempt === 0) continue;
      const reclassifiable = result.code === 'stale_revision'
        || result.code === 'invalid_protection' || result.code === 'invalid_action';
      if (!reclassifiable) { hardFail(result.code); return { kind: 'abandoned' }; }
      const listed = await repositoryNow.listSessions();
      if (!isCurrent()) return { kind: 'abandoned' };
      if (!listed.ok) { hardFail(listed.code); return { kind: 'abandoned' }; }
      const refreshed = listed.value.find((item) => item.sessionId === base.sessionId);
      if (refreshed === undefined) { hardFail('not_found'); return { kind: 'abandoned' }; }
      mutationTail.current = Promise.resolve(true);
      return { kind: 'reclassify', session: refreshed };
    }
    return { kind: 'abandoned' };
  }, [hardFail]);

  /**
   * B2e-c3 — the ONE stable forward-resolution port.
   *
   * ── WHY IT IS INSTALLED FOR EVERY ACTIVE SESSION ───────────────
   * Installing it only while the LOCAL snapshot shows a working order would
   * leave `resolver === null` whenever another tab created an order this tab
   * has not observed yet, and c2 would then take its released fast path and
   * publish straight past it. Local session state is never the authority for
   * whether an order exists; the repository is, and it is read HERE.
   *
   * ── WHAT B2e-c4 ESTABLISHES ────────────────────────────────────
   * The target is never published until every canonical trigger OPPORTUNITY the
   * movement crosses has been durably certified. An interval containing no
   * canonical bar close crosses no opportunity, so it publishes with no write at
   * all; an interval containing one or more closes must resolve them and raise
   * the durable frontier first. A CREATE therefore cannot be admitted behind
   * history that was certified without it, and a CANCEL cannot terminalize a
   * lifetime whose opportunities were never resolved.
   *
   * This is NOT a claim that every raw sub-bar cursor movement is serialized
   * against every CREATE. When no canonical close exists in the crossed
   * interval, a concurrent CREATE inside it COMMUTES with the movement for
   * execution semantics — there was no trigger opportunity to miss — and no
   * repository ordering is imposed for it.
   *
   * ── WHY EVERY OUTCOME IS RE-CLASSIFIED ─────────────────────────
   * A satisfied frontier postcondition proves the FRONTIER and nothing else. It
   * is never evidence that the session still carries the semantics classified
   * before the command ran, so `classifyForward` is re-entered after every
   * frontier result and every recovery read — including when the revision did
   * not change, because owner and selection authority can invalidate this
   * operation without touching the session at all.
   */
  const resolveForwardMovement = useCallback(async (
    previousCursorUtcMs: number,
    targetCursorUtcMs: number,
  ): Promise<ForwardResolution> => {
    const runtimeNow = runtimeRef.current;
    const captured = activeRef.current;
    if (captured === null) return FORWARD_ABORT;
    const sessionId = captured.sessionId;
    // Read out here rather than through `captured` inside the pipeline below:
    // `classifyForward` is a hoisted declaration, so the null-narrowing above
    // does not reach it.
    const capturedSeries = captured.series;
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    // An ambiguous fill owns this session until `recover` resolves it; no second
    // candidate is ever started underneath it.
    if (pendingFillRecovery.current !== null) return FORWARD_ABORT;

    // c2 holds the non-advancing barrier at A for the whole callback, so no
    // checkpoint can capture a half-applied movement. The queued one is dropped
    // and any already-running mutation is awaited, so the read below reflects
    // every earlier local mutation.
    cancelPendingCheckpoint();
    const priorOk = await mutationTail.current;
    if (!isCurrent()) return FORWARD_ABORT;
    if (!priorOk) { hardFail('write_failed'); return FORWARD_ABORT; }

    const listed = await repositoryRef.current.listSessions();
    if (!isCurrent()) return FORWARD_ABORT;
    if (!listed.ok) { hardFail(listed.code); return FORWARD_ABORT; }
    const fresh = listed.value.find((item) => item.sessionId === sessionId);
    if (fresh === undefined) { hardFail('not_found'); return FORWARD_ABORT; }
    // Adopting only on a revision change keeps the steady playback cadence from
    // publishing a new session object ten times a second for no change at all.
    const publishFresh = (session: BacktestSession) => {
      if (!isCurrent() || activeRef.current?.revision === session.revision) return;
      adopt(session);
    };

    const snapshotNow = runtimeNow.getSnapshot();

    /**
     * Advance the durable frontier to `target`, then RE-CLASSIFY whatever came
     * back. The recursion is bounded by `attempt`: at most one reclassification
     * round follows a contended or ambiguous outcome, so a contended session
     * cannot spin at the playback cadence.
     */
    const certifyThrough = async (
      session: BacktestSession, target: number, attempt: number,
    ): Promise<ForwardResolution> => {
      const result = await repositoryRef.current.advanceConditionalOrderFrontier(
        session.sessionId, session.revision, target,
      );
      if (!isCurrent()) return FORWARD_ABORT;
      if (!result.ok) {
        // Contended, ambiguous, or overtaken by a terminal transition. All three
        // are RECLASSIFIABLE: one fresh read, then the SAME full classification —
        // never a blind retry against a stale proof.
        //
        // 'invalid_session' is here because the command refuses to certify a
        // COMPLETED session, and another writer may legitimately have completed
        // this one between the classification above and this write. That is a
        // race, not damage: the fresh session decides whether this movement
        // settles on a durable fill, proceeds through inert history, or aborts.
        // Narrowed to THIS command deliberately — every other command keeps
        // treating 'invalid_session' as the hard failure it is there.
        const reclassifiable = result.code === 'stale_revision'
          || result.code === 'outcome_unknown' || result.code === 'invalid_session';
        if (attempt >= 1 || !reclassifiable) {
          // A reclassifiable code is contention, not damage, so exhausting the
          // one permitted round simply abandons this interval; the next one
          // starts from a fresh read. Only a genuinely unrecoverable code —
          // corrupt bytes, an unsupported schema, a failed write — blocks.
          if (!reclassifiable) hardFail(result.code);
          return FORWARD_ABORT;
        }
        const relisted = await repositoryRef.current.listSessions();
        if (!isCurrent()) return FORWARD_ABORT;
        if (!relisted.ok) { hardFail(relisted.code); return FORWARD_ABORT; }
        const refreshed = relisted.value.find((item) => item.sessionId === sessionId);
        if (refreshed === undefined) { hardFail('not_found'); return FORWARD_ABORT; }
        return classifyForward(refreshed, attempt + 1);
      }
      // Success — including the idempotent `F >= target` path, which proves the
      // frontier and NOTHING about the rest of the session.
      return classifyForward(result.value, attempt + 1);
    };

    /**
     * Certify an interval that no order is working across: PROCEED untouched
     * when it holds no canonical close, otherwise raise the frontier first.
     */
    const certifyOrderFree = async (
      session: BacktestSession, reader: HistoricalBarReader, attempt: number,
    ): Promise<ForwardResolution> => {
      const evidence = await findLatestCanonicalClose(reader, {
        series: session.series,
        fromCursorUtcMs: session.conditionalOrderFrontierUtcMs,
        toCursorUtcMs: targetCursorUtcMs,
      });
      if (!isCurrent()) return FORWARD_ABORT;
      if (evidence.kind === 'failed') return FORWARD_ABORT;
      if (evidence.kind === 'no_close') return FORWARD_PROCEED;
      return certifyThrough(session, targetCursorUtcMs, attempt);
    };

    /**
     * The ONE semantic classification pipeline. Every path into a forward
     * decision runs through it, so no outcome can be reached on the strength of
     * a frontier postcondition alone.
     */
    async function classifyForward(session: BacktestSession, attempt: number): Promise<ForwardResolution> {
      // Authority first: owner, selection and active-session identity can all
      // invalidate this operation WITHOUT the session revision moving.
      if (!isCurrent()) return FORWARD_ABORT;
      if (!validateBacktestSession(session)) { hardFail('corrupt'); return FORWARD_ABORT; }
      if (!sameSessionSeries(session.series, capturedSeries)
        || !sameSessionSeries(session.series, snapshotNow.series)) {
        publishFresh(session);
        return FORWARD_ABORT;
      }
      publishFresh(session);

      const working = workingPendingOrders(session);
      const protection = workingProtectiveOrders(session.protectionEvents);
      const open = projectBacktestSession(session, Number.MAX_SAFE_INTEGER).openAggregate;
      // Within THIS session an order that is no longer working cannot be
      // re-created under the same id, so its watermark can only accumulate.
      // Dropped here rather than on each terminal path, so a terminal state
      // reached by ANOTHER writer prunes it too. Only this session's entries are
      // inspected — the same orderId in a different session is untouched.
      pruneScannedThrough(scannedThrough.current, sessionId, working);
      // Conditional families are mutually exclusive by canonical position
      // state. Never reinterpret an impossible combination as order-free.
      const invalidConditionalState = working.length > 1 || protection.length > 2
        || (working.length > 0 && (open !== null || protection.length > 0))
        || (protection.length > 0 && (open === null
          || protection.some((order) => order.tradeId !== open.tradeId)));
      if (invalidConditionalState) { hardFail('corrupt'); return FORWARD_ABORT; }

      // A fill another writer already made durable settles this interval
      // outright. Checked after fail-closed conditional classification, but
      // before the frontier fast path: "no order is working" is not the same
      // claim as "nothing executed".
      const remote = earliestPendingFillDecisionUtcMs(session, previousCursorUtcMs, targetCursorUtcMs);
      const remoteProtection = earliestProtectiveTriggerDecisionUtcMs(
        session, previousCursorUtcMs, targetCursorUtcMs,
      );
      const earliestRemote = remote === null ? remoteProtection
        : remoteProtection === null ? remote : Math.min(remote, remoteProtection);
      if (earliestRemote !== null) return { kind: 'settled', cursorUtcMs: earliestRemote };

      // A COMPLETED session is navigable but permanently inert: completion
      // requires no working conditional order. After honoring an execution
      // already durable in this interval, it can proceed without scanning or
      // writing any frontier state.
      if (session.status !== 'active') return FORWARD_PROCEED;

      const frontier = session.conditionalOrderFrontierUtcMs;
      // Already certified through the target: nothing crossed here is unresolved,
      // whether or not an order is working. No scan and no write.
      if (targetCursorUtcMs <= frontier) return FORWARD_PROCEED;

      const openReader = openReaderRef.current;
      if (openReader === null) return FORWARD_ABORT;
      let reader: HistoricalBarReader;
      try { reader = await openReader(); } catch { return FORWARD_ABORT; }
      if (!isCurrent()) return FORWARD_ABORT;

      // No conditional order exists, so the only question is whether this movement crosses a
      // trigger opportunity at all. If it does not, it commutes with any
      // concurrent CREATE and needs no durable ordering.
      if (working.length === 0 && protection.length === 0) return certifyOrderFree(session, reader, attempt);

      if (protection.length > 0 && open !== null) {
        const scan = await scanProtectiveOrdersForward(reader, {
          session,
          previousCursorUtcMs: frontier,
          targetCursorUtcMs,
        });
        if (!isCurrent()) return FORWARD_ABORT;
        if (scan.kind === 'failed') return FORWARD_ABORT;
        if (scan.kind === 'no_trigger') {
          // The manual-Exit certification capability is intentionally ignored:
          // this checkpoint activates automatic forward execution only.
          const evidence = await findLatestCanonicalClose(reader, {
            series: session.series, fromCursorUtcMs: frontier, toCursorUtcMs: targetCursorUtcMs,
          });
          if (!isCurrent()) return FORWARD_ABORT;
          if (evidence.kind === 'failed') return FORWARD_ABORT;
          if (evidence.kind === 'no_close') return FORWARD_PROCEED;
          return certifyThrough(session, targetCursorUtcMs, attempt);
        }

        const commit = await commitProtectiveTrigger(
          session, { decision: scan.decision, bar: scan.bar }, open,
          protection.map((order) => order.protectiveOrderId),
          { displayTimeframe: snapshotNow.timeframe, speed: snapshotNow.speed }, isCurrent,
        );
        if (commit.kind === 'abandoned') return FORWARD_ABORT;
        if (commit.kind === 'reclassify') {
          publishFresh(commit.session);
          if (attempt >= 1) return FORWARD_ABORT;
          return classifyForward(commit.session, attempt + 1);
        }
        publishFresh(commit.session);
        return commit.decisionUtcMs > previousCursorUtcMs && commit.decisionUtcMs <= targetCursorUtcMs
          ? { kind: 'settled', cursorUtcMs: commit.decisionUtcMs }
          : FORWARD_ABORT;
      }

      const order = working[0];
      // The certification floor is the DURABLE frontier, never the in-memory
      // watermark: that watermark records only this controller's own completed
      // scans and may sit ABOVE the frontier, which would silently skip
      // `(F, scannedThrough]` and lose a trigger nobody ever certified.
      const scan = await scanPendingOrderForward(reader, {
        series: session.series, order,
        previousCursorUtcMs: frontier,
        targetCursorUtcMs,
      });
      if (!isCurrent()) return FORWARD_ABORT;
      if (scan.kind === 'failed') return FORWARD_ABORT;
      if (scan.kind === 'no_trigger') {
        recordScannedThrough(scannedThrough.current, sessionId, order.orderId, targetCursorUtcMs);
        // Proven not to trigger — but the frontier may only advance over an
        // interval that actually contained an opportunity to resolve.
        const evidence = await findLatestCanonicalClose(reader, {
          series: session.series, fromCursorUtcMs: frontier, toCursorUtcMs: targetCursorUtcMs,
        });
        if (!isCurrent()) return FORWARD_ABORT;
        if (evidence.kind === 'failed') return FORWARD_ABORT;
        if (evidence.kind === 'no_close') return FORWARD_PROCEED;
        return certifyThrough(session, targetCursorUtcMs, attempt);
      }

      const commit = await commitPendingFill(
        session, order.orderId, scan.bar,
        { displayTimeframe: snapshotNow.timeframe, speed: snapshotNow.speed }, isCurrent,
      );
      if (commit.kind === 'abandoned') return FORWARD_ABORT;
      // The fill folded the frontier through its own decision instant inside the
      // same atomic write, so no separate certification is needed here.
      if (commit.kind === 'reclassify') {
        // Another writer terminalized the order, or its terms diverged. The
        // candidate bar was chosen against the terms this attempt started from,
        // so it is NEVER replayed against different ones and no second fill is
        // attempted — the caller simply re-reasons from the durable state that
        // won. Certification of an order-free remainder is still required.
        publishFresh(commit.session);
        const settled = earliestPendingFillDecisionUtcMs(commit.session, previousCursorUtcMs, targetCursorUtcMs);
        if (settled !== null) return { kind: 'settled', cursorUtcMs: settled };
        if (workingPendingOrders(commit.session).length > 0) return FORWARD_ABORT;
        if (commit.session.status !== 'active') return FORWARD_PROCEED;
        if (targetCursorUtcMs <= commit.session.conditionalOrderFrontierUtcMs) return FORWARD_PROCEED;
        return certifyOrderFree(commit.session, reader, attempt);
      }
      forgetScannedThrough(scannedThrough.current, sessionId, order.orderId);
      publishFresh(commit.session);
      // A trigger at or before the already-published cursor is the late-detection
      // path for a CREATE this controller could not have observed in time. The
      // execution is canonically true and is committed, but c2 correctly refuses a
      // settled cursor outside `(A,B]`, and rewinding the runtime to it would
      // invent a movement nobody requested — so the movement simply aborts and the
      // runtime stays where it already is.
      return commit.decisionUtcMs > previousCursorUtcMs && commit.decisionUtcMs <= targetCursorUtcMs
        ? { kind: 'settled', cursorUtcMs: commit.decisionUtcMs }
        : FORWARD_ABORT;
    }

    return classifyForward(fresh, 0);
  }, [adopt, commitPendingFill, commitProtectiveTrigger, hardFail]);

  /**
   * Installed on ACTIVE-SESSION PRESENCE alone.
   *
   * The dependency list is load-bearing. c2 cancels the in-flight resolution on
   * every `setForwardResolver` call, so a dependency that moved with the session
   * object, its revision, or its working-order set would let a locally committed
   * fill cancel the very reestablish that fill just settled.
   */
  const hasActiveSession = activeSession !== null;
  useEffect(() => {
    if (!hasActiveSession) return;
    runtime.setForwardResolver(resolveForwardMovement);
    return () => { runtime.setForwardResolver(null); };
  }, [hasActiveSession, resolveForwardMovement, runtime]);

  const createCurrentSession = useCallback(async () => {
    if (pending || safetyBlocked || runtime.getSnapshot().canonicalBarrier !== null) return;
    const now = new Date().toISOString();
    const session = createBacktestSession({
      sessionId: crypto.randomUUID(), series: { ...snapshot.series }, progress: captureReplayProgress(snapshot), createdAt: now,
    });
    const generation = ownerGeneration.current;
    setPending(true);
    const result = await repository.createSession(session);
    if (generation !== ownerGeneration.current) return;
    setPending(false);
    if (!result.ok) { hardFail(result.code); return; }
    adopt(result.value); runtime.setSessionSeriesLock(result.value.series); runtime.pause();
  }, [adopt, hardFail, pending, repository, runtime, safetyBlocked, snapshot]);

  /**
   * Resolve a stored session's pending history BEFORE its cursor is exposed.
   *
   * `resumeSession` is deliberately resolver-free, so a stored cursor B would
   * otherwise be published without ever asking whether the working order placed
   * at C triggered somewhere in `(C, B]`. Certification starts from the durable
   * pending-order frontier, with c1 applying the CREATED lower bound, so only
   * the order's UNCERTIFIED remainder is scanned.
   *
   * Returns the session to resume — whose own cursor IS the fill instant when
   * one was committed — or null, which means the caller must NOT resume at all.
   */
  const resolveStoredPendingHistory = useCallback(async (
    stored: BacktestSession, isCurrent: () => boolean,
  ): Promise<BacktestSession | null> => {
    const working = workingPendingOrders(stored);
    if (working.length > 1) { hardFail('corrupt'); return null; }
    // With nothing working, resuming needs no certification at all. Exposing the
    // stored cursor R publishes no NEW resolution, and a pending order created
    // there would carry `C = R`, which B2e-a's temporal guard already makes
    // ineligible for every close at or before it. The frontier may therefore sit
    // behind R — truthfully, since nothing certified that span — and the next
    // forward movement certifies `(F, B]` as usual.
    if (working.length === 0) return stored;
    const frontier = stored.conditionalOrderFrontierUtcMs;
    // The order's whole eligible lifetime is already certified; nothing in it
    // can be unresolved, so neither a scan nor a write is warranted.
    if (stored.cursorUtcMs <= frontier) return stored;

    const openReader = openReaderRef.current;
    if (openReader === null) return null;
    let reader: HistoricalBarReader;
    try { reader = await openReader(); } catch { return null; }
    if (!isCurrent()) return null;

    const certify = async (session: BacktestSession): Promise<BacktestSession | null> => {
      const advanced = await repositoryRef.current.advanceConditionalOrderFrontier(
        session.sessionId, session.revision, session.cursorUtcMs,
      );
      if (!isCurrent()) return null;
      if (!advanced.ok) { if (advanced.code !== 'stale_revision') hardFail(advanced.code); return null; }
      return advanced.value;
    };

    const order = working[0];
    const scan = await scanPendingOrderForward(reader, {
      series: stored.series,
      order,
      // The DURABLE frontier, so the effective window is exactly the uncertified
      // remainder of this order's eligible lifetime: c1 raises it to
      // `max(F, createdAt)` itself, which excludes the bar the order was created
      // inside and admits the bar STARTING at C.
      previousCursorUtcMs: frontier,
      targetCursorUtcMs: stored.cursorUtcMs,
    });
    if (!isCurrent()) return null;
    if (scan.kind === 'failed') return null;
    if (scan.kind === 'no_trigger') {
      recordScannedThrough(scannedThrough.current, stored.sessionId, order.orderId, stored.cursorUtcMs);
      const evidence = await findLatestCanonicalClose(reader, {
        series: stored.series, fromCursorUtcMs: frontier, toCursorUtcMs: stored.cursorUtcMs,
      });
      if (!isCurrent()) return null;
      if (evidence.kind === 'failed') return null;
      return evidence.kind === 'no_close' ? stored : certify(stored);
    }
    const commit = await commitPendingFill(
      stored, order.orderId, scan.bar,
      { displayTimeframe: stored.displayTimeframe, speed: stored.speed }, isCurrent,
    );
    if (commit.kind === 'abandoned') return null;
    if (commit.kind === 'reclassify') return commit.session;
    forgetScannedThrough(scannedThrough.current, stored.sessionId, order.orderId);
    return commit.session;
  }, [commitPendingFill, hardFail]);

  const selectSession = useCallback(async (sessionId: string) => {
    if (pending || safetyBlocked || snapshot.canonicalBarrier !== null) return;
    const session = sessionsRef.current.find((item) => item.sessionId === sessionId);
    if (!session) return;
    const generation = ownerGeneration.current;
    const selectionToken = ++selectionAuthority.current;
    const isCurrent = () => generation === ownerGeneration.current && selectionToken === selectionAuthority.current;
    cancelPendingCheckpoint();
    const priorOk = await mutationTail.current;
    if (!isCurrent()) return;
    if (!priorOk) { hardFail('write_failed'); return; }
    // The stored session is read afresh, never taken from the local list: a
    // session another tab has since advanced, filled or cancelled must be
    // resumed as it actually stands.
    const listed = await repository.listSessions();
    if (!isCurrent()) return;
    if (!listed.ok) { hardFail(listed.code); return; }
    sessionsRef.current = listed.value; setSessions(listed.value);
    const stored = listed.value.find((item) => item.sessionId === sessionId);
    if (stored === undefined) { hardFail('not_found'); return; }
    const latest = await resolveStoredPendingHistory(stored, isCurrent);
    if (latest === null || !isCurrent()) return;
    runtime.setSessionSeriesLock(latest.series);
    runtime.pause();
    const committed = await runtime.resumeSession(latest.series, latest.cursorUtcMs);
    if (!isCurrent()) return;
    if (!committed || !sameSessionSeries(runtime.getSnapshot().series, latest.series)) {
      runtime.setSessionSeriesLock(activeRef.current?.series ?? null);
      return;
    }
    runtime.setTimeframe(latest.displayTimeframe); runtime.setSpeed(latest.speed); runtime.pause();
    adopt(latest);
  }, [adopt, hardFail, pending, repository, resolveStoredPendingHistory, runtime, safetyBlocked, snapshot.canonicalBarrier]);

  const leaveSession = useCallback(async () => {
    if (pending || snapshot.canonicalBarrier !== null) return;
    const generation = ownerGeneration.current;
    const selectionToken = ++selectionAuthority.current;
    cancelPendingCheckpoint();
    const priorOk = await mutationTail.current;
    if (generation !== ownerGeneration.current || selectionToken !== selectionAuthority.current) return;
    if (!priorOk) { hardFail('write_failed'); return; }
    activeRef.current = null; setActiveSession(null);
    runtime.setSessionMutationBlocked(false); runtime.setSessionSafetyBlock(false); runtime.setSessionSeriesLock(null);
    setSafetyBlocked(false); setError(null); recovery.current = null;
  }, [hardFail, pending, runtime, snapshot.canonicalBarrier]);

  const execute = useCallback((request:
    | { kind: 'entry'; side: 'long' | 'short'; quantity: number; initialStopPrice: number | null }
    | { kind: 'exit'; quantity: number | undefined },
  ): Promise<void> => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null || sessionAtClick.status !== 'active' || pending || safetyBlocked) return Promise.resolve();
    const atClickProjection = projectBacktestSession(sessionAtClick, snapshot.nowUtcMs);
    if (atClickProjection.rewound) return Promise.resolve();
    /*
     * B2e-d — WITHHELD, not attempted. `appendBacktestAction` rejects EVERY
     * Entry — flat open and Scale In alike — while a pending order works
     * anywhere in the full history, and that rejection arrives as 'invalid_action',
     * which `hardFail` turns into a safety-blocked session. Losing a session to
     * an ordinary "cancel your order first" is not a truthful outcome, so the
     * command never leaves the controller. Exit is deliberately untouched:
     * reducing an open position stays legal with an order working.
     */
    if (request.kind === 'entry' && isPendingOrderBlockingMarketAction(sessionAtClick)) {
      setError('Cancel the working pending order before entering at market.');
      return Promise.resolve();
    }
    // Canonical B2c open state. The legacy `openPosition` view is never
    // consulted for any command decision.
    const aggregate = atClickProjection.openAggregate;
    if (request.kind === 'entry') {
      // Open → Scale In must stay on the aggregate side. An opposite-side Entry
      // is rejected outright and never reinterpreted as a Close.
      if (aggregate !== null && request.side !== aggregate.side) return Promise.resolve();
    } else if (aggregate === null) return Promise.resolve();

    // The intent is resolved once, here, against the verified aggregate at
    // capture time; nothing below is recomputed from later state.
    let intent: ReplayActionIntent;
    if (request.kind === 'entry') {
      intent = {
        kind: 'entry', side: request.side, quantity: request.quantity,
        // A Scale In inherits the episode's immutable stop contract; the caller
        // cannot introduce, change, or remove it.
        initialStopPrice: aggregate === null ? request.initialStopPrice : aggregate.initialStopPrice,
      };
    } else {
      const remaining = aggregate === null ? 0 : aggregate.remainingQuantity;
      // Omitted quantity means "exit all" as verified right now. Over-Exit is
      // rejected outright and never clamped.
      const quantity = request.quantity ?? remaining;
      if (!(Number.isSafeInteger(quantity) && quantity > 0 && quantity <= remaining)) return Promise.resolve();
      intent = { kind: 'exit', quantity };
    }
    const capture = runtime.beginExecutionCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Execution unavailable: ${capture.reason}.`); return Promise.resolve(); }
    if (capture.fill.basis !== 'revealed_1m_close') {
      runtime.releaseCanonicalCommand(); runtime.pause(); hardFail('corrupt'); return Promise.resolve();
    }
    if (intent.kind === 'entry' && !validateInitialStop(
      sessionAtClick.series.root, intent.side, capture.fill.price, intent.initialStopPrice,
    )) {
      runtime.releaseCanonicalCommand(); runtime.pause();
      setError('Initial stop must be tick-aligned and on the risk side of the captured entry fill.');
      return Promise.resolve();
    }
    const capturedProgress = { ...capture.progress };
    const capturedFill = { ...capture.fill };
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const commandGeneration = ownerGeneration.current;
    const commandSelection = selectionAuthority.current;
    const commandSessionId = sessionAtClick.sessionId;
    const identity = { actionId: crypto.randomUUID(), clientCreatedAt: new Date().toISOString() };
    // Flat Entry mints a tradeId; Scale In and Exit reuse the aggregate's.
    const tradeId = aggregate === null ? crypto.randomUUID() : aggregate.tradeId;
    /**
     * Still THIS command's session, under THIS command's authority.
     *
     * Owner and selection authority can both invalidate the operation without
     * the session revision moving at all, so all three are asked together.
     */
    const isCurrent = () => commandGeneration === ownerGeneration.current
      && commandSelection === selectionAuthority.current
      && activeRef.current?.sessionId === commandSessionId;
    /**
     * Abandon WITHOUT leaking the barrier this command owns. Skipped when the
     * OWNER generation moved, because that reset already released the barrier
     * and a second release could clear one a newer command has since taken.
     */
    const abandon = () => {
      if (commandGeneration !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    /**
     * Every durable precondition an Entry-producing `appendBacktestAction` will
     * re-check that is an ordinary CROSS-TAB RACE rather than storage damage.
     *
     * Only the pending-order rule and the series contract are asked here: every
     * other refusal keeps the failure classification it has always had.
     */
    const entryRejectionFor = (session: BacktestSession): string | null => {
      if (!sameSessionSeries(session.series, sessionAtClick.series)) {
        return 'The Replay contract changed; no entry was recorded.';
      }
      if (isPendingOrderBlockingMarketAction(session)) {
        return 'Cancel the working pending order before entering at market.';
      }
      return null;
    };
    return (async () => {
      const priorOk = await mutationTail.current;
      if (commandGeneration !== ownerGeneration.current) return;
      if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
      let latest = activeRef.current;
      if (latest === null) { setPending(false); hardFail('not_found'); return; }
      /*
       * B2e-d remediation — DURABLE authority for the Entry-producing paths.
       *
       * The click-time gate above reads `activeRef`, which is this tab's own
       * view and says nothing about what another tab did since. B2e-d's
       * ownership rule makes EVERY Entry — flat open and Scale In alike —
       * illegal while a pending order works anywhere in the full history, and
       * `appendBacktestAction` reports that refusal as 'invalid_action', which
       * `hardFail` turns into a safety-blocked session. A healthy session must
       * never be lost to an ordinary "cancel your order first", so the frozen
       * command cursor is reconciled against FRESH durable state before the
       * repository is touched at all. Exit is deliberately untouched: reducing
       * an open position stays legal with an order working.
       */
      if (intent.kind === 'entry') {
        const listed = await repository.listSessions();
        if (!isCurrent()) { abandon(); return; }
        if (!listed.ok) { setPending(false); hardFail(listed.code); return; }
        const fresh = listed.value.find((item) => item.sessionId === commandSessionId);
        if (fresh === undefined) { setPending(false); hardFail('not_found'); return; }
        // Durable truth is published whatever this command goes on to decide.
        adopt(fresh);
        const rejected = entryRejectionFor(fresh);
        // A normal semantic race: truthful message, barrier released, paused,
        // NO repository Entry attempt and NO safety block.
        if (rejected !== null) {
          setPending(false); setError(rejected);
          runtime.releaseCanonicalCommand(); runtime.pause(); return;
        }
        latest = fresh;
      }
      const finish = (session: BacktestSession) => {
        setPending(false); adopt(session); runtime.releaseCanonicalCommand(); runtime.pause();
      };
      const finishAtDurableCursor = async (session: BacktestSession): Promise<void> => {
        // A trigger may have won at T < E. Suppress checkpoint publication while
        // the runtime is re-established at durable T; otherwise the still-visible
        // E snapshot could race the ordinary checkpoint effect and overwrite T.
        setSafetyBlocked(true);
        runtime.releaseCanonicalCommand(); runtime.pause();
        const resumed = await runtime.resumeSession(session.series, session.cursorUtcMs);
        cancelPendingCheckpoint();
        if (!isCurrent()) return;
        if (!resumed || !sameSessionSeries(runtime.getSnapshot().series, session.series)) {
          setPending(false); adopt(session); hardFail('invalid_session'); return;
        }
        runtime.setTimeframe(session.displayTimeframe); runtime.setSpeed(session.speed); runtime.pause();
        adopt(session); setPending(false); setSafetyBlocked(false); runtime.setSessionSafetyBlock(false);
      };

      if (intent.kind === 'exit') {
        // Manual Exit is classified from fresh durable truth, never the render
        // snapshot. E, its fill, quantity and first semantic identity remain the
        // values captured above while repository and resolver work completes.
        const listed = await repository.listSessions();
        if (!isCurrent()) { abandon(); return; }
        if (!listed.ok) { setPending(false); hardFail(listed.code); return; }
        const fresh = listed.value.find((item) => item.sessionId === commandSessionId);
        if (fresh === undefined) { setPending(false); hardFail('not_found'); return; }
        latest = fresh; adopt(fresh);

        const classifyExit = async (session: BacktestSession, semanticAttempt: number): Promise<void> => {
          if (!isCurrent()) { abandon(); return; }
          if (!validateBacktestSession(session)) { setPending(false); hardFail('corrupt'); return; }
          if (!sameSessionSeries(session.series, sessionAtClick.series)) {
            setPending(false); hardFail('invalid_session'); return;
          }
          if (session.status !== 'active') {
            if (semanticAttempt > 0) { await finishAtDurableCursor(session); return; }
            setPending(false); hardFail('invalid_session'); return;
          }
          adopt(session);
          const open = projectBacktestSession(session, Number.MAX_SAFE_INTEGER).openAggregate;
          const pendingOrders = workingPendingOrders(session);
          const protection = workingProtectiveOrders(session.protectionEvents);
          const corruptProtection = protection.length > 2
            || (protection.length > 0 && (open === null || pendingOrders.length > 0
              || protection.some((order) => order.tradeId !== open.tradeId)));
          if (corruptProtection) { setPending(false); hardFail('corrupt'); return; }
          if (open === null) {
            if (semanticAttempt > 0) { await finishAtDurableCursor(session); return; }
            setPending(false); hardFail('invalid_action'); return;
          }
          if (open.tradeId !== tradeId || intent.quantity > open.remainingQuantity) {
            setPending(false); hardFail('invalid_action'); return;
          }

          const roundIdentity = semanticAttempt === 0
            ? identity : { actionId: crypto.randomUUID(), clientCreatedAt: new Date().toISOString() };
          if (protection.length === 0) {
            const action = buildCanonicalReplayAction(session, capturedFill,
              { ...roundIdentity, tradeId }, intent);
            const operation = repository.appendAction(
              session.sessionId, session.revision, action, capturedProgress, new Date().toISOString(),
            );
            mutationTail.current = operation.then((result) => result.ok, () => false);
            const result = await operation;
            if (!isCurrent()) { abandon(); return; }
            if (result.ok) { finish(result.value); return; }

            // A stale generic apply is reclassified only when fresh truth proves
            // the specific no-protection -> protected race. Unrelated stale
            // actions retain the released fail-safe behavior.
            if (semanticAttempt < 1 && (result.code === 'protective_certification_required'
              || result.code === 'stale_revision')) {
              const relisted = await repository.listSessions();
              if (!isCurrent()) { abandon(); return; }
              if (!relisted.ok) { setPending(false); hardFail(relisted.code); return; }
              const refreshed = relisted.value.find((item) => item.sessionId === commandSessionId);
              if (refreshed === undefined) { setPending(false); hardFail('not_found'); return; }
              const refreshedOpen = projectBacktestSession(refreshed, Number.MAX_SAFE_INTEGER).openAggregate;
              const refreshedProtection = workingProtectiveOrders(refreshed.protectionEvents);
              if (refreshedOpen !== null && refreshedProtection.length > 0
                && refreshedProtection.every((order) => order.tradeId === refreshedOpen.tradeId)) {
                mutationTail.current = Promise.resolve(true);
                await classifyExit(refreshed, semanticAttempt + 1); return;
              }
            }
            setPending(false); hardFail(result.code, { kind: 'action', action }); return;
          }

          const frontier = session.conditionalOrderFrontierUtcMs;
          let certification: CertifiedManualExitRequest['certification'] = null;
          if (capturedProgress.cursorUtcMs > frontier) {
            const openReader = openReaderRef.current;
            if (openReader === null) { setPending(false); hardFail('invalid_protection'); return; }
            let reader: HistoricalBarReader;
            try { reader = await openReader(); }
            catch { setPending(false); hardFail('read_failed'); return; }
            if (!isCurrent()) { abandon(); return; }
            const scan = await scanProtectiveOrdersForward(reader, {
              session,
              previousCursorUtcMs: frontier,
              targetCursorUtcMs: capturedProgress.cursorUtcMs,
            });
            if (!isCurrent()) { abandon(); return; }
            if (scan.kind === 'failed') { setPending(false); hardFail('invalid_protection'); return; }
            if (scan.kind === 'first_trigger') {
              const commit = await commitProtectiveTrigger(
                session, { decision: scan.decision, bar: scan.bar }, open,
                protection.map((order) => order.protectiveOrderId),
                { displayTimeframe: capturedProgress.displayTimeframe, speed: capturedProgress.speed }, isCurrent,
              );
              if (commit.kind === 'abandoned') { setPending(false); return; }
              if (commit.kind === 'committed') { await finishAtDurableCursor(commit.session); return; }
              adopt(commit.session);
              if (semanticAttempt >= 1) { setPending(false); hardFail('stale_revision'); return; }
              await classifyExit(commit.session, semanticAttempt + 1); return;
            }
            if (scan.certification === undefined) {
              setPending(false); hardFail('invalid_protection'); return;
            }
            certification = scan.certification;
          }

          const command: CertifiedManualExitRequest = {
            actionId: roundIdentity.actionId,
            expectedTradeId: open.tradeId,
            expectedSide: open.side,
            expectedRemainingQuantity: open.remainingQuantity,
            exitQuantity: intent.quantity,
            decisionUtcMs: capturedProgress.cursorUtcMs,
            fill: capturedFill,
            clientCreatedAt: roundIdentity.clientCreatedAt,
            displayTimeframe: capturedProgress.displayTimeframe,
            speed: capturedProgress.speed,
            expectedProtectionEventCount: session.protectionEvents.length,
            expectedWorkingProtectiveOrderIds: protection.map((order) => order.protectiveOrderId),
            certification,
          };
          const commit = await commitCertifiedManualExit(session, command, isCurrent);
          if (commit.kind === 'abandoned') { setPending(false); return; }
          if (commit.kind === 'committed') { finish(commit.session); return; }
          adopt(commit.session);
          if (semanticAttempt >= 1) { setPending(false); hardFail('stale_revision'); return; }
          await classifyExit(commit.session, semanticAttempt + 1);
        };

        await classifyExit(latest, 0);
        return;
      }

      const action = buildCanonicalReplayAction(latest, capturedFill,
        { ...identity, tradeId }, intent);
      const operation = repository.appendAction(latest.sessionId, latest.revision, action, capturedProgress, new Date().toISOString());
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (commandGeneration !== ownerGeneration.current) return;
      if (result.ok) { finish(result.value); return; }
      /*
       * B2e-d — the POST-READ / PRE-WRITE remainder of the same race.
       *
       * The reconciliation above closes only the window that was already stale
       * when the command started. Between that fresh read and this write another
       * tab can still CREATE a pending order, and because that CREATE bumps the
       * revision the refusal arrives as 'stale_revision' rather than as
       * 'invalid_action'. Failing closed on the code alone would safety-block a
       * perfectly healthy session for an ordinary "cancel your order first".
       *
       * So ONE fresh durable read decides it, and SEMANTIC TRUTH — never the
       * revision number, never the code — chooses the outcome. Owner generation,
       * selection authority and the captured session identity are re-asked
       * through `isCurrent`, the series is re-asked explicitly, and only a fresh
       * session that is still ACTIVE, still THIS contract, and now owns a
       * FULL-HISTORY working pending order converges softly. Every other
       * 'stale_revision' — a competing Exit, a competing Scale In, a remote
       * completion, anything that is not this one proven benign conflict — keeps
       * the fail-safe classification it has always had.
       *
       * The Entry is NOT retried on this path, and not for a mechanical reason.
       * On the branch above the fresh read has PROVEN a working order, which
       * makes an Entry semantically forbidden — there is nothing to reissue.
       * Below it, a 'stale_revision' proves that something moved and nothing
       * about WHAT: the aggregate side, the inherited stop contract and the
       * remaining quantity this command captured may all have changed. A pending
       * CREATE alone would leave the frozen `sequence` valid, but nothing here
       * can prove that is what happened, and rebuilding the action against the
       * fresh session would publish DIFFERENT canonical content under the SAME
       * already-issued actionId — `buildCanonicalReplayAction` freezes
       * `sequence` at build time and `canonicalActionEqual` compares it. Exact
       * idempotent replay therefore cannot be proven in general, so the released
       * fail-safe is kept rather than retry semantics invented in its place.
       */
      if (intent.kind === 'entry' && result.code === 'stale_revision') {
        const relisted = await repository.listSessions();
        if (!isCurrent()) { abandon(); return; }
        if (!relisted.ok) { setPending(false); hardFail(relisted.code); return; }
        const refreshed = relisted.value.find((item) => item.sessionId === commandSessionId);
        if (refreshed === undefined) { setPending(false); hardFail('not_found'); return; }
        if (refreshed.status === 'active'
          && sameSessionSeries(refreshed.series, sessionAtClick.series)
          && isPendingOrderBlockingMarketAction(refreshed)) {
          adopt(refreshed); setPending(false);
          setError('Cancel the working pending order before entering at market.');
          runtime.releaseCanonicalCommand(); runtime.pause(); return;
        }
      }
      setPending(false);
      hardFail(result.code, { kind: 'action', action });
    })();
  }, [adopt, commitCertifiedManualExit, commitProtectiveTrigger, hardFail, pending, repository, runtime, safetyBlocked, snapshot.nowUtcMs]);

  const enter = useCallback((side: 'long' | 'short', quantity: number, initialStopPrice: number | null) => execute({ kind: 'entry', side, quantity, initialStopPrice }), [execute]);
  const exit = useCallback((quantity?: number) => execute({ kind: 'exit', quantity }), [execute]);

  const enterWithProtection = useCallback(async (
    side: 'long' | 'short', quantity: number, initialStopPrice: number | null,
    stopLossTicks: number, takeProfitTicks: number,
  ): Promise<void> => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null || sessionAtClick.status !== 'active' || pending || safetyBlocked) return;
    const atClick = projectBacktestSession(sessionAtClick, snapshot.nowUtcMs);
    if (atClick.rewound || atClick.openAggregate !== null
      || isPendingOrderBlockingMarketAction(sessionAtClick)
      || !Number.isSafeInteger(quantity) || quantity < 1
      || !Number.isSafeInteger(stopLossTicks) || stopLossTicks < 1
      || !Number.isSafeInteger(takeProfitTicks) || takeProfitTicks < 1) return;
    const capture = runtime.beginExecutionCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Execution unavailable: ${capture.reason}.`); return; }
    const fill = { ...capture.fill };
    const progress = { ...capture.progress };
    if (fill.basis !== 'revealed_1m_close'
      || !validateInitialStop(sessionAtClick.series.root, side, fill.price, initialStopPrice)) {
      runtime.releaseCanonicalCommand(); runtime.pause();
      setError('Protected entry terms are invalid for the captured market fill.'); return;
    }
    try {
      deriveMarketEntryProtectionPrices(
        sessionAtClick.series.root, side, fill.price, stopLossTicks, takeProfitTicks,
      );
    } catch {
      runtime.releaseCanonicalCommand(); runtime.pause();
      setError('The captured market fill must be exactly tick-aligned for Auto-Bracket.'); return;
    }
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const sessionId = sessionAtClick.sessionId;
    const capturedSeries = { ...sessionAtClick.series };
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    const abandon = () => {
      if (generation !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const settle = (session: BacktestSession, message: string | null = null) => {
      adopt(session); setPending(false); setError(message);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const priorOk = await mutationTail.current;
    if (!isCurrent()) { abandon(); return; }
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }

    const readFresh = async (): Promise<BacktestSession | null> => {
      const listed = await repository.listSessions();
      if (!isCurrent()) { abandon(); return null; }
      if (!listed.ok) { setPending(false); hardFail(listed.code); return null; }
      sessionsRef.current = listed.value; setSessions(listed.value);
      const found = listed.value.find((item) => item.sessionId === sessionId);
      if (found === undefined) { setPending(false); hardFail('not_found'); return null; }
      return found;
    };
    const eligible = (session: BacktestSession): string | null => {
      if (!validateBacktestSession(session) || session.status !== 'active'
        || !sameSessionSeries(session.series, capturedSeries)) return 'The Replay session is no longer eligible.';
      if (projectBacktestSession(session, Number.MAX_SAFE_INTEGER).openAggregate !== null) {
        return 'Another entry won; the saved open position was reloaded.';
      }
      if (workingPendingOrders(session).length > 0) return 'Cancel the working pending order before entering at market.';
      if (workingProtectiveOrders(session.protectionEvents).length > 0) return 'Stored protection is inconsistent with a Flat session.';
      if (fill.decisionUtcMs < session.conditionalOrderFrontierUtcMs) {
        return 'The captured entry instant is behind resolved conditional-order history.';
      }
      return null;
    };

    let fresh = await readFresh();
    if (fresh === null) return;
    const firstRejection = eligible(fresh);
    if (firstRejection !== null) { settle(fresh, firstRejection); return; }

    // Eligibility is now fresh. Every identity and immutable timestamp is minted
    // exactly once and retained through every recovery/reclassification attempt.
    const clientCreatedAt = new Date().toISOString();
    const command: MarketEntryWithProtection = {
      actionId: crypto.randomUUID(), tradeId: crypto.randomUUID(),
      stopLossProtectiveOrderId: crypto.randomUUID(), takeProfitProtectiveOrderId: crypto.randomUUID(),
      side, quantity, initialStopPrice, fill, clientCreatedAt,
      displayTimeframe: progress.displayTimeframe, speed: progress.speed,
      stopLossTicks, takeProfitTicks,
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const operation = repository.enterMarketWithProtection(
        sessionId, fresh.revision, capturedSeries, command, clientCreatedAt,
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) { abandon(); return; }
      if (result.ok) { mutationTail.current = Promise.resolve(true); settle(result.value); return; }
      // An ambiguous result is retried immediately as the SAME immutable
      // command and SAME expected revision. Repository recovery runs before its
      // stale-revision check, so a landed write is recognized exactly; a write
      // that never landed gets one real attempt. No identity is reminted.
      if (result.code === 'outcome_unknown' && attempt === 0) {
        mutationTail.current = Promise.resolve(true);
        continue;
      }
      const reclassifiable = result.code === 'stale_revision' || result.code === 'outcome_unknown'
        || result.code === 'position_open' || result.code === 'invalid_order'
        || result.code === 'behind_frontier';
      if (!reclassifiable) { setPending(false); hardFail(result.code); return; }
      const refreshed = await readFresh();
      if (refreshed === null) return;
      const rejection = eligible(refreshed);
      if (rejection !== null) { mutationTail.current = Promise.resolve(true); settle(refreshed, rejection); return; }
      fresh = refreshed;
    }
    settle(fresh, 'The protected entry could not be confirmed; the latest saved state was reloaded.');
    mutationTail.current = Promise.resolve(true);
  }, [adopt, hardFail, pending, repository, runtime, safetyBlocked, snapshot.nowUtcMs]);


  /**
   * B2e-d — PLACE one working pending order.
   *
   * ── WHY EVERY GUARD IS RE-ASKED AFTER THE READ ─────────────────
   * The click-time gate is a UX affordance and nothing more. Another tab may
   * have filled, cancelled, completed, opened a position or advanced the
   * frontier since this render, so the ONLY state this command acts on is the
   * one it reads back from the repository under its own barrier. A guard that
   * fails there is an ordinary race, not damage: the durable truth is adopted,
   * a soft message is shown, the barrier is released and Replay stays paused.
   *
   * ── ONE IDENTITY, MINTED ONCE ──────────────────────────────────
   * `orderId` is minted after the eligibility read and reused verbatim by every
   * retry, which is what makes an ambiguous write recoverable: `placePendingOrder`
   * decides exact-terms recovery BEFORE both the frontier guard and the revision
   * check, so re-issuing the identical command either recognizes the write that
   * landed or performs the one that did not. A fresh id would place a SECOND
   * order instead.
   */
  const placePendingOrder = useCallback(async (
    type: PendingOrderType, price: number, quantity: number,
  ): Promise<void> => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null) return;
    if (!canPlacePendingOrder(
      {
        pending, safetyBlocked, activeSession: sessionAtClick,
        projection: projectBacktestSession(sessionAtClick, snapshot.nowUtcMs),
      },
      snapshot,
    )) return;
    const capture = runtime.beginExecutionCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Pending order unavailable: ${capture.reason}.`); return; }
    // C — the frozen semantic cursor. Every guard below and the durable CREATED
    // event use this one value; nothing is ever recomputed from a later snapshot.
    const progress = { ...capture.progress };
    const cursorUtcMs = progress.cursorUtcMs;
    const capturedReferencePrice = capture.fill.price;
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const sessionId = sessionAtClick.sessionId;
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    /**
     * Abandon WITHOUT leaking the barrier this command owns.
     *
     * Skipped when the OWNER generation moved, and that exception is the whole
     * safety argument: the owner reset already released the barrier and cleared
     * `pending`, so releasing again here could clear a barrier a newer command
     * has since taken.
     */
    const abandon = () => {
      if (generation !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    /** A truthful non-failure: adopt what is durably true, say so, stay paused. */
    const converge = (session: BacktestSession, message: string) => {
      adopt(session); setPending(false); setError(message);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };

    const priorOk = await mutationTail.current;
    if (!isCurrent()) { abandon(); return; }
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
    const listed = await repository.listSessions();
    if (!isCurrent()) { abandon(); return; }
    if (!listed.ok) { setPending(false); hardFail(listed.code); return; }
    sessionsRef.current = listed.value; setSessions(listed.value);
    const fresh = listed.value.find((item) => item.sessionId === sessionId);
    if (fresh === undefined) { setPending(false); hardFail('not_found'); return; }

    /** Every durable precondition `appendPendingOrderCreated` will re-check. */
    const rejectionFor = (session: BacktestSession): string | null => {
      if (!sameSessionSeries(session.series, sessionAtClick.series)
        || !sameSessionSeries(session.series, runtime.getSnapshot().series)) {
        return 'The Replay contract changed; no pending order was placed.';
      }
      if (session.status !== 'active') return 'The Replay session is no longer active; no pending order was placed.';
      if (cursorUtcMs < session.conditionalOrderFrontierUtcMs) return resultMessage('behind_frontier');
      if (projectBacktestSession(session, Number.MAX_SAFE_INTEGER).openAggregate !== null) {
        return 'A position is already open; no pending order was placed.';
      }
      if (workingPendingOrders(session).length > 0) {
        return 'A pending order is already working; only one is allowed at a time.';
      }
      return null;
    };
    const rejected = rejectionFor(fresh);
    if (rejected !== null) { converge(fresh, rejected); return; }

    const orderId = crypto.randomUUID();
    const order: PendingOrderPlacement = { orderId, type, price, quantity, capturedReferencePrice };
    if (!isPendingOrderPriceSemanticallyValid(type, price, capturedReferencePrice)) {
      converge(fresh, resultMessage('invalid_order')); return;
    }
    let expectedRevision = fresh.revision;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const operation = repository.placePendingOrder(sessionId, expectedRevision, order, progress, new Date().toISOString());
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) { abandon(); return; }
      if (result.ok) {
        adopt(result.value); setPending(false);
        runtime.releaseCanonicalCommand(); runtime.pause(); return;
      }
      // Contention and ambiguity are retryable ONCE; a semantic refusal is soft;
      // everything else — storage, verification, ownership, schema, identity
      // collision — is the truthful hard failure it has always been.
      const retryable = attempt === 0 && (result.code === 'stale_revision' || result.code === 'outcome_unknown');
      const soft = result.code === 'behind_frontier' || result.code === 'invalid_order';
      if (!retryable && !soft) { setPending(false); hardFail(result.code); return; }
      const relisted = await repository.listSessions();
      if (!isCurrent()) { abandon(); return; }
      if (!relisted.ok) { setPending(false); hardFail(relisted.code); return; }
      sessionsRef.current = relisted.value; setSessions(relisted.value);
      const refreshed = relisted.value.find((item) => item.sessionId === sessionId);
      if (refreshed === undefined) { setPending(false); hardFail('not_found'); return; }
      if (!retryable) { converge(refreshed, resultMessage(result.code)); return; }
      // NO SILENT REBASING. A retry is authorized only where it is still
      // semantically the same command — either our own write already landed and
      // the reissue merely recovers it, or every precondition still holds.
      const ourWriteLanded = refreshed.orderEvents.some((event) => event.orderId === orderId);
      if (!ourWriteLanded) {
        const blocked = rejectionFor(refreshed);
        if (blocked !== null) { converge(refreshed, blocked); return; }
      }
      expectedRevision = refreshed.revision;
    }
  }, [adopt, hardFail, pending, repository, runtime, safetyBlocked, snapshot]);

  /**
   * B2e-d — CANCEL the working pending order.
   *
   * ── WHY CANCEL IS NOT A SINGLE WRITE ───────────────────────────
   * `appendPendingOrderCancelled` refuses any cancel instant beyond the durable
   * frontier, because CANCELLED is final: terminalizing a lifetime whose
   * canonical trigger opportunities in `(F, K]` were never resolved could bury a
   * real fill forever. So when `K > F` this command CERTIFIES that interval
   * first, and what certification finds decides the outcome:
   *
   *   no trigger    raise F through K, RECLASSIFY fresh durable state, then cancel
   *   trigger T<=K  the FILL wins — it is canonically true — and no CANCELLED
   *                 event is ever appended on top of it
   *
   * ── WHY NO NAVIGATION HAPPENS EITHER WAY ───────────────────────
   * A discovered fill at `T <= K` is history the user was already past. The user
   * asked to cancel an order, not to travel to the instant it filled, so the
   * runtime cursor is left exactly where it is: no rewind to T, no `settled`
   * publication, no barrier handed to the navigation path. The command ends
   * paused, with the durable fill adopted and stated.
   */
  const cancelPendingOrder = useCallback(async (): Promise<void> => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null) return;
    if (!canCancelPendingOrder(
      {
        pending, safetyBlocked, activeSession: sessionAtClick,
        projection: projectBacktestSession(sessionAtClick, snapshot.nowUtcMs),
      },
      snapshot,
    )) return;
    const orderAtClick = durableWorkingPendingOrder(sessionAtClick);
    if (orderAtClick === null) return;
    const capture = runtime.beginPendingOrderCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Pending order unavailable: ${capture.reason}.`); return; }
    // K — the frozen cancellation instant. Certification targets exactly this
    // value and the CANCELLED event carries exactly this cursor.
    const progress = { ...capture.progress };
    const cancelCursorUtcMs = progress.cursorUtcMs;
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const capturedSeries = sessionAtClick.series;
    const sessionId = sessionAtClick.sessionId;
    const orderId = orderAtClick.orderId;
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    const abandon = () => {
      if (generation !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const converge = (session: BacktestSession, message: string) => {
      adopt(session); setPending(false); setError(message);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };
    /** Fresh durable truth, or null once this command has already failed closed. */
    const refresh = async (): Promise<BacktestSession | null> => {
      const listed = await repository.listSessions();
      if (!isCurrent()) { abandon(); return null; }
      if (!listed.ok) { setPending(false); hardFail(listed.code); return null; }
      sessionsRef.current = listed.value; setSessions(listed.value);
      const found = listed.value.find((item) => item.sessionId === sessionId);
      if (found === undefined) { setPending(false); hardFail('not_found'); return null; }
      return found;
    };

    /**
     * The ONE semantic classification, re-entered after EVERY frontier result,
     * fill outcome and contended write.
     *
     * A satisfied frontier postcondition proves the frontier and nothing else:
     * authority, selection, series, status, a durable fill and the working set
     * can all have moved without it. `attempt` bounds the rounds, so a contended
     * session converges truthfully instead of spinning.
     */
    async function reclassify(session: BacktestSession, attempt: number): Promise<void> {
      if (!isCurrent()) { abandon(); return; }
      if (attempt > 2) { converge(session, resultMessage('frontier_unresolved')); return; }
      if (!sameSessionSeries(session.series, capturedSeries)
        || !sameSessionSeries(session.series, runtime.getSnapshot().series)) {
        converge(session, 'The Replay contract changed; nothing was cancelled.'); return;
      }
      if (session.status !== 'active') {
        converge(session, 'The Replay session is no longer active; nothing was cancelled.'); return;
      }
      const working = workingPendingOrders(session);
      if (working.length > 1) { setPending(false); hardFail('corrupt'); return; }
      if (working.length === 0) {
        // Filled or cancelled elsewhere. Truthful convergence, never a block.
        converge(session, 'The pending order is no longer working; the saved state was reloaded.'); return;
      }
      // NO SILENT TARGET SUBSTITUTION. `orderId` is the durable working order
      // this operation captured before it began, and it stays this command's
      // semantic target for the operation's whole lifetime. A replacement O2
      // another tab placed after terminalizing O1 is durable truth to ADOPT and
      // render — never something this cancel may terminalize on O1's behalf.
      if (working[0].orderId !== orderId) {
        converge(session, 'A different pending order is now working; nothing was cancelled.'); return;
      }
      if (cancelCursorUtcMs <= session.conditionalOrderFrontierUtcMs) {
        await cancelDirect(session, attempt); return;
      }
      await certifyThenCancel(session, working[0], attempt);
    }

    /**
     * `K > F`. Certify `(F, K]` before terminalizing anything.
     *
     * `findLatestCanonicalClose` is deliberately NOT used to skip this step:
     * cancel's repository precondition is literally `K <= F`, so even an interval
     * holding no canonical close at all still requires F to be advanced through K
     * before a direct cancel can be accepted. Eliding the write would simply
     * produce 'frontier_unresolved'.
     */
    async function certifyThenCancel(
      session: BacktestSession, order: ProjectedPendingOrder, attempt: number,
    ): Promise<void> {
      const openReader = openReaderRef.current;
      if (openReader === null) { converge(session, resultMessage('frontier_unresolved')); return; }
      let reader: HistoricalBarReader;
      try { reader = await openReader(); }
      catch { converge(session, resultMessage('frontier_unresolved')); return; }
      if (!isCurrent()) { abandon(); return; }
      const scan = await scanPendingOrderForward(reader, {
        series: session.series, order,
        // The DURABLE frontier is the floor, never this controller's in-memory
        // watermark: that watermark can sit above F and would silently skip
        // `(F, scannedThrough]`.
        previousCursorUtcMs: session.conditionalOrderFrontierUtcMs,
        targetCursorUtcMs: cancelCursorUtcMs,
      });
      if (!isCurrent()) { abandon(); return; }
      // A partial or failed scan is never degraded into "nothing triggered".
      if (scan.kind === 'failed') { converge(session, resultMessage('frontier_unresolved')); return; }
      if (scan.kind === 'first_trigger') {
        const commit = await commitPendingFill(
          session, order.orderId, scan.bar,
          { displayTimeframe: progress.displayTimeframe, speed: progress.speed }, isCurrent,
        );
        if (commit.kind === 'abandoned') {
          // Either authority was lost — release what we own — or `commitPendingFill`
          // already failed closed, and that barrier belongs to `recover`.
          if (!isCurrent()) abandon(); else setPending(false);
          return;
        }
        if (commit.kind === 'reclassify') { await reclassify(commit.session, attempt + 1); return; }
        forgetScannedThrough(scannedThrough.current, sessionId, order.orderId);
        // FILLED + Entry wins. No CANCELLED is appended, and the runtime is not
        // moved to the fill instant.
        converge(commit.session,
          'The pending order had already filled before the cancel instant; the fill was applied and no cancellation was recorded.');
        return;
      }
      recordScannedThrough(scannedThrough.current, sessionId, order.orderId, cancelCursorUtcMs);
      const advanced = await repository.advanceConditionalOrderFrontier(
        session.sessionId, session.revision, cancelCursorUtcMs,
      );
      if (!isCurrent()) { abandon(); return; }
      if (!advanced.ok) {
        const reclassifiable = advanced.code === 'stale_revision'
          || advanced.code === 'outcome_unknown' || advanced.code === 'invalid_session';
        if (!reclassifiable) { setPending(false); hardFail(advanced.code); return; }
        const refreshed = await refresh();
        if (refreshed === null) return;
        await reclassify(refreshed, attempt + 1); return;
      }
      // UNCONDITIONAL reclassification — including the idempotent `F >= K` path,
      // which proves the frontier and nothing about the rest of the session.
      await reclassify(advanced.value, attempt + 1);
    }

    /**
     * `K <= F` is proven; append CANCELLED subject to the released guards.
     *
     * ── WHY THERE IS NO REVISION-ONLY RETRY HERE ───────────────────
     * A contended ('stale_revision') or ambiguous ('outcome_unknown') outcome
     * proves that SOMETHING moved and nothing whatsoever about WHAT. Copying
     * the newer revision and reissuing would be a destructive command driven by
     * revision replacement alone: between the two writes another tab may have
     * cancelled O1 and placed a replacement O2, or O1 may have filled, or our
     * own write may already have landed. So every failure that is not damage
     * re-enters `reclassify` from FRESH durable state, which re-derives owner
     * and selection authority, session identity, series, status, the
     * full-history working set, the frontier and — through `orderId`, frozen
     * for this operation's whole lifetime — the intended order's own terminal
     * truth. Only a proof that the SAME O1 is still working leads back here.
     *
     * `attempt` bounds those rounds exactly as every other cancel path bounds
     * them, so a contended session converges truthfully instead of spinning.
     */
    async function cancelDirect(session: BacktestSession, attempt: number): Promise<void> {
      const operation = repository.cancelPendingOrder(
        sessionId, session.revision, orderId, progress, new Date().toISOString(),
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) { abandon(); return; }
      if (result.ok) {
        adopt(result.value); setPending(false);
        runtime.releaseCanonicalCommand(); runtime.pause(); return;
      }
      // 'invalid_order' means another writer terminalized the order,
      // 'frontier_unresolved' means F moved back under our feet, and the other
      // two are contention and ambiguity. All four are RECLASSIFIABLE races,
      // and none of them is evidence about the intended order.
      const reclassifiable = result.code === 'invalid_order' || result.code === 'frontier_unresolved'
        || result.code === 'stale_revision' || result.code === 'outcome_unknown';
      if (!reclassifiable) { setPending(false); hardFail(result.code); return; }
      const refreshed = await refresh();
      if (refreshed === null) return;
      await reclassify(refreshed, attempt + 1);
    }

    const priorOk = await mutationTail.current;
    if (!isCurrent()) { abandon(); return; }
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
    const fresh = await refresh();
    if (fresh === null) return;
    await reclassify(fresh, 0);
  }, [adopt, commitPendingFill, hardFail, pending, repository, runtime, safetyBlocked, snapshot]);

  /** Place one protective leg through fresh durable classification. */
  const createProtectiveOrder = useCallback(async (
    type: ProtectiveOrderType, price: number, capturedReferencePrice: number,
  ): Promise<void> => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null || !canPlaceProtectiveOrder(
      { pending, safetyBlocked, activeSession: sessionAtClick, projection },
      snapshot, type, price, capturedReferencePrice,
    )) return;
    const capture = runtime.beginProtectiveOrderCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Protective order unavailable: ${capture.reason}.`); return; }
    const progress = { ...capture.progress };
    const cursorUtcMs = progress.cursorUtcMs;
    const sessionId = sessionAtClick.sessionId;
    const capturedSeries = { ...sessionAtClick.series };
    const protectiveOrderId = crypto.randomUUID();
    const updatedAt = new Date().toISOString();
    let targetTradeId: string | null = null;
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    const abandon = () => {
      if (generation !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const settle = (session: BacktestSession) => {
      adopt(session); setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const converge = (session: BacktestSession, message: string) => {
      adopt(session); setPending(false); setError(message);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const refresh = async (): Promise<BacktestSession | null> => {
      const listed = await repository.listSessions();
      if (!isCurrent()) { abandon(); return null; }
      if (!listed.ok) { setPending(false); hardFail(listed.code); return null; }
      sessionsRef.current = listed.value; setSessions(listed.value);
      const found = listed.value.find((item) => item.sessionId === sessionId);
      if (found === undefined) { setPending(false); hardFail('not_found'); return null; }
      mutationTail.current = Promise.resolve(true);
      return found;
    };
    const classifyOurCreate = (session: BacktestSession): 'absent' | 'landed' | 'collision' => {
      const event = session.protectionEvents.find((candidate) => candidate.protectiveOrderId === protectiveOrderId);
      if (event === undefined) return 'absent';
      return event.kind === 'CREATED' && targetTradeId !== null
        && event.tradeId === targetTradeId && event.type === type && event.price === price
        && event.capturedReferencePrice === capturedReferencePrice && event.eventUtcMs === cursorUtcMs
        ? 'landed' : 'collision';
    };

    async function reclassify(session: BacktestSession, attempt: number): Promise<void> {
      if (!isCurrent()) { abandon(); return; }
      if (attempt > 2) { converge(session, resultMessage('frontier_unresolved')); return; }
      if (!sameSessionSeries(session.series, capturedSeries)
        || !sameSessionSeries(session.series, runtime.getSnapshot().series)) {
        converge(session, 'The Replay contract changed; no protective order was placed.'); return;
      }
      const own = classifyOurCreate(session);
      if (own === 'landed') { settle(session); return; }
      if (own === 'collision') { setPending(false); hardFail('id_collision'); return; }
      if (session.status !== 'active') {
        converge(session, 'The Replay session is no longer active; no protective order was placed.'); return;
      }
      if (cursorUtcMs < session.conditionalOrderFrontierUtcMs) {
        converge(session, resultMessage('behind_frontier')); return;
      }
      const durableOpen = projectBacktestSession(session, Number.MAX_SAFE_INTEGER).openAggregate;
      const visibleOpen = projectBacktestSession(session, cursorUtcMs).openAggregate;
      if (durableOpen === null || visibleOpen === null || durableOpen.tradeId !== visibleOpen.tradeId) {
        converge(session, 'No eligible open position remains; no protective order was placed.'); return;
      }
      if (targetTradeId === null) targetTradeId = durableOpen.tradeId;
      if (durableOpen.tradeId !== targetTradeId) {
        converge(session, 'The open trade changed; no protective order was placed.'); return;
      }
      const gateSnapshot = { ...snapshot, nowUtcMs: cursorUtcMs, canonicalBarrier: null };
      if (!canPlaceProtectiveOrder(
        { pending: false, safetyBlocked: false, activeSession: session, projection: visibleOpen === null ? null : { rewound: false } },
        gateSnapshot, type, price, capturedReferencePrice,
      )) {
        converge(session, resultMessage('invalid_protection')); return;
      }
      const protection = workingProtectiveOrders(session.protectionEvents);
      if (protection.length > 0 && cursorUtcMs > session.conditionalOrderFrontierUtcMs) {
        const openReader = openReaderRef.current;
        if (openReader === null) { converge(session, resultMessage('frontier_unresolved')); return; }
        let reader: HistoricalBarReader;
        try { reader = await openReader(); }
        catch { converge(session, resultMessage('frontier_unresolved')); return; }
        if (!isCurrent()) { abandon(); return; }
        const scan = await scanProtectiveOrdersForward(reader, {
          session, previousCursorUtcMs: session.conditionalOrderFrontierUtcMs,
          targetCursorUtcMs: cursorUtcMs,
        });
        if (!isCurrent()) { abandon(); return; }
        if (scan.kind === 'failed') { converge(session, resultMessage('frontier_unresolved')); return; }
        if (scan.kind === 'first_trigger') {
          const commit = await commitProtectiveTrigger(
            session, scan, durableOpen, protection.map((order) => order.protectiveOrderId),
            { displayTimeframe: progress.displayTimeframe, speed: progress.speed }, isCurrent,
          );
          if (commit.kind === 'committed') {
            converge(commit.session, 'Existing protection triggered before the placement instant; no sibling was created.');
          } else if (commit.kind === 'reclassify') await reclassify(commit.session, attempt + 1);
          else if (!isCurrent()) abandon(); else setPending(false);
          return;
        }
        const advanced = await repository.advanceConditionalOrderFrontier(
          sessionId, session.revision, cursorUtcMs,
        );
        if (!isCurrent()) { abandon(); return; }
        if (!advanced.ok) {
          if (advanced.code !== 'stale_revision' && advanced.code !== 'outcome_unknown'
            && advanced.code !== 'invalid_session') { setPending(false); hardFail(advanced.code); return; }
          const fresh = await refresh(); if (fresh !== null) await reclassify(fresh, attempt + 1);
          return;
        }
        mutationTail.current = Promise.resolve(true);
        await reclassify(advanced.value, attempt + 1); return;
      }
      const creation: ProtectiveOrderCreation = {
        protectiveOrderId, tradeId: targetTradeId, type, price, capturedReferencePrice,
      };
      const operation = repository.createProtectiveOrder(
        sessionId, session.revision, creation, progress, updatedAt,
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) { abandon(); return; }
      if (result.ok) {
        const landed = classifyOurCreate(result.value);
        if (landed === 'landed') { settle(result.value); return; }
        setPending(false); hardFail(landed === 'collision' ? 'id_collision' : 'verification_failed'); return;
      }
      const reclassifiable = result.code === 'stale_revision' || result.code === 'outcome_unknown'
        || result.code === 'frontier_unresolved' || result.code === 'invalid_protection'
        || result.code === 'behind_frontier';
      if (!reclassifiable) { setPending(false); hardFail(result.code); return; }
      const fresh = await refresh(); if (fresh !== null) await reclassify(fresh, attempt + 1);
    }

    const priorOk = await mutationTail.current;
    if (!isCurrent()) { abandon(); return; }
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
    const fresh = await refresh();
    if (fresh !== null) await reclassify(fresh, 0);
  }, [adopt, commitProtectiveTrigger, hardFail, pending, projection, repository, runtime, safetyBlocked, snapshot]);

  /** Cancel exactly one protective identity after certifying its history. */
  const cancelProtectiveOrder = useCallback(async (
    intendedProtectiveOrderId: string,
  ): Promise<void> => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null || !canCancelProtectiveOrder(
      { pending, safetyBlocked, activeSession: sessionAtClick, projection },
      snapshot, intendedProtectiveOrderId,
    )) return;
    const capture = runtime.beginProtectiveOrderCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Protective order unavailable: ${capture.reason}.`); return; }
    const progress = { ...capture.progress };
    const cursorUtcMs = progress.cursorUtcMs;
    const sessionId = sessionAtClick.sessionId;
    const capturedSeries = { ...sessionAtClick.series };
    const updatedAt = new Date().toISOString();
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    const abandon = () => {
      if (generation !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const settle = (session: BacktestSession) => {
      adopt(session); setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const converge = (session: BacktestSession, message: string) => {
      adopt(session); setPending(false); setError(message);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const refresh = async (): Promise<BacktestSession | null> => {
      const listed = await repository.listSessions();
      if (!isCurrent()) { abandon(); return null; }
      if (!listed.ok) { setPending(false); hardFail(listed.code); return null; }
      sessionsRef.current = listed.value; setSessions(listed.value);
      mutationTail.current = Promise.resolve(true);
      const found = listed.value.find((item) => item.sessionId === sessionId);
      if (found === undefined) { setPending(false); hardFail('not_found'); return null; }
      return found;
    };

    async function reclassify(session: BacktestSession, attempt: number): Promise<void> {
      if (!isCurrent()) { abandon(); return; }
      if (attempt > 2) { converge(session, resultMessage('frontier_unresolved')); return; }
      if (!sameSessionSeries(session.series, capturedSeries)
        || !sameSessionSeries(session.series, runtime.getSnapshot().series)) {
        converge(session, 'The Replay contract changed; nothing was cancelled.'); return;
      }
      const created = session.protectionEvents.find(
        (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
          && event.protectiveOrderId === intendedProtectiveOrderId);
      const terminal = session.protectionEvents.find((event) => event.kind !== 'CREATED'
        && event.protectiveOrderId === intendedProtectiveOrderId);
      if (created === undefined) {
        converge(session, 'The intended protective leg no longer exists; nothing was cancelled.'); return;
      }
      if (terminal !== undefined) {
        if (terminal.kind === 'CANCELLED' && terminal.eventUtcMs === cursorUtcMs) settle(session);
        else converge(session, terminal.kind === 'FILLED'
          ? 'The intended protective leg triggered before cancellation; no cancellation was recorded.'
          : 'The intended protective leg is already cancelled; no duplicate cancellation was recorded.');
        return;
      }
      if (session.status !== 'active') {
        converge(session, 'The Replay session is no longer active; nothing was cancelled.'); return;
      }
      const open = projectBacktestSession(session, Number.MAX_SAFE_INTEGER).openAggregate;
      const protection = workingProtectiveOrders(session.protectionEvents);
      if (open === null || created.tradeId !== open.tradeId
        || !protection.some((order) => order.protectiveOrderId === intendedProtectiveOrderId)) {
        converge(session, 'The intended protective leg is no longer working; nothing was cancelled.'); return;
      }
      if (cursorUtcMs > session.conditionalOrderFrontierUtcMs) {
        const openReader = openReaderRef.current;
        if (openReader === null) { converge(session, resultMessage('frontier_unresolved')); return; }
        let reader: HistoricalBarReader;
        try { reader = await openReader(); }
        catch { converge(session, resultMessage('frontier_unresolved')); return; }
        if (!isCurrent()) { abandon(); return; }
        const scan = await scanProtectiveOrdersForward(reader, {
          session, previousCursorUtcMs: session.conditionalOrderFrontierUtcMs,
          targetCursorUtcMs: cursorUtcMs,
        });
        if (!isCurrent()) { abandon(); return; }
        if (scan.kind === 'failed') { converge(session, resultMessage('frontier_unresolved')); return; }
        if (scan.kind === 'first_trigger') {
          const commit = await commitProtectiveTrigger(
            session, scan, open, protection.map((order) => order.protectiveOrderId),
            { displayTimeframe: progress.displayTimeframe, speed: progress.speed }, isCurrent,
          );
          if (commit.kind === 'committed') {
            converge(commit.session, 'Protection triggered before cancellation; no cancellation was recorded.');
          } else if (commit.kind === 'reclassify') await reclassify(commit.session, attempt + 1);
          else if (!isCurrent()) abandon(); else setPending(false);
          return;
        }
        const advanced = await repository.advanceConditionalOrderFrontier(sessionId, session.revision, cursorUtcMs);
        if (!isCurrent()) { abandon(); return; }
        if (!advanced.ok) {
          if (advanced.code !== 'stale_revision' && advanced.code !== 'outcome_unknown'
            && advanced.code !== 'invalid_session') { setPending(false); hardFail(advanced.code); return; }
          const fresh = await refresh(); if (fresh !== null) await reclassify(fresh, attempt + 1);
          return;
        }
        mutationTail.current = Promise.resolve(true);
        await reclassify(advanced.value, attempt + 1); return;
      }
      const cancellation: ProtectiveOrderCancellation = {
        protectiveOrderId: intendedProtectiveOrderId, tradeId: created.tradeId,
      };
      const operation = repository.cancelProtectiveOrder(
        sessionId, session.revision, cancellation, progress, updatedAt,
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) { abandon(); return; }
      if (result.ok) {
        const outcome = result.value.protectionEvents.find((event) => event.kind !== 'CREATED'
          && event.protectiveOrderId === intendedProtectiveOrderId);
        if (outcome?.kind === 'CANCELLED') { settle(result.value); return; }
        if (outcome?.kind === 'FILLED') {
          converge(result.value, 'Protection triggered before cancellation; no cancellation was recorded.'); return;
        }
        setPending(false); hardFail('verification_failed'); return;
      }
      const reclassifiable = result.code === 'stale_revision' || result.code === 'outcome_unknown'
        || result.code === 'frontier_unresolved' || result.code === 'invalid_protection';
      if (!reclassifiable) { setPending(false); hardFail(result.code); return; }
      const fresh = await refresh(); if (fresh !== null) await reclassify(fresh, attempt + 1);
    }

    const priorOk = await mutationTail.current;
    if (!isCurrent()) { abandon(); return; }
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
    const fresh = await refresh();
    if (fresh !== null) await reclassify(fresh, 0);
  }, [adopt, commitProtectiveTrigger, hardFail, pending, projection, repository, runtime, safetyBlocked, snapshot]);

  /** Atomically replace one exact protective identity after trigger arbitration. */
  const replaceProtectiveOrderPrice = useCallback(async (
    intendedProtectiveOrderId: string, candidatePrice: number,
  ): Promise<void> => {
    const sessionAtRelease = activeRef.current;
    if (sessionAtRelease === null || !canEditProtectiveOrderPrice(
      { pending, safetyBlocked, activeSession: sessionAtRelease, projection },
      snapshot, intendedProtectiveOrderId,
    )) return;
    const capture = runtime.beginProtectiveOrderCommand(sessionAtRelease.series);
    if (!capture.ok) { setError(`Protective order unavailable: ${capture.reason}.`); return; }
    const progress = { ...capture.progress };
    const editCursorUtcMs = progress.cursorUtcMs;
    const sessionId = sessionAtRelease.sessionId;
    const capturedSeries = { ...sessionAtRelease.series };
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    const abandon = () => {
      if (generation !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const settle = (session: BacktestSession) => {
      adopt(session); setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const converge = (session: BacktestSession, message: string | null) => {
      adopt(session); setPending(false); setError(message);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const refresh = async (): Promise<BacktestSession | null> => {
      const listed = await repository.listSessions();
      if (!isCurrent()) { abandon(); return null; }
      if (!listed.ok) { setPending(false); hardFail(listed.code); return null; }
      sessionsRef.current = listed.value; setSessions(listed.value);
      mutationTail.current = Promise.resolve(true);
      const found = listed.value.find((item) => item.sessionId === sessionId);
      if (found === undefined) { setPending(false); hardFail('not_found'); return null; }
      return found;
    };
    const priorOk = await mutationTail.current;
    if (!isCurrent()) { abandon(); return; }
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
    const initial = await refresh();
    if (initial === null) return;
    const runtimeAtMint = runtime.getSnapshot();
    if (!sameSessionSeries(initial.series, capturedSeries)
      || !sameSessionSeries(initial.series, runtimeAtMint.series)
      || runtimeAtMint.nowUtcMs !== editCursorUtcMs
      || initial.status !== 'active') {
      converge(initial, 'Replay authority changed; the protective order was not changed.'); return;
    }
    const createdAtMint = initial.protectionEvents.find(
      (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
        && event.protectiveOrderId === intendedProtectiveOrderId,
    );
    const protectionAtMint = workingProtectiveOrders(initial.protectionEvents);
    const targetAtMint = protectionAtMint.find(
      (order) => order.protectiveOrderId === intendedProtectiveOrderId,
    );
    const openAtMint = projectBacktestSession(initial, Number.MAX_SAFE_INTEGER).openAggregate;
    const capturedReferencePrice = lastRevealedClose(runtimeAtMint.bars);
    const normalizedCandidate = roundPriceToTick(
      candidatePrice, getFuturesInstrument(initial.series.root).tickSize,
    );
    if (createdAtMint === undefined || targetAtMint === undefined || openAtMint === null
      || createdAtMint.tradeId !== openAtMint.tradeId || capturedReferencePrice === null
      || normalizedCandidate === null || normalizedCandidate !== candidatePrice) {
      converge(initial, 'The intended protective leg is no longer editable; nothing was changed.'); return;
    }
    const frozenReferencePrice: number = capturedReferencePrice;
    // Same-price is decided from freshly read exact P1 before P2 exists.
    if (candidatePrice === createdAtMint.price) { converge(initial, null); return; }
    const referenceValid = openAtMint.side === 'long'
      ? (createdAtMint.type === 'stop_loss'
        ? candidatePrice < capturedReferencePrice : candidatePrice > capturedReferencePrice)
      : (createdAtMint.type === 'stop_loss'
        ? candidatePrice > capturedReferencePrice : candidatePrice < capturedReferencePrice);
    const siblingsAtMint = protectionAtMint.filter(
      (order) => order.protectiveOrderId !== intendedProtectiveOrderId,
    );
    const siblingValid = siblingsAtMint.length <= 1 && (siblingsAtMint[0] === undefined
      || (openAtMint.side === 'long'
        ? (createdAtMint.type === 'stop_loss'
          ? candidatePrice < siblingsAtMint[0].price : siblingsAtMint[0].price < candidatePrice)
        : (createdAtMint.type === 'stop_loss'
          ? siblingsAtMint[0].price < candidatePrice : candidatePrice < siblingsAtMint[0].price)));
    if (!referenceValid || !siblingValid) {
      converge(initial, 'The proposed protective price is invalid; nothing was changed.'); return;
    }
    // P2 is minted exactly once, only after every fresh precondition above.
    const newProtectiveOrderId = crypto.randomUUID();
    const replacement: ProtectiveOrderReplacement = {
      protectiveOrderId: intendedProtectiveOrderId, newProtectiveOrderId,
      price: candidatePrice, capturedReferencePrice: frozenReferencePrice,
    };

    const classifyOurReplacement = (session: BacktestSession): 'absent' | 'landed' | 'collision' => {
      const p2Index = session.protectionEvents.findIndex(
        (event) => event.kind === 'CREATED' && event.protectiveOrderId === newProtectiveOrderId,
      );
      if (p2Index < 0) return session.protectionEvents.some(
        (event) => event.protectiveOrderId === newProtectiveOrderId,
      ) ? 'collision' : 'absent';
      const recreated = session.protectionEvents[p2Index];
      const cancelled = p2Index > 0 ? session.protectionEvents[p2Index - 1] : undefined;
      const exact = recreated.kind === 'CREATED'
        && recreated.tradeId === createdAtMint.tradeId
        && recreated.type === createdAtMint.type
        && recreated.eventUtcMs === editCursorUtcMs
        && recreated.price === candidatePrice
        && recreated.capturedReferencePrice === frozenReferencePrice
        && cancelled?.kind === 'CANCELLED'
        && cancelled.protectiveOrderId === intendedProtectiveOrderId
        && cancelled.eventUtcMs === editCursorUtcMs;
      return exact ? 'landed' : 'collision';
    };

    async function reclassify(session: BacktestSession, attempt: number): Promise<void> {
      if (!isCurrent()) { abandon(); return; }
      if (attempt > 2) { converge(session, resultMessage('frontier_unresolved')); return; }
      const runtimeNow = runtime.getSnapshot();
      if (!sameSessionSeries(session.series, capturedSeries)
        || !sameSessionSeries(session.series, runtimeNow.series)
        || runtimeNow.nowUtcMs !== editCursorUtcMs
        || lastRevealedClose(runtimeNow.bars) !== frozenReferencePrice) {
        converge(session, 'Replay authority changed; the protective order was not changed.'); return;
      }
      const ours = classifyOurReplacement(session);
      if (ours === 'landed') { settle(session); return; }
      if (ours === 'collision') { setPending(false); hardFail('id_collision'); return; }
      if (session.status !== 'active') {
        converge(session, 'The Replay session is no longer active; nothing was changed.'); return;
      }
      const created = session.protectionEvents.find(
        (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
          && event.protectiveOrderId === intendedProtectiveOrderId,
      );
      const terminal = session.protectionEvents.find(
        (event) => event.kind !== 'CREATED' && event.protectiveOrderId === intendedProtectiveOrderId,
      );
      const open = projectBacktestSession(session, Number.MAX_SAFE_INTEGER).openAggregate;
      const protection = workingProtectiveOrders(session.protectionEvents);
      const target = protection.find(
        (order) => order.protectiveOrderId === intendedProtectiveOrderId,
      );
      if (created === undefined || terminal !== undefined || open === null
        || created.tradeId !== open.tradeId
        || target === undefined) {
        converge(session, terminal?.kind === 'FILLED'
          ? 'The intended protective leg triggered; no replacement was recorded.'
          : 'The intended protective leg is stale; no replacement was recorded.');
        return;
      }
      const referenceStillValid = open.side === 'long'
        ? (created.type === 'stop_loss'
          ? candidatePrice < frozenReferencePrice : candidatePrice > frozenReferencePrice)
        : (created.type === 'stop_loss'
          ? candidatePrice > frozenReferencePrice : candidatePrice < frozenReferencePrice);
      const siblings = protection.filter(
        (order) => order.protectiveOrderId !== intendedProtectiveOrderId,
      );
      const siblingStillValid = siblings.length <= 1 && (siblings[0] === undefined
        || (open.side === 'long'
          ? (created.type === 'stop_loss'
            ? candidatePrice < siblings[0].price : siblings[0].price < candidatePrice)
          : (created.type === 'stop_loss'
            ? siblings[0].price < candidatePrice : candidatePrice < siblings[0].price)));
      if (!referenceStillValid || !siblingStillValid) {
        converge(session, 'Fresh protective authority rejects the proposed price; nothing was changed.');
        return;
      }
      if (editCursorUtcMs < session.conditionalOrderFrontierUtcMs) {
        converge(session, resultMessage('behind_frontier')); return;
      }
      if (editCursorUtcMs > session.conditionalOrderFrontierUtcMs) {
        const openReader = openReaderRef.current;
        if (openReader === null) { converge(session, resultMessage('frontier_unresolved')); return; }
        let reader: HistoricalBarReader;
        try { reader = await openReader(); }
        catch { converge(session, resultMessage('frontier_unresolved')); return; }
        if (!isCurrent()) { abandon(); return; }
        // P2 is not durable and therefore cannot participate in this OLD-set scan.
        const scan = await scanProtectiveOrdersForward(reader, {
          session, previousCursorUtcMs: session.conditionalOrderFrontierUtcMs,
          targetCursorUtcMs: editCursorUtcMs,
        });
        if (!isCurrent()) { abandon(); return; }
        if (scan.kind === 'failed') { converge(session, resultMessage('frontier_unresolved')); return; }
        if (scan.kind === 'first_trigger') {
          const commit = await commitProtectiveTrigger(
            session, scan, open, protection.map((order) => order.protectiveOrderId),
            { displayTimeframe: progress.displayTimeframe, speed: progress.speed }, isCurrent,
          );
          if (commit.kind === 'committed') {
            converge(commit.session, 'Protection triggered before replacement; no replacement was recorded.');
          } else if (commit.kind === 'reclassify') await reclassify(commit.session, attempt + 1);
          else if (!isCurrent()) abandon(); else setPending(false);
          return;
        }
        const advanced = await repository.advanceConditionalOrderFrontier(
          sessionId, session.revision, editCursorUtcMs,
        );
        if (!isCurrent()) { abandon(); return; }
        if (!advanced.ok) {
          if (advanced.code !== 'stale_revision' && advanced.code !== 'outcome_unknown'
            && advanced.code !== 'invalid_session') { setPending(false); hardFail(advanced.code); return; }
          const fresh = await refresh(); if (fresh !== null) await reclassify(fresh, attempt + 1);
          return;
        }
        mutationTail.current = Promise.resolve(true);
        await reclassify(advanced.value, attempt + 1); return;
      }
      const operation = repository.replaceProtectiveOrder(
        sessionId, session.revision, replacement, progress, new Date().toISOString(),
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) { abandon(); return; }
      if (result.ok) { settle(result.value); return; }
      if (result.code === 'id_collision') { setPending(false); hardFail(result.code); return; }
      const reclassifiable = result.code === 'stale_revision' || result.code === 'outcome_unknown'
        || result.code === 'frontier_unresolved' || result.code === 'behind_frontier'
        || result.code === 'invalid_protection';
      if (!reclassifiable) { setPending(false); hardFail(result.code); return; }
      const fresh = await refresh(); if (fresh !== null) await reclassify(fresh, attempt + 1);
    }

    await reclassify(initial, 0);
  }, [adopt, commitProtectiveTrigger, hardFail, pending, projection, repository, runtime, safetyBlocked, snapshot]);

  /**
   * B2e-e — CHANGE the working pending order's PRICE.
   *
   * ── WHY IT IS AN ATOMIC REPLACEMENT, NOT AN EDIT ───────────────
   * There is no mutable order status and no MODIFY event to append: a price
   * change is expressed as CANCELLED O1 + CREATED O2 at the SAME instant, in one
   * repository command, under one lock, with one verified write and exactly one
   * revision bump. The controller never issues a cancel followed by a place —
   * that would burn two revisions and leave a window in which the session holds
   * no working order at all.
   *
   * ── ONE O2 IDENTITY, MINTED ONCE ───────────────────────────────
   * `newOrderId` is minted once, before the first attempt, and is reused verbatim
   * by every certification round, reclassification and bounded retry. That is
   * what makes an ambiguous write recoverable: `replacePendingOrder` decides
   * exact-pair recovery BEFORE both frontier guards and the revision check, so
   * re-issuing the identical command either recognizes the pair that landed or
   * performs the one that did not. A fresh id would create a SECOND order.
   *
   * ── FROZEN TARGET IDENTITY ─────────────────────────────────────
   * `orderId` is the durable working order captured before the command began and
   * stays this operation's semantic target for its whole lifetime. If another tab
   * fills, cancels or replaces O1 — even if it places a replacement O3 that is
   * now the working order — fresh durable truth wins and is adopted, and this
   * command never touches O3 on O1's behalf.
   *
   * ── WHERE E IS RELATIVE TO F ───────────────────────────────────
   *   E < F    soft `behind_frontier`: no write, no rebase, no backward
   *            certification, and deliberately no safety block on a healthy session
   *   E === F  the transform's only legal state; replace directly
   *   E > F    CERTIFY `(F, E]` first, then re-decide everything. A trigger found
   *            at `T <= E` means the FILL wins and no replacement is ever written
   */
  const replacePendingOrderPrice = useCallback(async (
    intendedOrderId: string, candidatePrice: number,
  ): Promise<void> => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null) return;
    if (!canEditPendingOrderPrice(
      {
        pending, safetyBlocked, activeSession: sessionAtClick,
        projection: projectBacktestSession(sessionAtClick, snapshot.nowUtcMs),
      },
      snapshot,
    )) return;
    const orderAtClick = durableWorkingPendingOrder(sessionAtClick);
    // The caller names the order it drew; if that is not the durable working one
    // there is nothing to edit, and nothing is ever substituted in its place.
    if (orderAtClick === null || orderAtClick.orderId !== intendedOrderId) return;
    /*
     * SAME-PRICE NO-OP. No canonical command is acquired, no O2 uuid is minted,
     * no repository write is attempted, no revision is burned and no error is
     * shown — a drop back onto the line the user picked up simply did nothing.
     * The domain and the repository stay defensive about it anyway.
     */
    if (candidatePrice === orderAtClick.price) return;
    const capture = runtime.beginExecutionCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Pending order unavailable: ${capture.reason}.`); return; }
    // E — the frozen semantic edit cursor. Certification targets exactly this
    // value, and BOTH canonical events carry exactly this instant.
    const progress = { ...capture.progress };
    const editCursorUtcMs = progress.cursorUtcMs;
    const capturedReferencePrice = capture.fill.price;
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const generation = ownerGeneration.current;
    const selection = selectionAuthority.current;
    const capturedSeries = sessionAtClick.series;
    const sessionId = sessionAtClick.sessionId;
    const orderId = orderAtClick.orderId;
    const newOrderId = crypto.randomUUID();
    const replacement: PendingOrderReplacement = {
      orderId, newOrderId, price: candidatePrice, capturedReferencePrice,
    };
    const isCurrent = () => generation === ownerGeneration.current
      && selection === selectionAuthority.current
      && activeRef.current?.sessionId === sessionId;
    const abandon = () => {
      if (generation !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause();
    };
    const converge = (session: BacktestSession, message: string) => {
      adopt(session); setPending(false); setError(message);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };
    /** Our own replacement is durable. Adopt it, say nothing, stay paused. */
    const settle = (session: BacktestSession) => {
      adopt(session); setPending(false);
      runtime.releaseCanonicalCommand(); runtime.pause();
    };
    /** Fresh durable truth, or null once this command has already failed closed. */
    const refresh = async (): Promise<BacktestSession | null> => {
      const listed = await repository.listSessions();
      if (!isCurrent()) { abandon(); return null; }
      if (!listed.ok) { setPending(false); hardFail(listed.code); return null; }
      sessionsRef.current = listed.value; setSessions(listed.value);
      const found = listed.value.find((item) => item.sessionId === sessionId);
      if (found === undefined) { setPending(false); hardFail('not_found'); return null; }
      return found;
    };
    /**
     * What fresh durable history says about OUR O2 uuid. Three answers, no
     * fourth, and the middle one is a HARD FAILURE.
     *
     *   'absent'     our uuid is nowhere in the fresh history. That says nothing
     *                at all about O1, which the classification below decides.
     *   'landed'     the exact five-part pair is durable: O1 CANCELLED at E, O2
     *                CREATED at E, at the candidate price, carrying O1's own
     *                stored type and quantity.
     *   'collision'  our uuid EXISTS under terms we never commanded.
     *
     * ── WHY A DIVERGENT O2 IS NOT A RACE ───────────────────────────
     * The uuid was minted by this command and by nothing else, so its presence
     * is not evidence about another writer — it is evidence about US. A stored
     * O2 at a different price, at a different instant, under a different type
     * or quantity, or without O1's CANCELLED beside it, means durable history
     * carries our identity attached to semantics we did not author. That is
     * damage, and it takes the same 'id_collision' hard-failure policy the
     * repository applies. It is emphatically NOT remote convergence, NOT "a
     * different order is working now", and NOT an ordinary contended write:
     * the soft branches below exist for OTHER orders, and adopting one here
     * would publish a session whose O2 this edit never produced.
     *
     * The exactness test is the SAME five-part predicate the repository
     * applies, restated over a session the controller read for its own reasons.
     * Nothing else is evidence: not the revision, not `updatedAt`, not the
     * working set, not the frontier. O2 having SINCE been filled or cancelled
     * is later history and is deliberately not consulted — it cannot unmake the
     * pair that landed.
     */
    const classifyOurReplacement = (session: BacktestSession): 'absent' | 'landed' | 'collision' => {
      const recreated = session.orderEvents.find(
        (event): event is PendingOrderCreatedEvent => event.kind === 'created' && event.orderId === newOrderId);
      if (recreated === undefined) return 'absent';
      const created = session.orderEvents.find(
        (event): event is PendingOrderCreatedEvent => event.kind === 'created' && event.orderId === orderId);
      if (created === undefined) return 'collision';
      const terminal = session.orderEvents.find((event) => event.kind !== 'created' && event.orderId === orderId);
      const exact = terminal !== undefined && terminal.kind === 'cancelled'
        && terminal.eventUtcMs === editCursorUtcMs
        && recreated.eventUtcMs === editCursorUtcMs
        && recreated.price === candidatePrice
        && recreated.type === created.type
        && recreated.quantity === created.quantity;
      return exact ? 'landed' : 'collision';
    };

    /**
     * The ONE semantic classification, re-entered after EVERY frontier result,
     * fill outcome and contended write. A satisfied frontier postcondition
     * proves the frontier and nothing else, so nothing below is ever decided
     * from a revision, a code or a frontier alone.
     */
    async function reclassify(session: BacktestSession, attempt: number): Promise<void> {
      if (!isCurrent()) { abandon(); return; }
      if (attempt > 2) { converge(session, resultMessage('frontier_unresolved')); return; }
      /*
       * SERIES BEFORE ANY STATUS OR REPLACEMENT READING.
       *
       * Authority is established outside-in: owner generation, selection
       * authority and the captured session identity in `isCurrent`, and then
       * the CONTRACT, here. Only a session that still belongs to the captured
       * series may have its bytes read for meaning at all. A fresh session on a
       * different series could still satisfy the replacement pair byte for
       * byte, and declaring our replacement landed from it would publish a
       * contract this command never commanded. Series invalidation wins,
       * adopts fresh durable truth, says so, and stays paused.
       */
      if (!sameSessionSeries(session.series, capturedSeries)
        || !sameSessionSeries(session.series, runtime.getSnapshot().series)) {
        converge(session, 'The Replay contract changed; the pending order was not changed.'); return;
      }
      // OUR OWN UUID outranks every classification below it, exactly as the
      // repository's recovery probe outranks its own guards: a write that landed
      // and reported 'outcome_unknown' has already moved the revision, may have
      // moved the frontier, and may have left O2 itself terminal since. A
      // DIVERGENT O2 under that same uuid is damage, never a soft outcome.
      const ours = classifyOurReplacement(session);
      if (ours === 'landed') { settle(session); return; }
      if (ours === 'collision') { setPending(false); hardFail('id_collision'); return; }
      if (session.status !== 'active') {
        converge(session, 'The Replay session is no longer active; the pending order was not changed.'); return;
      }
      const working = workingPendingOrders(session);
      if (working.length > 1) { setPending(false); hardFail('corrupt'); return; }
      if (working.length === 0) {
        converge(session, 'The pending order is no longer working; the saved state was reloaded.'); return;
      }
      // NO SILENT TARGET SUBSTITUTION. A replacement O3 another tab placed after
      // terminalizing O1 is durable truth to ADOPT and render — never something
      // this edit may re-price on O1's behalf.
      if (working[0].orderId !== orderId) {
        converge(session, 'A different pending order is now working; nothing was changed.'); return;
      }
      // Behind certified history, and the frontier only ever moves forward, so
      // no certification can rescue this. Adopt, say so, stay paused; never
      // rebase E, never certify backwards, and never block a healthy session.
      if (editCursorUtcMs < session.conditionalOrderFrontierUtcMs) {
        converge(session, resultMessage('behind_frontier')); return;
      }
      if (editCursorUtcMs === session.conditionalOrderFrontierUtcMs) {
        if (!isPendingOrderPriceSemanticallyValid(
          working[0].type, candidatePrice, capturedReferencePrice)) {
          converge(session, resultMessage('invalid_order')); return;
        }
        await replaceDirect(session, attempt); return;
      }
      await certifyThenReplace(session, working[0], attempt);
    }

    /**
     * `E > F`. Certify `(F, E]` before replacing anything.
     *
     * `findLatestCanonicalClose` is deliberately NOT used to elide this step:
     * the transform's precondition is literally `E === F`, so even an interval
     * holding no canonical close still requires F to be advanced through E
     * before a direct replacement can be accepted. Eliding the write would
     * simply produce 'frontier_unresolved'.
     */
    async function certifyThenReplace(
      session: BacktestSession, order: ProjectedPendingOrder, attempt: number,
    ): Promise<void> {
      const openReader = openReaderRef.current;
      if (openReader === null) { converge(session, resultMessage('frontier_unresolved')); return; }
      let reader: HistoricalBarReader;
      try { reader = await openReader(); }
      catch { converge(session, resultMessage('frontier_unresolved')); return; }
      if (!isCurrent()) { abandon(); return; }
      const scan = await scanPendingOrderForward(reader, {
        series: session.series, order,
        // The DURABLE frontier is the floor, never this controller's in-memory
        // watermark: that watermark can sit above F and would silently skip
        // `(F, scannedThrough]`.
        previousCursorUtcMs: session.conditionalOrderFrontierUtcMs,
        targetCursorUtcMs: editCursorUtcMs,
      });
      if (!isCurrent()) { abandon(); return; }
      // A partial or failed scan is never degraded into "nothing triggered".
      if (scan.kind === 'failed') { converge(session, resultMessage('frontier_unresolved')); return; }
      if (scan.kind === 'first_trigger') {
        const commit = await commitPendingFill(
          session, order.orderId, scan.bar,
          { displayTimeframe: progress.displayTimeframe, speed: progress.speed }, isCurrent,
        );
        if (commit.kind === 'abandoned') {
          if (!isCurrent()) abandon(); else setPending(false);
          return;
        }
        if (commit.kind === 'reclassify') { await reclassify(commit.session, attempt + 1); return; }
        forgetScannedThrough(scannedThrough.current, sessionId, order.orderId);
        // FILL WINS, exactly as it does for a certified cancel. No replacement
        // O2 is created, no CANCELLED is appended by this edit, the runtime is
        // NOT rewound to the trigger instant, and the command ends paused.
        converge(commit.session,
          'The pending order had already filled before the new price; the fill was applied and no price change was recorded.');
        return;
      }
      if (!isPendingOrderPriceSemanticallyValid(
        order.type, candidatePrice, capturedReferencePrice)) {
        converge(session, resultMessage('invalid_order')); return;
      }
      recordScannedThrough(scannedThrough.current, sessionId, order.orderId, editCursorUtcMs);
      const advanced = await repository.advanceConditionalOrderFrontier(
        session.sessionId, session.revision, editCursorUtcMs,
      );
      if (!isCurrent()) { abandon(); return; }
      if (!advanced.ok) {
        const reclassifiable = advanced.code === 'stale_revision'
          || advanced.code === 'outcome_unknown' || advanced.code === 'invalid_session';
        if (!reclassifiable) { setPending(false); hardFail(advanced.code); return; }
        const refreshed = await refresh();
        if (refreshed === null) return;
        await reclassify(refreshed, attempt + 1); return;
      }
      // UNCONDITIONAL reclassification — including the idempotent `F >= E` path,
      // which proves the frontier and nothing about the rest of the session.
      await reclassify(advanced.value, attempt + 1);
    }

    /**
     * `E === F` is proven; issue the ONE atomic replacement.
     *
     * ── WHY THERE IS NO REVISION-ONLY RETRY HERE ───────────────────
     * A contended or ambiguous outcome proves that SOMETHING moved and nothing
     * whatsoever about WHAT. Copying the newer revision and reissuing would be a
     * destructive command driven by revision replacement alone. Every failure
     * that is not damage re-enters `reclassify` from FRESH durable state, which
     * re-derives authority, session identity, series, status, our own landed
     * pair, the full-history working set, the frontier and — through `orderId`,
     * frozen for this operation's whole lifetime — O1's own terminal truth. Only
     * a proof that the SAME O1 is still working leads back here, and the retry
     * carries the SAME O2 uuid.
     */
    async function replaceDirect(session: BacktestSession, attempt: number): Promise<void> {
      const operation = repository.replacePendingOrder(
        sessionId, session.revision, replacement, progress, new Date().toISOString(),
      );
      mutationTail.current = operation.then((result) => result.ok, () => false);
      const result = await operation;
      if (!isCurrent()) { abandon(); return; }
      // Including the idempotent recovery of a pair that had already landed.
      if (result.ok) { settle(result.value); return; }
      // 'invalid_order' means another writer terminalized O1, the two frontier
      // codes mean F moved under our feet, and the last two are contention and
      // ambiguity. All five are RECLASSIFIABLE races, and none of them is
      // evidence about the intended order. 'id_collision' is deliberately absent:
      // our own uuid under terms we did not command is damage, not a race.
      const reclassifiable = result.code === 'invalid_order' || result.code === 'behind_frontier'
        || result.code === 'frontier_unresolved' || result.code === 'stale_revision'
        || result.code === 'outcome_unknown';
      if (!reclassifiable) { setPending(false); hardFail(result.code); return; }
      const refreshed = await refresh();
      if (refreshed === null) return;
      await reclassify(refreshed, attempt + 1);
    }

    const priorOk = await mutationTail.current;
    if (!isCurrent()) { abandon(); return; }
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
    const fresh = await refresh();
    if (fresh === null) return;
    await reclassify(fresh, 0);
  }, [adopt, commitPendingFill, hardFail, pending, repository, runtime, safetyBlocked, snapshot]);

  const complete = useCallback(async () => {
    const sessionAtClick = activeRef.current;
    if (sessionAtClick === null || sessionAtClick.status !== 'active' || pending || safetyBlocked) return;
    const projected = projectBacktestSession(sessionAtClick, snapshot.nowUtcMs);
    // Flat is decided by the aggregate: a partial Exit still leaves it open.
    if (projected.rewound || projected.openAggregate !== null || !sameSessionSeries(sessionAtClick.series, snapshot.series)) return;
    // B2e-d — `completeSession` refuses a session holding a working order and
    // reports 'invalid_session', which would safety-block. Same reasoning as the
    // Entry gate above: withhold the command, keep the session usable.
    if (isPendingOrderBlockingMarketAction(sessionAtClick)) {
      setError('Cancel the working pending order before completing the session.');
      return;
    }
    const capture = runtime.beginCompletionCommand(sessionAtClick.series);
    if (!capture.ok) { setError(`Completion unavailable: ${capture.reason}.`); return; }
    cancelPendingCheckpoint(); setPending(true); setError(null);
    const commandGeneration = ownerGeneration.current;
    const commandSelection = selectionAuthority.current;
    const commandSessionId = sessionAtClick.sessionId;
    const isCurrent = () => commandGeneration === ownerGeneration.current
      && commandSelection === selectionAuthority.current
      && activeRef.current?.sessionId === commandSessionId;
    const priorOk = await mutationTail.current;
    if (commandGeneration !== ownerGeneration.current) return;
    if (!priorOk) { setPending(false); hardFail('write_failed'); return; }
    /*
     * B2e-d remediation — the SAME durable-authority principle as the Entry
     * paths. `completeSession` refuses a session holding a working order and
     * reports 'invalid_session', so deciding on this tab's own `activeRef`
     * would safety-block a healthy session the moment another tab placed an
     * order. The command capture is already frozen; only the state it is
     * reconciled against is read afresh.
     */
    const listed = await repository.listSessions();
    if (!isCurrent()) {
      if (commandGeneration !== ownerGeneration.current) return;
      setPending(false); runtime.releaseCanonicalCommand(); runtime.pause(); return;
    }
    if (!listed.ok) { setPending(false); hardFail(listed.code); return; }
    const latest = listed.value.find((item) => item.sessionId === commandSessionId);
    if (latest === undefined) { setPending(false); hardFail('not_found'); return; }
    // Durable truth is published whatever this command goes on to decide.
    adopt(latest);
    if (!sameSessionSeries(latest.series, sessionAtClick.series)) {
      setPending(false); setError('The Replay contract changed; the session was not completed.');
      runtime.releaseCanonicalCommand(); runtime.pause(); return;
    }
    if (projectBacktestSession(latest, Number.MAX_SAFE_INTEGER).openAggregate !== null) {
      setPending(false); hardFail('invalid_session'); return;
    }
    // FULL-HISTORY ownership, re-asked against fresh durable state. Soft, for
    // the same reason the click-time gate is: adopt, say so, release, stay
    // paused, and never reach `completeSession` at all.
    if (isPendingOrderBlockingMarketAction(latest)) {
      setPending(false); setError('Cancel the working pending order before completing the session.');
      runtime.releaseCanonicalCommand(); runtime.pause(); return;
    }
    const operation = repository.completeSession(latest.sessionId, latest.revision, capture.progress, new Date().toISOString());
    mutationTail.current = operation.then((result) => result.ok, () => false);
    const result = await operation;
    if (commandGeneration !== ownerGeneration.current) return;
    if (result.ok) {
      setPending(false);
      adopt(result.value); runtime.releaseCanonicalCommand(); runtime.pause(); return;
    }
    /*
     * B2e-d — the POST-READ / PRE-WRITE remainder, exactly as the Entry paths.
     *
     * `completeSession` checks the revision BEFORE its own transform, so a
     * pending order another tab created after the read above is reported as
     * 'stale_revision' and never as the 'invalid_session' the reconciliation
     * above was written to pre-empt. ONE fresh durable read resolves which it
     * actually is, and the outcome is chosen from semantics alone.
     *
     *   working order now owns the boundary  soft, adopt, release, paused
     *   already completed by another writer   soft, adopt, release, paused
     *   anything else                         the fail-safe it has always been
     *
     * The already-completed case converges because the controller ALREADY
     * treats a competing completion as an ordinary race everywhere else it can
     * observe one — `reclassify` in cancel, `classifyForward` and the
     * 'invalid_session' reclassification in `certifyThrough` — and because the
     * durable state it converges on IS the outcome this command asked for.
     *
     * Completion is NOT retried. A 'stale_revision' proves only that something
     * moved, `completeSession` carries no idempotent recovery branch to replay
     * into, and a bounded reissue against a fresh revision would be a terminal
     * write driven by revision replacement rather than by proof, so the existing
     * fail-safe is retained for every outcome the two soft cases do not cover.
     */
    if (result.code === 'stale_revision') {
      const relisted = await repository.listSessions();
      if (!isCurrent()) {
        if (commandGeneration !== ownerGeneration.current) return;
        setPending(false); runtime.releaseCanonicalCommand(); runtime.pause(); return;
      }
      if (!relisted.ok) { setPending(false); hardFail(relisted.code); return; }
      const refreshed = relisted.value.find((item) => item.sessionId === commandSessionId);
      if (refreshed === undefined) { setPending(false); hardFail('not_found'); return; }
      if (sameSessionSeries(refreshed.series, sessionAtClick.series)) {
        if (refreshed.status === 'active' && isPendingOrderBlockingMarketAction(refreshed)) {
          adopt(refreshed); setPending(false);
          setError('Cancel the working pending order before completing the session.');
          runtime.releaseCanonicalCommand(); runtime.pause(); return;
        }
        if (refreshed.status === 'completed') {
          adopt(refreshed); setPending(false);
          setError('The Replay session was already completed in another tab; the saved state was reloaded.');
          runtime.releaseCanonicalCommand(); runtime.pause(); return;
        }
      }
    }
    setPending(false);
    hardFail(result.code, { kind: 'completion' });
  }, [adopt, hardFail, pending, repository, runtime, safetyBlocked, snapshot]);

  const recover = useCallback(async () => {
    // A forward resolution owns the runtime while its barrier is held; resetting
    // the mutation tail underneath it would let a later write bypass the very
    // ordering the callback is relying on.
    //
    // Narrowed to that ONE barrier deliberately. Recovery is the released path
    // that RELEASES a stranded manual `'action'`/`'completion'` barrier, so
    // rejecting on any held barrier would make an unknown execution outcome
    // permanently unrecoverable. `'pending_fill'` is exactly the barrier
    // `releaseCanonicalCommand` already refuses to clear.
    if (runtime.getSnapshot().canonicalBarrier === 'pending_fill') return;
    const generation = ownerGeneration.current;
    const result = await repository.listSessions();
    if (generation !== ownerGeneration.current) return;
    if (!result.ok) { hardFail(result.code, recovery.current); return; }
    sessionsRef.current = result.value; setSessions(result.value);
    const previous = activeRef.current;
    const fresh = previous === null ? null : result.value.find((item) => item.sessionId === previous.sessionId) ?? null;
    const pendingRecovery = recovery.current;
    if (fresh !== null && pendingRecovery?.kind === 'action' && pendingRecovery.action !== undefined) {
      if (resolvePendingActionRecovery(fresh, pendingRecovery.action) === 'collision') {
        hardFail('id_collision', pendingRecovery); return;
      }
    }
    if (fresh !== null) { adopt(fresh); runtime.setSessionSeriesLock(fresh.series); }
    else { activeRef.current = null; setActiveSession(null); }
    // The refreshed session IS the answer for an ambiguous pending fill: a write
    // that landed is visible as a FILLED event and its linked Entry, and one that
    // did not leaves the order working for a later deterministic rescan.
    recovery.current = null; pendingFillRecovery.current = null; setSafetyBlocked(false); setError(null);
    runtime.setSessionSafetyBlock(false); runtime.releaseCanonicalCommand(); runtime.pause();
    mutationTail.current = Promise.resolve(true);
  }, [adopt, hardFail, repository, runtime]);

  return { sessions, activeSession, projection, hydrated, pending, safetyBlocked, error,
    createCurrentSession, selectSession, leaveSession, enter, enterWithProtection, exit, complete,
    placePendingOrder, cancelPendingOrder, replacePendingOrderPrice,
    createProtectiveOrder, cancelProtectiveOrder, replaceProtectiveOrderPrice, recover };
}
