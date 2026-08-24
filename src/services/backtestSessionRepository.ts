import type { UserStorageScope } from './storageNamespace.js';
import {
  appendBacktestAction, appendPendingOrderCancelled, appendPendingOrderCreated, canonicalActionEqual,
  isUuid, projectBacktestSession, upgradeLegacyBacktestSession, validateBacktestAction,
  validateBacktestSession, validateLegacyBacktestSessionV1, workingPendingOrders,
  type PendingOrderPlacement,
} from '@calculations/backtestSession.js';
import type { BacktestAction, BacktestSession, SessionProgress } from '@apptypes/backtestSession.js';

export const BACKTEST_SESSIONS_STORAGE_KEY = 'fxj_v4_backtest_sessions' as const;
/**
 * The `:v1` suffix is historical naming, NOT a schema version. It must stay
 * byte-identical forever: an old bundle and a new one have to contend on the
 * same lock over the same storage key, which is what lets a stale reader
 * discover a newer schema and fail closed instead of clobbering it.
 */
export const BACKTEST_SESSIONS_LOCK_NAME = 'trading-journal-ai-backtest-sessions:mutation:v1';
const BACKTEST_SESSIONS_ENVELOPE_VERSION = 2 as const;
const BACKTEST_SESSIONS_ENVELOPE_VERSION_V1 = 1 as const;
const ENVELOPE_KEYS = ['schemaVersion', 'ownerUserId', 'sessions'] as const;

/** Canonical in-memory envelope. Only v2 is ever written. */
interface BacktestSessionsEnvelope {
  schemaVersion: typeof BACKTEST_SESSIONS_ENVELOPE_VERSION;
  ownerUserId: string;
  sessions: Record<string, BacktestSession>;
}

export type BacktestRepositoryFailureCode =
  | 'not_found' | 'already_exists' | 'invalid_session' | 'invalid_action' | 'id_collision'
  | 'lock_unavailable' | 'corrupt' | 'unsupported_schema' | 'owner_mismatch'
  | 'stale_revision' | 'quota_exceeded' | 'read_failed' | 'write_failed'
  | 'verification_failed' | 'outcome_unknown';

export type BacktestRepositoryResult<T> = { ok: true; value: T; idempotent?: boolean }
  | { ok: false; code: BacktestRepositoryFailureCode; message: string };

/**
 * 'invalid_order' is the ONLY pending-order-specific code, and it is a normal
 * correctable rejection of a place or cancel command: reporting 'corrupt' or
 * 'invalid_session' for it would falsely imply damaged stored data. It widens
 * the released union rather than joining it, so the released result surface —
 * and every consumer that exhaustively maps it — stays byte-identical.
 */
export type BacktestPendingOrderFailureCode = BacktestRepositoryFailureCode | 'invalid_order';

export type BacktestPendingOrderResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestPendingOrderFailureCode; message: string };

export interface BacktestSessionRepository {
  listSessions(): Promise<BacktestRepositoryResult<BacktestSession[]>>;
  createSession(session: BacktestSession): Promise<BacktestRepositoryResult<BacktestSession>>;
  saveProgress(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>>;
  appendAction(sessionId: string, expectedRevision: number, action: BacktestAction, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>>;
  completeSession(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>>;
}

/**
 * The pending-order command surface. Declared apart from the released
 * `BacktestSessionRepository` port because nothing consumes it yet: no hook
 * method, runtime barrier or UI control exists in B2e-b2, and the released port
 * must keep exactly the five commands its consumers already implement.
 */
export interface BacktestPendingOrderCommands {
  placePendingOrder(sessionId: string, expectedRevision: number, order: PendingOrderPlacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingOrderResult>;
  cancelPendingOrder(sessionId: string, expectedRevision: number, orderId: string, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingOrderResult>;
}

export interface BacktestRepositoryDependencies {
  runExclusive?: <T>(name: string, task: () => Promise<T>) => Promise<T>;
}

function fail<T>(code: BacktestRepositoryFailureCode, message: string = code): BacktestRepositoryResult<T> {
  return { ok: false, code, message };
}

function failOrder(code: BacktestPendingOrderFailureCode, message: string = code): BacktestPendingOrderResult {
  return { ok: false, code, message };
}

function classifyWrite(error: unknown): BacktestRepositoryFailureCode {
  return error instanceof DOMException && (error.name === 'QuotaExceededError' || error.code === 22)
    ? 'quota_exceeded' : 'write_failed';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The version-dispatched decoder.
 *
 * Version is inspected BEFORE any version-specific exact-key check, so a future
 * schema whose key set differs is reported as unsupported rather than mistaken
 * for corruption. Within a KNOWN version the language is strict: malformed v1
 * and malformed v2 bytes are both corrupt, never repaired and never normalized.
 *
 * A valid v1 record is validated as v1 first and only then upgraded, in memory
 * alone — this function never writes. `requireV2` switches off the upgrade path
 * so a write can be verified against the bytes actually stored.
 */
function parseEnvelope(
  raw: string, ownerUserId: string, requireV2 = false,
): BacktestRepositoryResult<BacktestSessionsEnvelope> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return fail('corrupt', 'Stored Replay sessions are malformed.'); }
  if (!isRecord(value)) return fail('corrupt', 'Stored Replay sessions are malformed.');
  const version = value.schemaVersion;
  if (typeof version !== 'number' || !Number.isFinite(version)) return fail('corrupt', 'Stored Replay sessions are malformed.');
  if (version !== BACKTEST_SESSIONS_ENVELOPE_VERSION
    && !(version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V1 && !requireV2)) {
    return fail('unsupported_schema', 'Stored Replay sessions use an unsupported schema.');
  }
  const legacy = version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V1;
  const envelopeKeys = Object.keys(value);
  if (envelopeKeys.length !== ENVELOPE_KEYS.length
    || !envelopeKeys.every((key) => (ENVELOPE_KEYS as readonly string[]).includes(key))) return fail('corrupt');
  if (value.ownerUserId !== ownerUserId) return fail('owner_mismatch', 'Stored Replay sessions belong to another owner.');
  if (!isRecord(value.sessions)) return fail('corrupt');
  const sessions: Record<string, BacktestSession> = {};
  for (const [id, session] of Object.entries(value.sessions)) {
    // Each map value is proven to be an object before any field is read, so a
    // stored `{ sessions: { id: null } }` is corrupt rather than a thrown error.
    if (!isRecord(session)) return fail('corrupt', 'Stored Replay sessions failed validation.');
    if (legacy) {
      if (!validateLegacyBacktestSessionV1(session) || id !== session.sessionId) return fail('corrupt', 'Stored Replay sessions failed validation.');
      sessions[id] = upgradeLegacyBacktestSession(session);
    } else {
      if (!validateBacktestSession(session) || id !== session.sessionId) return fail('corrupt', 'Stored Replay sessions failed validation.');
      sessions[id] = session;
    }
  }
  return { ok: true, value: { schemaVersion: BACKTEST_SESSIONS_ENVELOPE_VERSION, ownerUserId, sessions } };
}

function cloneSession(session: BacktestSession): BacktestSession {
  return structuredClone(session);
}

export function createBacktestSessionRepository(
  scope: UserStorageScope,
  dependencies: BacktestRepositoryDependencies = {},
): BacktestSessionRepository & BacktestPendingOrderCommands {
  const runExclusive = dependencies.runExclusive ?? (async <T>(_name: string, task: () => Promise<T>): Promise<T> => {
    if (!navigator.locks?.request) throw new Error('lock_unavailable');
    return navigator.locks.request(BACKTEST_SESSIONS_LOCK_NAME, { mode: 'exclusive' }, task);
  });

  function readExisting(): BacktestRepositoryResult<BacktestSessionsEnvelope | null> {
    let raw: string | null;
    try { raw = scope.getRaw(BACKTEST_SESSIONS_STORAGE_KEY); }
    catch { return fail('read_failed', 'Replay sessions could not be read.'); }
    return raw === null ? { ok: true, value: null } : parseEnvelope(raw, scope.userId);
  }

  async function locked<T>(task: () => Promise<BacktestRepositoryResult<T>>): Promise<BacktestRepositoryResult<T>> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch (error) {
      return fail(error instanceof Error && error.message === 'lock_unavailable' ? 'lock_unavailable' : 'lock_unavailable',
        'Exclusive Replay-session storage is unavailable.');
    }
  }

  /** The same exclusive lock, over the wider pending-order result union. */
  async function lockedOrder(task: () => Promise<BacktestPendingOrderResult>): Promise<BacktestPendingOrderResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failOrder('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  function verifiedWrite(envelope: BacktestSessionsEnvelope): BacktestRepositoryResult<BacktestSessionsEnvelope> {
    const serialized = JSON.stringify(envelope);
    try { scope.setRaw(BACKTEST_SESSIONS_STORAGE_KEY, serialized); }
    catch (error) { return fail(classifyWrite(error), 'Replay sessions could not be written.'); }
    let observed: string | null;
    try { observed = scope.getRaw(BACKTEST_SESSIONS_STORAGE_KEY); }
    catch { return fail('outcome_unknown', 'The write may have succeeded but could not be verified.'); }
    if (observed !== serialized) return fail('verification_failed', 'The Replay-session write did not verify.');
    // Strictly v2: the general reader can upgrade a v1 record in memory, so it
    // would happily "verify" bytes that are not what this write intended. The
    // byte comparison above already rejects any such divergence, so this is
    // defence in depth rather than the primary guard.
    const parsed = parseEnvelope(observed, scope.userId, true);
    return parsed.ok ? parsed : fail('verification_failed', 'The verified bytes failed validation.');
  }

  function updateSession(
    sessionId: string,
    expectedRevision: number,
    transform: (session: BacktestSession) => BacktestRepositoryResult<BacktestSession>,
  ): Promise<BacktestRepositoryResult<BacktestSession>> {
    return locked(async () => {
      const read = readExisting();
      if (!read.ok) return read;
      const envelope = read.value;
      if (envelope === null || envelope.sessions[sessionId] === undefined) return fail('not_found');
      const persisted = envelope.sessions[sessionId];
      if (persisted.revision !== expectedRevision) return fail('stale_revision');
      const transformed = transform(persisted);
      if (!transformed.ok) return transformed;
      const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: transformed.value } };
      const write = verifiedWrite(nextEnvelope);
      return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
    });
  }

  const repository: BacktestSessionRepository & BacktestPendingOrderCommands = {
    async listSessions(): Promise<BacktestRepositoryResult<BacktestSession[]>> {
      const read = readExisting();
      if (!read.ok) return read;
      const sessions = read.value === null ? [] : Object.values(read.value.sessions).map(cloneSession);
      return { ok: true, value: sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
    },

    createSession(session: BacktestSession): Promise<BacktestRepositoryResult<BacktestSession>> {
      return locked(async () => {
        if (!validateBacktestSession(session) || session.revision !== 1 || session.actions.length !== 0
          || session.orderEvents.length !== 0 || session.status !== 'active') return fail('invalid_session');
        const read = readExisting();
        if (!read.ok) return read;
        const envelope: BacktestSessionsEnvelope = read.value
          ?? { schemaVersion: BACKTEST_SESSIONS_ENVELOPE_VERSION, ownerUserId: scope.userId, sessions: {} };
        if (envelope.sessions[session.sessionId] !== undefined) return fail('already_exists');
        const next = { ...envelope, sessions: { ...envelope.sessions, [session.sessionId]: cloneSession(session) } };
        const write = verifiedWrite(next);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[session.sessionId]) } : write;
      });
    },

    saveProgress(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>> {
      return updateSession(sessionId, expectedRevision, (session) => {
        if (session.status === 'completed') return fail('invalid_session', 'Completed sessions are immutable.');
        const next = { ...session, ...progress, updatedAt, revision: session.revision + 1 };
        return validateBacktestSession(next) ? { ok: true, value: next } : fail('invalid_session');
      });
    },

    appendAction(sessionId: string, expectedRevision: number, action: BacktestAction, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>> {
      return locked(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return fail('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!validateBacktestAction(action, persisted.series.root) || action.sessionId !== sessionId) return fail('invalid_action');
        const duplicate = persisted.actions.find((candidate) => candidate.actionId === action.actionId);
        if (duplicate !== undefined) {
          if (!canonicalActionEqual(duplicate, action)) return fail('id_collision');
          return { ok: true, value: cloneSession(persisted), idempotent: true };
        }
        if (persisted.revision !== expectedRevision) return fail('stale_revision');
        let next: BacktestSession;
        try { next = appendBacktestAction(persisted, action, progress, updatedAt); }
        catch { return fail('invalid_action'); }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    placePendingOrder(sessionId: string, expectedRevision: number, order: PendingOrderPlacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingOrderResult> {
      return lockedOrder(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failOrder('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(order.orderId)) return failOrder('invalid_order');
        // Recovery is decided BEFORE the revision check, exactly as appendAction
        // does: a write that landed but reported 'outcome_unknown' has already
        // advanced the revision, so a revision-first retry would reject the very
        // command it is recovering.
        const existing = persisted.orderEvents.find((event) => event.orderId === order.orderId);
        if (existing !== undefined) {
          const sameTerms = existing.kind === 'created' && existing.eventUtcMs === progress.cursorUtcMs
            && existing.type === order.type && existing.price === order.price && existing.quantity === order.quantity;
          return sameTerms ? { ok: true, value: cloneSession(persisted), idempotent: true } : failOrder('id_collision');
        }
        if (persisted.revision !== expectedRevision) return failOrder('stale_revision');
        let next: BacktestSession;
        try { next = appendPendingOrderCreated(persisted, order, progress, updatedAt); }
        catch { return failOrder('invalid_order'); }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    cancelPendingOrder(sessionId: string, expectedRevision: number, orderId: string, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingOrderResult> {
      return lockedOrder(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failOrder('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(orderId)) return failOrder('invalid_order');
        const events = persisted.orderEvents.filter((event) => event.orderId === orderId);
        if (!events.some((event) => event.kind === 'created')) return failOrder('invalid_order');
        const terminal = events.find((event) => event.kind !== 'created');
        if (terminal !== undefined) {
          // Only a cancellation at THIS retry's captured cursor proves this
          // command succeeded. Already cancelled at another instant, or filled,
          // is a different outcome and is never reported as this caller's success.
          return terminal.kind === 'cancelled' && terminal.eventUtcMs === progress.cursorUtcMs
            ? { ok: true, value: cloneSession(persisted), idempotent: true } : failOrder('invalid_order');
        }
        if (persisted.revision !== expectedRevision) return failOrder('stale_revision');
        let next: BacktestSession;
        try { next = appendPendingOrderCancelled(persisted, orderId, progress, updatedAt); }
        catch { return failOrder('invalid_order'); }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    completeSession(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>> {
      return updateSession(sessionId, expectedRevision, (session) => {
        // Rejected up front rather than left to the stored-session validator, so
        // no invalid completed state is ever attempted. Nothing is auto-cancelled.
        if (workingPendingOrders(session).length > 0) return fail('invalid_session', 'A working pending order must be cancelled before completion.');
        const projection = projectBacktestSession(session, Number.MAX_SAFE_INTEGER);
        if (session.status !== 'active' || projection.openAggregate !== null
          || (projection.highWaterMarkUtcMs !== null && progress.cursorUtcMs < projection.highWaterMarkUtcMs)) return fail('invalid_session');
        const next: BacktestSession = { ...session, ...progress, status: 'completed', updatedAt, revision: session.revision + 1 };
        return validateBacktestSession(next) ? { ok: true, value: next } : fail('invalid_session');
      });
    },
  };
  return Object.freeze(repository);
}
