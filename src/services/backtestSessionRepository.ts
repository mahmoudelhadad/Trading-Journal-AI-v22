import type { UserStorageScope } from './storageNamespace.js';
import {
  advanceConditionalOrderFrontier, appendBacktestAction, appendCertifiedManualExit, appendMarketEntryWithProtection,
  appendPendingOrderCancelled, appendPendingOrderCreated,
  appendPendingOrderFill, appendPendingOrderReplaced, buildPendingFillEntryAction, canonicalActionEqual,
  appendProtectiveOrderCancelled, appendProtectiveOrderCreated, appendProtectiveOrderReplaced, appendProtectiveTrigger,
  buildCertifiedManualExitAction, buildMarketEntryWithProtectionAction, buildProtectiveTriggerExitAction,
  canonicalProtectiveDecisionEqual, isPendingOrderPriceSemanticallyValid, isUuid, projectBacktestSession,
  deriveMarketEntryProtectionPrices, resolvePendingFillDecision, resolveProtectiveTriggerDecision, sameSessionSeries,
  upgradeLegacyBacktestSession, upgradeLegacyBacktestSessionV2,
  upgradeLegacyBacktestSessionV3, upgradeLegacyBacktestSessionV4,
  validateBacktestAction, validateBacktestSession,
  validateLegacyBacktestSessionV1, validateLegacyBacktestSessionV2,
  validateLegacyBacktestSessionV3, validateLegacyBacktestSessionV4, workingPendingOrders,
  type CertifiedManualExit, type MarketEntryWithProtection, type PendingOrderFill, type PendingOrderPlacement, type PendingOrderReplacement,
  type ProtectiveOrderCancellation, type ProtectiveOrderCreation, type ProtectiveOrderReplacement, type ProtectiveTrigger,
} from '@calculations/backtestSession.js';
import { workingProtectiveOrders } from '@calculations/protectiveOrder.js';
import {
  verifyManualExitNoTriggerCertification, type ManualExitNoTriggerCertification,
} from './protectiveOrderResolver.js';
import { PENDING_ORDER_FILL_BASIS, type BacktestAction, type BacktestSession, type SessionProgress } from '@apptypes/backtestSession.js';
import type { PendingOrderCreatedEvent } from '@apptypes/pendingOrder.js';
import type { ProtectiveOrderCreatedEvent } from '@apptypes/protectiveOrder.js';

export const BACKTEST_SESSIONS_STORAGE_KEY = 'fxj_v4_backtest_sessions' as const;
/**
 * The `:v1` suffix is historical naming, NOT a schema version. It must stay
 * byte-identical forever: an old bundle and a new one have to contend on the
 * same lock over the same storage key, which is what lets a stale reader
 * discover a newer schema and fail closed instead of clobbering it.
 */
export const BACKTEST_SESSIONS_LOCK_NAME = 'trading-journal-ai-backtest-sessions:mutation:v1';
const BACKTEST_SESSIONS_ENVELOPE_VERSION = 5 as const;
const BACKTEST_SESSIONS_ENVELOPE_VERSION_V4 = 4 as const;
const BACKTEST_SESSIONS_ENVELOPE_VERSION_V3 = 3 as const;
const BACKTEST_SESSIONS_ENVELOPE_VERSION_V2 = 2 as const;
const BACKTEST_SESSIONS_ENVELOPE_VERSION_V1 = 1 as const;
const ENVELOPE_KEYS = ['schemaVersion', 'ownerUserId', 'sessions'] as const;

/**
 * How `parseEnvelope` is being used.
 *
 * A boolean named for whichever version happened to be current could not
 * express "v1 through v5 are readable, but only v5 verifies a write", so the
 * intent is named instead. `'read_compatible'` decodes every known version and
 * upgrades legacy records IN MEMORY; `'verify_current'` switches that off so a
 * write is checked against the bytes actually stored.
 */
type EnvelopeParseMode = 'read_compatible' | 'verify_current';

/** Canonical in-memory envelope. Only v5 is ever written. */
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

export type BacktestActionFailureCode = BacktestRepositoryFailureCode
  | 'protective_certification_required' | 'protection_working';

export type BacktestActionResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestActionFailureCode; message: string };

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

/**
 * 'behind_frontier' belongs to PLACEMENT alone: the order's creation cursor sits
 * behind canonical history this session has already certified, so admitting it
 * would backdate a working condition into an interval resolved without it. It is
 * neither 'stale_revision' (the revision may match exactly) nor 'invalid_order'
 * (the terms are structurally and canonically valid), so both would be
 * untruthful. It widens the place surface only — cancel and fill never emit it.
 */
export type BacktestPendingPlaceFailureCode = BacktestPendingOrderFailureCode | 'behind_frontier';

export type BacktestPendingPlaceResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestPendingPlaceFailureCode; message: string };

/**
 * 'frontier_unresolved' belongs to CANCELLATION alone and says the opposite of
 * 'behind_frontier': the cancel instant lies BEYOND certified history, so the
 * lifetime it would terminalize may still contain an unresolved canonical
 * trigger. Since CANCELLED is final, committing it could hide that trigger
 * forever. Declared apart from the place surface so it can never appear as a
 * possible placement or fill outcome.
 */
export type BacktestPendingCancelFailureCode = BacktestPendingOrderFailureCode | 'frontier_unresolved';

export type BacktestPendingCancelResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestPendingCancelFailureCode; message: string };

/**
 * B2e-e — a price REPLACEMENT is simultaneously a cancellation and a placement,
 * so it is the one command that can emit BOTH frontier codes, and they say
 * opposite things: 'behind_frontier' means the edit instant sits behind
 * certified history, 'frontier_unresolved' means it sits beyond it. Declared as
 * its own union rather than by widening either neighbour, so neither the place
 * surface nor the cancel surface gains a code it can never produce.
 */
export type BacktestPendingReplaceFailureCode =
  BacktestPendingOrderFailureCode | 'behind_frontier' | 'frontier_unresolved';

export type BacktestPendingReplaceResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestPendingReplaceFailureCode; message: string };

/**
 * 'pending_trigger_mismatch' is the ONLY fill-specific code, and it is confined
 * to this one command. It says exactly one thing: the supplied bar does not
 * produce a valid B2e-a trigger decision for the target order — predicate
 * unmet, bar already closed when the order was placed, or, on a recovery retry,
 * a bar that cannot reproduce the stored fill. None of those is damaged storage
 * or a malformed order, so 'corrupt', 'invalid_session' and 'invalid_order' all
 * stay untruthful for it. Like 'invalid_order' before it, this widens the
 * released union rather than joining it.
 */
export type BacktestPendingFillFailureCode = BacktestPendingOrderFailureCode | 'pending_trigger_mismatch';

export type BacktestPendingFillResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestPendingFillFailureCode; message: string };

export type BacktestProtectiveOrderFailureCode = BacktestRepositoryFailureCode
  | 'invalid_protection' | 'behind_frontier' | 'frontier_unresolved';

export type BacktestProtectiveOrderResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestProtectiveOrderFailureCode; message: string };

export type BacktestProtectiveTriggerFailureCode = BacktestRepositoryFailureCode
  | 'invalid_protection' | 'protective_trigger_mismatch';

export type BacktestProtectiveTriggerResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestProtectiveTriggerFailureCode; message: string };

export type BacktestCertifiedManualExitFailureCode = BacktestRepositoryFailureCode | 'invalid_protection';

export type BacktestCertifiedManualExitResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestCertifiedManualExitFailureCode; message: string };

export type BacktestProtectedEntryFailureCode = BacktestRepositoryFailureCode
  | 'invalid_protection' | 'invalid_order' | 'behind_frontier' | 'position_open';

export type BacktestProtectedEntryResult = { ok: true; value: BacktestSession; idempotent?: boolean }
  | { ok: false; code: BacktestProtectedEntryFailureCode; message: string };

export type CertifiedManualExitRequest = CertifiedManualExit & {
  certification?: ManualExitNoTriggerCertification | null;
};

export interface BacktestSessionRepository {
  listSessions(): Promise<BacktestRepositoryResult<BacktestSession[]>>;
  createSession(session: BacktestSession): Promise<BacktestRepositoryResult<BacktestSession>>;
  saveProgress(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>>;
  appendAction(sessionId: string, expectedRevision: number, action: BacktestAction, progress: SessionProgress, updatedAt: string): Promise<BacktestActionResult>;
  completeSession(sessionId: string, expectedRevision: number, progress: SessionProgress, updatedAt: string): Promise<BacktestRepositoryResult<BacktestSession>>;
}

/**
 * The pending-order command surface. Declared apart from the released
 * `BacktestSessionRepository` port because nothing consumes it yet: no hook
 * method, runtime barrier or UI control exists in B2e-b2, and the released port
 * must keep exactly the five commands its consumers already implement.
 */
export interface BacktestPendingOrderCommands {
  placePendingOrder(sessionId: string, expectedRevision: number, order: PendingOrderPlacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingPlaceResult>;
  cancelPendingOrder(sessionId: string, expectedRevision: number, orderId: string, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingCancelResult>;
  /**
   * B2e-e — replace one working pending order's PRICE as ONE logical mutation.
   *
   * The input carries only what the repository and the domain actually need:
   * which order, which brand-new identity replaces it, at what price, under
   * which captured progress. The TYPE and the QUANTITY are deliberately NOT
   * arguments — they come from O1's stored CREATED terms, so no controller or
   * UI can re-type or re-size an order through a price edit.
   */
  replacePendingOrder(sessionId: string, expectedRevision: number, replacement: PendingOrderReplacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingReplaceResult>;
  /**
   * Raise the durable certification frontier, and NOTHING else.
   *
   * No `updatedAt` argument exists: certification is background Replay progress,
   * not user-visible content recency, so the stored value is preserved
   * byte-for-byte and the session list never reorders because a frontier
   * advanced. No cursor, action, order event or sequence is touched either.
   *
   * `targetUtcMs` is applied as `max(F, target)`, which makes the command
   * naturally idempotent: a caller recovering an ambiguous write simply reissues
   * the same target. When the frontier already covers it, the stored session is
   * returned with NO write and NO revision bump.
   */
  advanceConditionalOrderFrontier(sessionId: string, expectedRevision: number, targetUtcMs: number): Promise<BacktestRepositoryResult<BacktestSession>>;
  /**
   * Everything this command needs is on `command` plus the session identity and
   * the caller's `updatedAt` metadata. No reader, availability manifest,
   * runtime, snapshot or navigation target is an input, and no cursor is
   * accepted: the trigger bar's close IS the cursor.
   */
  appendPendingFill(sessionId: string, expectedRevision: number, command: PendingOrderFill, updatedAt: string): Promise<BacktestPendingFillResult>;
}

export interface BacktestProtectiveOrderCommands {
  createProtectiveOrder(
    sessionId: string, expectedRevision: number, creation: ProtectiveOrderCreation,
    progress: SessionProgress, updatedAt: string,
  ): Promise<BacktestProtectiveOrderResult>;
  cancelProtectiveOrder(
    sessionId: string, expectedRevision: number, cancellation: ProtectiveOrderCancellation,
    progress: SessionProgress, updatedAt: string,
  ): Promise<BacktestProtectiveOrderResult>;
  replaceProtectiveOrder(
    sessionId: string, expectedRevision: number, replacement: ProtectiveOrderReplacement,
    progress: SessionProgress, updatedAt: string,
  ): Promise<BacktestProtectiveOrderResult>;
  resolveProtectiveTrigger(
    sessionId: string, expectedRevision: number, command: ProtectiveTrigger, updatedAt: string,
  ): Promise<BacktestProtectiveTriggerResult>;
}

export interface BacktestCertifiedManualExitCommands {
  certifiedManualExit(
    sessionId: string, expectedRevision: number, command: CertifiedManualExitRequest, updatedAt: string,
  ): Promise<BacktestCertifiedManualExitResult>;
}

export interface BacktestProtectedEntryCommands {
  enterMarketWithProtection(
    sessionId: string, expectedRevision: number, expectedSeries: BacktestSession['series'],
    command: MarketEntryWithProtection, updatedAt: string,
  ): Promise<BacktestProtectedEntryResult>;
}

export interface BacktestRepositoryDependencies {
  runExclusive?: <T>(name: string, task: () => Promise<T>) => Promise<T>;
}

function fail<T>(code: BacktestRepositoryFailureCode, message: string = code): BacktestRepositoryResult<T> {
  return { ok: false, code, message };
}

function failAction(
  code: BacktestActionFailureCode, message: string = code,
): BacktestActionResult {
  return { ok: false, code, message };
}

function failPlace(code: BacktestPendingPlaceFailureCode, message: string = code): BacktestPendingPlaceResult {
  return { ok: false, code, message };
}

function failCancel(code: BacktestPendingCancelFailureCode, message: string = code): BacktestPendingCancelResult {
  return { ok: false, code, message };
}

function failProtection(
  code: BacktestProtectiveOrderFailureCode, message: string = code,
): BacktestProtectiveOrderResult {
  return { ok: false, code, message };
}

function failProtectedEntry(
  code: BacktestProtectedEntryFailureCode, message: string = code,
): BacktestProtectedEntryResult {
  return { ok: false, code, message };
}

function failProtectiveTrigger(
  code: BacktestProtectiveTriggerFailureCode, message: string = code,
): BacktestProtectiveTriggerResult {
  return { ok: false, code, message };
}

function failCertifiedManualExit(
  code: BacktestCertifiedManualExitFailureCode, message: string = code,
): BacktestCertifiedManualExitResult {
  return { ok: false, code, message };
}

function failFill(code: BacktestPendingFillFailureCode, message: string = code): BacktestPendingFillResult {
  return { ok: false, code, message };
}

function failReplace(code: BacktestPendingReplaceFailureCode, message: string = code): BacktestPendingReplaceResult {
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
  raw: string, ownerUserId: string, mode: EnvelopeParseMode = 'read_compatible',
): BacktestRepositoryResult<BacktestSessionsEnvelope> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return fail('corrupt', 'Stored Replay sessions are malformed.'); }
  if (!isRecord(value)) return fail('corrupt', 'Stored Replay sessions are malformed.');
  const version = value.schemaVersion;
  if (typeof version !== 'number' || !Number.isFinite(version)) return fail('corrupt', 'Stored Replay sessions are malformed.');
  const readable = mode === 'read_compatible'
    && (version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V1
      || version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V2
      || version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V3
      || version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V4);
  if (version !== BACKTEST_SESSIONS_ENVELOPE_VERSION && !readable) {
    return fail('unsupported_schema', 'Stored Replay sessions use an unsupported schema.');
  }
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
    // Each version proves itself in ITS OWN language before any upgrade, so
    // malformed legacy bytes are never normalized into apparent validity.
    if (version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V1) {
      if (!validateLegacyBacktestSessionV1(session) || id !== session.sessionId) return fail('corrupt', 'Stored Replay sessions failed validation.');
      sessions[id] = upgradeLegacyBacktestSession(session);
    } else if (version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V2) {
      if (!validateLegacyBacktestSessionV2(session) || id !== session.sessionId) return fail('corrupt', 'Stored Replay sessions failed validation.');
      sessions[id] = upgradeLegacyBacktestSessionV2(session);
    } else if (version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V3) {
      if (!validateLegacyBacktestSessionV3(session) || id !== session.sessionId) return fail('corrupt', 'Stored Replay sessions failed validation.');
      sessions[id] = upgradeLegacyBacktestSessionV3(session);
    } else if (version === BACKTEST_SESSIONS_ENVELOPE_VERSION_V4) {
      if (!validateLegacyBacktestSessionV4(session) || id !== session.sessionId) return fail('corrupt', 'Stored Replay sessions failed validation.');
      sessions[id] = upgradeLegacyBacktestSessionV4(session);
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
): BacktestSessionRepository & BacktestPendingOrderCommands & BacktestProtectiveOrderCommands
  & BacktestCertifiedManualExitCommands & BacktestProtectedEntryCommands {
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

  /** The same exclusive lock over the truthful ordinary-action result union. */
  async function lockedAction(task: () => Promise<BacktestActionResult>): Promise<BacktestActionResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failAction('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  /** The same exclusive lock again, over the PLACE-specific result union. */
  async function lockedPlace(task: () => Promise<BacktestPendingPlaceResult>): Promise<BacktestPendingPlaceResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failPlace('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  /** The same exclusive lock again, over the CANCEL-specific result union. */
  async function lockedCancel(task: () => Promise<BacktestPendingCancelResult>): Promise<BacktestPendingCancelResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failCancel('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  /** The same exclusive lock again, over the wider pending-FILL result union. */
  async function lockedFill(task: () => Promise<BacktestPendingFillResult>): Promise<BacktestPendingFillResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failFill('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  /** The same exclusive lock again, over the REPLACE-specific result union. */
  async function lockedReplace(task: () => Promise<BacktestPendingReplaceResult>): Promise<BacktestPendingReplaceResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failReplace('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  async function lockedProtection(task: () => Promise<BacktestProtectiveOrderResult>): Promise<BacktestProtectiveOrderResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failProtection('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  async function lockedProtectiveTrigger(
    task: () => Promise<BacktestProtectiveTriggerResult>,
  ): Promise<BacktestProtectiveTriggerResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failProtectiveTrigger('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  async function lockedCertifiedManualExit(
    task: () => Promise<BacktestCertifiedManualExitResult>,
  ): Promise<BacktestCertifiedManualExitResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failCertifiedManualExit('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  async function lockedProtectedEntry(
    task: () => Promise<BacktestProtectedEntryResult>,
  ): Promise<BacktestProtectedEntryResult> {
    try { return await runExclusive(BACKTEST_SESSIONS_LOCK_NAME, task); }
    catch { return failProtectedEntry('lock_unavailable', 'Exclusive Replay-session storage is unavailable.'); }
  }

  function verifiedWrite(envelope: BacktestSessionsEnvelope): BacktestRepositoryResult<BacktestSessionsEnvelope> {
    const serialized = JSON.stringify(envelope);
    try { scope.setRaw(BACKTEST_SESSIONS_STORAGE_KEY, serialized); }
    catch (error) { return fail(classifyWrite(error), 'Replay sessions could not be written.'); }
    let observed: string | null;
    try { observed = scope.getRaw(BACKTEST_SESSIONS_STORAGE_KEY); }
    catch { return fail('outcome_unknown', 'The write may have succeeded but could not be verified.'); }
    if (observed !== serialized) return fail('verification_failed', 'The Replay-session write did not verify.');
    // Strictly the CURRENT version: the compatible reader upgrades v1/v2/v3/v4
    // records in memory, so it would happily "verify" bytes that are not what
    // this write intended. The byte comparison above already rejects any such
    // divergence, so this is defence in depth rather than the primary guard.
    const parsed = parseEnvelope(observed, scope.userId, 'verify_current');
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

  const repository: BacktestSessionRepository & BacktestPendingOrderCommands & BacktestProtectiveOrderCommands
    & BacktestCertifiedManualExitCommands & BacktestProtectedEntryCommands = {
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

    appendAction(sessionId: string, expectedRevision: number, action: BacktestAction, progress: SessionProgress, updatedAt: string): Promise<BacktestActionResult> {
      return lockedAction(async () => {
        const read = readExisting();
        if (!read.ok) return failAction(read.code, read.message);
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failAction('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!validateBacktestAction(action, persisted.series.root) || action.sessionId !== sessionId) return failAction('invalid_action');
        const duplicate = persisted.actions.find((candidate) => candidate.actionId === action.actionId);
        if (duplicate !== undefined) {
          if (!canonicalActionEqual(duplicate, action)) return failAction('id_collision');
          return { ok: true, value: cloneSession(persisted), idempotent: true };
        }
        if (persisted.revision !== expectedRevision) return failAction('stale_revision');
        let next: BacktestSession;
        try { next = appendBacktestAction(persisted, action, progress, updatedAt); }
        catch (error) {
          const message = error instanceof Error ? error.message : '';
          return failAction(message === 'protective_certification_required' || message === 'protection_working'
            ? message : 'invalid_action');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) }
          : failAction(write.code, write.message);
      });
    },

    enterMarketWithProtection(
      sessionId: string, expectedRevision: number, expectedSeries: BacktestSession['series'],
      command: MarketEntryWithProtection, updatedAt: string,
    ): Promise<BacktestProtectedEntryResult> {
      return lockedProtectedEntry(async () => {
        const read = readExisting();
        if (!read.ok) return failProtectedEntry(read.code, read.message);
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) {
          return failProtectedEntry('not_found');
        }
        const persisted = envelope.sessions[sessionId];
        if (!sameSessionSeries(persisted.series, expectedSeries)) return failProtectedEntry('invalid_session');
        if (!isUuid(command.actionId) || !isUuid(command.tradeId)
          || !isUuid(command.stopLossProtectiveOrderId) || !isUuid(command.takeProfitProtectiveOrderId)) {
          return failProtectedEntry('invalid_action');
        }

        // Collective recovery/collision classification precedes revision checks.
        const storedAction = persisted.actions.find((action) => action.actionId === command.actionId);
        const tradeActions = persisted.actions.filter((action) => action.tradeId === command.tradeId);
        const slIndex = persisted.protectionEvents.findIndex((event) => event.kind === 'CREATED'
          && event.protectiveOrderId === command.stopLossProtectiveOrderId);
        const tpIndex = persisted.protectionEvents.findIndex((event) => event.kind === 'CREATED'
          && event.protectiveOrderId === command.takeProfitProtectiveOrderId);
        const slReuse = persisted.protectionEvents.some(
          (event) => event.protectiveOrderId === command.stopLossProtectiveOrderId);
        const tpReuse = persisted.protectionEvents.some(
          (event) => event.protectiveOrderId === command.takeProfitProtectiveOrderId);
        const anyReuse = storedAction !== undefined || tradeActions.length > 0 || slReuse || tpReuse;
        if (anyReuse) {
          let exact = false;
          try {
            const prices = deriveMarketEntryProtectionPrices(
              persisted.series.root, command.side, command.fill.price,
              command.stopLossTicks, command.takeProfitTicks,
            );
            const expectedAction = storedAction === undefined ? null
              : buildMarketEntryWithProtectionAction(sessionId, storedAction.sequence, command);
            const sl = slIndex < 0 ? undefined : persisted.protectionEvents[slIndex];
            const tp = tpIndex < 0 ? undefined : persisted.protectionEvents[tpIndex];
            exact = storedAction !== undefined && expectedAction !== null
              && canonicalActionEqual(storedAction, expectedAction)
              && tradeActions.every((action) => action === storedAction || action.kind === 'exit')
              && slIndex >= 0 && tpIndex === slIndex + 1
              && sl?.kind === 'CREATED' && sl.tradeId === command.tradeId && sl.type === 'stop_loss'
              && sl.eventUtcMs === command.fill.decisionUtcMs && sl.price === prices.stopLossPrice
              && sl.capturedReferencePrice === command.fill.price
              && tp?.kind === 'CREATED' && tp.tradeId === command.tradeId && tp.type === 'take_profit'
              && tp.eventUtcMs === command.fill.decisionUtcMs && tp.price === prices.takeProfitPrice
              && tp.capturedReferencePrice === command.fill.price
              && persisted.conditionalOrderFrontierUtcMs >= command.fill.decisionUtcMs;
          } catch { exact = false; }
          return exact
            ? { ok: true, value: cloneSession(persisted), idempotent: true }
            : failProtectedEntry('id_collision');
        }
        if (persisted.revision !== expectedRevision) return failProtectedEntry('stale_revision');
        if (persisted.status !== 'active' || !validateBacktestSession(persisted)) {
          return failProtectedEntry('invalid_session');
        }
        const open = projectBacktestSession(persisted, Number.MAX_SAFE_INTEGER).openAggregate;
        if (open !== null) return failProtectedEntry('position_open');
        if (workingPendingOrders(persisted).length > 0) return failProtectedEntry('invalid_order');
        // A valid Flat session cannot own working protection. Asking explicitly
        // keeps the K>F direct-fold proof tied to authoritative classifiers.
        if (workingProtectiveOrders(persisted.protectionEvents).length > 0) {
          return failProtectedEntry('invalid_protection');
        }
        if (command.fill.decisionUtcMs < persisted.conditionalOrderFrontierUtcMs) {
          return failProtectedEntry('behind_frontier');
        }
        let next: BacktestSession;
        try { next = appendMarketEntryWithProtection(persisted, command, updatedAt); }
        catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message === 'behind_frontier') return failProtectedEntry('behind_frontier');
          if (message === 'position_open') return failProtectedEntry('position_open');
          if (message === 'invalid_protection') return failProtectedEntry('invalid_protection');
          if (message === 'invalid_transition') return failProtectedEntry('invalid_order');
          return failProtectedEntry(message === 'invalid_session' ? 'invalid_session' : 'invalid_action');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) }
          : failProtectedEntry(write.code, write.message);
      });
    },

    certifiedManualExit(
      sessionId: string, expectedRevision: number, command: CertifiedManualExitRequest, updatedAt: string,
    ): Promise<BacktestCertifiedManualExitResult> {
      return lockedCertifiedManualExit(async () => {
        const read = readExisting();
        if (!read.ok) return failCertifiedManualExit(read.code, read.message);
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) {
          return failCertifiedManualExit('not_found');
        }
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(command.actionId) || !isUuid(command.expectedTradeId)) {
          return failCertifiedManualExit('invalid_action');
        }
        const storedIndex = persisted.actions.findIndex((action) => action.actionId === command.actionId);
        if (storedIndex !== -1) {
          const stored = persisted.actions[storedIndex];
          const expected = buildCertifiedManualExitAction(sessionId, command, stored.sequence);
          const before = projectBacktestSession(
            { ...persisted, actions: persisted.actions.slice(0, storedIndex) }, Number.MAX_SAFE_INTEGER,
          ).openAggregate;
          const prefixLength = command.expectedProtectionEventCount;
          const prefix = Number.isSafeInteger(prefixLength) && prefixLength >= 0
            ? persisted.protectionEvents.slice(0, prefixLength) : [];
          const prefixWorkingIds = workingProtectiveOrders(prefix)
            .filter((order) => order.tradeId === command.expectedTradeId)
            .map((order) => order.protectiveOrderId);
          const workingMatches = prefix.length === prefixLength
            && prefixWorkingIds.length === command.expectedWorkingProtectiveOrderIds.length
            && prefixWorkingIds.every((id, index) => id === command.expectedWorkingProtectiveOrderIds[index]);
          const common = stored.kind === 'exit' && canonicalActionEqual(stored, expected)
            && before !== null && before.tradeId === command.expectedTradeId
            && before.side === command.expectedSide
            && before.remainingQuantity === command.expectedRemainingQuantity
            && command.exitQuantity <= before.remainingQuantity
            && persisted.conditionalOrderFrontierUtcMs >= command.decisionUtcMs
            && workingMatches;
          const full = command.exitQuantity === command.expectedRemainingQuantity;
          const batch = full ? persisted.protectionEvents.slice(
            prefixLength, prefixLength + command.expectedWorkingProtectiveOrderIds.length,
          ) : [];
          const batchMatches = !full || (batch.length === command.expectedWorkingProtectiveOrderIds.length
            && batch.every((event, index) => event.kind === 'CANCELLED'
              && event.protectiveOrderId === command.expectedWorkingProtectiveOrderIds[index]
              && event.eventUtcMs === command.decisionUtcMs));
          if (common && batchMatches) {
            return { ok: true, value: cloneSession(persisted), idempotent: true };
          }
          return failCertifiedManualExit('id_collision');
        }
        if (persisted.revision !== expectedRevision) return failCertifiedManualExit('stale_revision');
        const freshFrontierUtcMs = persisted.conditionalOrderFrontierUtcMs;
        if (command.decisionUtcMs > freshFrontierUtcMs
          && !verifyManualExitNoTriggerCertification(
            command.certification, persisted, freshFrontierUtcMs, command.decisionUtcMs,
          )) {
          return failCertifiedManualExit('invalid_protection');
        }
        let next: BacktestSession;
        try { next = appendCertifiedManualExit(persisted, command, updatedAt); }
        catch (error) {
          return failCertifiedManualExit(error instanceof Error && error.message === 'invalid_protection'
            ? 'invalid_protection' : 'invalid_action');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) }
          : failCertifiedManualExit(write.code, write.message);
      });
    },

    createProtectiveOrder(
      sessionId: string, expectedRevision: number, creation: ProtectiveOrderCreation,
      progress: SessionProgress, updatedAt: string,
    ): Promise<BacktestProtectiveOrderResult> {
      return lockedProtection(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failProtection('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(creation.protectiveOrderId)) return failProtection('invalid_protection');
        const existing = persisted.protectionEvents.find(
          (event) => event.protectiveOrderId === creation.protectiveOrderId,
        );
        if (existing !== undefined) {
          const created = persisted.protectionEvents.find(
            (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
              && event.protectiveOrderId === creation.protectiveOrderId,
          );
          const landed = created !== undefined
            && created.tradeId === creation.tradeId
            && created.type === creation.type
            && created.price === creation.price
            && created.capturedReferencePrice === creation.capturedReferencePrice
            && created.eventUtcMs === progress.cursorUtcMs;
          return landed
            ? { ok: true, value: cloneSession(persisted), idempotent: true }
            : failProtection('id_collision');
        }
        if (progress.cursorUtcMs < persisted.conditionalOrderFrontierUtcMs) {
          return failProtection('behind_frontier', 'The Replay cursor is behind resolved conditional-order history.');
        }
        if (progress.cursorUtcMs > persisted.conditionalOrderFrontierUtcMs
          && workingProtectiveOrders(persisted.protectionEvents).length > 0) {
          return failProtection('frontier_unresolved', 'Protective history is not resolved through the creation instant.');
        }
        if (persisted.revision !== expectedRevision) return failProtection('stale_revision');
        let next: BacktestSession;
        try { next = appendProtectiveOrderCreated(persisted, creation, progress, updatedAt); }
        catch (error) {
          const message = error instanceof Error ? error.message : '';
          return failProtection(message === 'behind_frontier' || message === 'frontier_unresolved'
            ? message : 'invalid_protection');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    cancelProtectiveOrder(
      sessionId: string, expectedRevision: number, cancellation: ProtectiveOrderCancellation,
      progress: SessionProgress, updatedAt: string,
    ): Promise<BacktestProtectiveOrderResult> {
      return lockedProtection(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failProtection('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(cancellation.protectiveOrderId) || !isUuid(cancellation.tradeId)) {
          return failProtection('invalid_protection');
        }
        const created = persisted.protectionEvents.find(
          (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
            && event.protectiveOrderId === cancellation.protectiveOrderId,
        );
        if (created === undefined || created.tradeId !== cancellation.tradeId) {
          return failProtection('invalid_protection');
        }
        const terminal = persisted.protectionEvents.find(
          (event) => event.kind !== 'CREATED'
            && event.protectiveOrderId === cancellation.protectiveOrderId,
        );
        if (terminal !== undefined) {
          return terminal.kind === 'CANCELLED' && terminal.eventUtcMs === progress.cursorUtcMs
            ? { ok: true, value: cloneSession(persisted), idempotent: true }
            : failProtection('invalid_protection');
        }
        if (!workingProtectiveOrders(persisted.protectionEvents)
          .some((order) => order.protectiveOrderId === cancellation.protectiveOrderId)) {
          return failProtection('invalid_protection');
        }
        if (progress.cursorUtcMs > persisted.conditionalOrderFrontierUtcMs) {
          return failProtection('frontier_unresolved', 'Protective history is not resolved through the cancellation instant.');
        }
        if (persisted.revision !== expectedRevision) return failProtection('stale_revision');
        let next: BacktestSession;
        try { next = appendProtectiveOrderCancelled(persisted, cancellation, progress, updatedAt); }
        catch (error) {
          return failProtection(error instanceof Error && error.message === 'frontier_unresolved'
            ? 'frontier_unresolved' : 'invalid_protection');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    replaceProtectiveOrder(
      sessionId: string, expectedRevision: number, replacement: ProtectiveOrderReplacement,
      progress: SessionProgress, updatedAt: string,
    ): Promise<BacktestProtectiveOrderResult> {
      return lockedProtection(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failProtection('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(replacement.protectiveOrderId) || !isUuid(replacement.newProtectiveOrderId)
          || replacement.protectiveOrderId === replacement.newProtectiveOrderId) {
          return failProtection('invalid_protection');
        }
        const created = persisted.protectionEvents.find(
          (event): event is ProtectiveOrderCreatedEvent => event.kind === 'CREATED'
            && event.protectiveOrderId === replacement.protectiveOrderId,
        );
        if (created === undefined) return failProtection('invalid_protection');
        const p2Events = persisted.protectionEvents.filter(
          (event) => event.protectiveOrderId === replacement.newProtectiveOrderId,
        );
        if (p2Events.length > 0) {
          const recreatedIndex = persisted.protectionEvents.findIndex(
            (event) => event.kind === 'CREATED'
              && event.protectiveOrderId === replacement.newProtectiveOrderId,
          );
          const recreated = recreatedIndex < 0 ? undefined
            : persisted.protectionEvents[recreatedIndex] as ProtectiveOrderCreatedEvent;
          const cancelled = recreatedIndex > 0 ? persisted.protectionEvents[recreatedIndex - 1] : undefined;
          const landed = cancelled?.kind === 'CANCELLED'
            && cancelled.protectiveOrderId === replacement.protectiveOrderId
            && cancelled.eventUtcMs === progress.cursorUtcMs
            && recreated?.kind === 'CREATED'
            && recreated.protectiveOrderId === replacement.newProtectiveOrderId
            && recreated.eventUtcMs === progress.cursorUtcMs
            && recreated.tradeId === created.tradeId
            && recreated.type === created.type
            && recreated.price === replacement.price
            && recreated.capturedReferencePrice === replacement.capturedReferencePrice;
          return landed
            ? { ok: true, value: cloneSession(persisted), idempotent: true }
            : failProtection('id_collision');
        }
        const terminal = persisted.protectionEvents.find(
          (event) => event.kind !== 'CREATED'
            && event.protectiveOrderId === replacement.protectiveOrderId,
        );
        if (terminal !== undefined || !workingProtectiveOrders(persisted.protectionEvents)
          .some((order) => order.protectiveOrderId === replacement.protectiveOrderId)) {
          return failProtection('invalid_protection');
        }
        if (progress.cursorUtcMs < persisted.conditionalOrderFrontierUtcMs) {
          return failProtection('behind_frontier');
        }
        if (progress.cursorUtcMs > persisted.conditionalOrderFrontierUtcMs) {
          return failProtection('frontier_unresolved');
        }
        if (persisted.revision !== expectedRevision) return failProtection('stale_revision');
        let next: BacktestSession;
        try { next = appendProtectiveOrderReplaced(persisted, replacement, progress, updatedAt); }
        catch (error) {
          const message = error instanceof Error ? error.message : '';
          return failProtection(message === 'behind_frontier' || message === 'frontier_unresolved'
            ? message : 'invalid_protection');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    resolveProtectiveTrigger(
      sessionId: string, expectedRevision: number, command: ProtectiveTrigger, updatedAt: string,
    ): Promise<BacktestProtectiveTriggerResult> {
      return lockedProtectiveTrigger(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) {
          return failProtectiveTrigger('not_found');
        }
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(command.protectiveOrderId) || !isUuid(command.expectedTradeId)) {
          return failProtectiveTrigger('invalid_protection');
        }
        if (!isUuid(command.actionId)) return failProtectiveTrigger('invalid_action');

        const storedAction = persisted.actions.find((action) => action.actionId === command.actionId);
        const triggerTerminal = persisted.protectionEvents.find((event) => event.kind !== 'CREATED'
          && event.protectiveOrderId === command.protectiveOrderId);
        const filledByAction = persisted.protectionEvents.find((event) => event.kind === 'FILLED'
          && event.actionId === command.actionId);
        const reproduced = resolveProtectiveTriggerDecision(persisted, command.bar);
        if (storedAction !== undefined && triggerTerminal?.kind === 'FILLED'
          && triggerTerminal.actionId === command.actionId && filledByAction === triggerTerminal) {
          if (reproduced === null || !canonicalProtectiveDecisionEqual(reproduced, command.decision)) {
            return failProtectiveTrigger('protective_trigger_mismatch');
          }
          const expectedAction = buildProtectiveTriggerExitAction(
            sessionId, command, reproduced, command.expectedRemainingQuantity, storedAction.sequence,
          );
          const recoveredEntry = persisted.actions.find((action) => action.kind === 'entry'
            && action.tradeId === command.expectedTradeId);
          const recoveredSide = recoveredEntry?.kind === 'entry' ? recoveredEntry.side : undefined;
          const siblingCancellations = persisted.protectionEvents.filter((event) => {
            if (event.kind !== 'CANCELLED' || event.eventUtcMs !== reproduced.decisionUtcMs
              || event.protectiveOrderId === command.protectiveOrderId) return false;
            return persisted.protectionEvents.some((origin) => origin.kind === 'CREATED'
              && origin.protectiveOrderId === event.protectiveOrderId
              && origin.tradeId === command.expectedTradeId);
          });
          const siblingRecovered = command.expectedSiblingProtectiveOrderId === null
            ? siblingCancellations.length === 0
            : siblingCancellations.length === 1
              && siblingCancellations[0].protectiveOrderId === command.expectedSiblingProtectiveOrderId;
          if (canonicalActionEqual(storedAction, expectedAction)
            && recoveredSide === command.expectedSide && siblingRecovered) {
            return { ok: true, value: cloneSession(persisted), idempotent: true };
          }
          return failProtectiveTrigger('id_collision');
        }
        // Any partial or divergent reuse of either stable identity is a
        // collision. A command never repairs or retargets durable history.
        if (storedAction !== undefined || filledByAction !== undefined
          || triggerTerminal?.kind === 'FILLED') return failProtectiveTrigger('id_collision');
        if (triggerTerminal !== undefined) return failProtectiveTrigger('invalid_protection');
        if (persisted.revision !== expectedRevision) return failProtectiveTrigger('stale_revision');

        let next: BacktestSession;
        try { next = appendProtectiveTrigger(persisted, command, updatedAt); }
        catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message === 'protective_trigger_mismatch') {
            return failProtectiveTrigger('protective_trigger_mismatch');
          }
          if (message === 'stale_revision') return failProtectiveTrigger('stale_revision');
          return failProtectiveTrigger('invalid_protection');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok
          ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) }
          : write;
      });
    },

    placePendingOrder(sessionId: string, expectedRevision: number, order: PendingOrderPlacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingPlaceResult> {
      return lockedPlace(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failPlace('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(order.orderId)) return failPlace('invalid_order');
        // Recovery is decided BEFORE the frontier guard AND the revision check,
        // exactly as appendAction does: a write that landed but reported
        // 'outcome_unknown' has already advanced the revision, and the frontier
        // may since have moved past this order's own creation cursor. Checking
        // either first would reject the very command it is recovering.
        const existing = persisted.orderEvents.find((event) => event.orderId === order.orderId);
        if (existing !== undefined) {
          const sameTerms = existing.kind === 'created' && existing.eventUtcMs === progress.cursorUtcMs
            && existing.type === order.type && existing.price === order.price && existing.quantity === order.quantity;
          if (!sameTerms) return failPlace('id_collision');
          return order.capturedReferencePrice !== undefined && isPendingOrderPriceSemanticallyValid(
            order.type, order.price, order.capturedReferencePrice)
            ? { ok: true, value: cloneSession(persisted), idempotent: true } : failPlace('invalid_order');
        }
        if (order.capturedReferencePrice === undefined || !isPendingOrderPriceSemanticallyValid(
          order.type, order.price, order.capturedReferencePrice)) return failPlace('invalid_order');
        // Only a genuinely NEW placement is fenced. Equality is legal.
        if (progress.cursorUtcMs < persisted.conditionalOrderFrontierUtcMs) {
          return failPlace('behind_frontier', 'The Replay cursor is behind resolved pending-order history.');
        }
        if (persisted.revision !== expectedRevision) return failPlace('stale_revision');
        let next: BacktestSession;
        try { next = appendPendingOrderCreated(persisted, order, progress, updatedAt); }
        catch (error) {
          return failPlace(error instanceof Error && error.message === 'behind_frontier'
            ? 'behind_frontier' : 'invalid_order');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    /**
     * The frontier advance. It is NOT `updateSession`: that helper stamps a new
     * `updatedAt` and this command must preserve the stored one exactly.
     */
    advanceConditionalOrderFrontier(sessionId: string, expectedRevision: number, targetUtcMs: number): Promise<BacktestRepositoryResult<BacktestSession>> {
      return locked(async () => {
        if (!Number.isSafeInteger(targetUtcMs) || targetUtcMs < 0) return fail('invalid_session', 'The frontier target is not a canonical instant.');
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return fail('not_found');
        const persisted = envelope.sessions[sessionId];
        // The postcondition is already met, so there is nothing to write and no
        // revision to burn. Decided BEFORE the revision and status checks, for
        // the same reason every other command decides recovery first: an
        // ambiguous write that actually landed must be recognizable.
        //
        // This success proves the FRONTIER only. It is never evidence that the
        // session still carries the semantics the caller classified, so the
        // controller re-classifies the returned session unconditionally.
        if (persisted.conditionalOrderFrontierUtcMs >= targetUtcMs) {
          return { ok: true, value: cloneSession(persisted), idempotent: true };
        }
        if (persisted.status === 'completed') return fail('invalid_session', 'Completed sessions are immutable.');
        if (persisted.revision !== expectedRevision) return fail('stale_revision');
        let next: BacktestSession;
        try { next = advanceConditionalOrderFrontier(persisted, targetUtcMs); }
        catch { return fail('invalid_session'); }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    cancelPendingOrder(sessionId: string, expectedRevision: number, orderId: string, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingCancelResult> {
      return lockedCancel(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failCancel('not_found');
        const persisted = envelope.sessions[sessionId];
        if (!isUuid(orderId)) return failCancel('invalid_order');
        const events = persisted.orderEvents.filter((event) => event.orderId === orderId);
        if (!events.some((event) => event.kind === 'created')) return failCancel('invalid_order');
        const terminal = events.find((event) => event.kind !== 'created');
        if (terminal !== undefined) {
          // Only a cancellation at THIS retry's captured cursor proves this
          // command succeeded. Already cancelled at another instant, or filled,
          // is a different outcome and is never reported as this caller's success.
          // Decided BEFORE the frontier guard: a cancellation that already landed
          // stays recoverable however the frontier has moved since.
          return terminal.kind === 'cancelled' && terminal.eventUtcMs === progress.cursorUtcMs
            ? { ok: true, value: cloneSession(persisted), idempotent: true } : failCancel('invalid_order');
        }
        // Terminalizing BEYOND certified history could bury an unresolved
        // trigger inside `(F, K]` forever, because CANCELLED is final. The
        // caller must certify through K first.
        if (progress.cursorUtcMs > persisted.conditionalOrderFrontierUtcMs) {
          return failCancel('frontier_unresolved', 'Pending history is not resolved through the cancellation instant.');
        }
        if (persisted.revision !== expectedRevision) return failCancel('stale_revision');
        let next: BacktestSession;
        try { next = appendPendingOrderCancelled(persisted, orderId, progress, updatedAt); }
        catch (error) {
          return failCancel(error instanceof Error && error.message === 'frontier_unresolved'
            ? 'frontier_unresolved' : 'invalid_order');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    /**
     * B2e-e — replaces one working pending order's PRICE as ONE logical mutation.
     *
     * The read happens INSIDE the shared lock and the whole envelope is written
     * exactly once, carrying CANCELLED O1 and CREATED O2 together; no state
     * holding only one half is ever emitted, and exactly one revision is burned.
     *
     * ── THE EXACT REPLACEMENT PREDICATE ────────────────────────────
     * Our replacement has ALREADY LANDED if and only if the fresh stored history
     * proves all five of:
     *
     *   1. O1's terminal event is CANCELLED, at exactly this command's cursor
     *   2. a CREATED event exists for OUR O2 uuid, at exactly that same cursor
     *   3. that O2's price is exactly our candidate
     *   4. that O2's type equals O1's stored CREATED type
     *   5. that O2's quantity equals O1's stored CREATED quantity
     *
     * O2 may SINCE have been filled or cancelled by anyone; that is later
     * history and says nothing about whether this pair landed, so it is
     * deliberately not consulted. Nothing else is evidence either — not the
     * revision, not `updatedAt`, not whether anything is currently working.
     *
     * Ordering is load-bearing and is pinned by tests: exact-pair recovery is
     * decided AFTER basic identity validity but BEFORE the frontier guards and
     * the revision check alike, because a write that landed but reported
     * 'outcome_unknown' has already advanced the revision AND may have moved the
     * frontier past this command's own cursor — checking either first would
     * reject the very command it is recovering.
     */
    replacePendingOrder(sessionId: string, expectedRevision: number, replacement: PendingOrderReplacement, progress: SessionProgress, updatedAt: string): Promise<BacktestPendingReplaceResult> {
      return lockedReplace(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failReplace('not_found');
        const persisted = envelope.sessions[sessionId];
        // Caller identity is proven before anything is probed, so a malformed id
        // can never be mistaken for a landed replacement or a collision.
        if (!isUuid(replacement.orderId) || !isUuid(replacement.newOrderId)
          || replacement.orderId === replacement.newOrderId) return failReplace('invalid_order');
        const created = persisted.orderEvents.find(
          (event): event is PendingOrderCreatedEvent => event.kind === 'created' && event.orderId === replacement.orderId,
        );
        // O1 has no stored CREATED terms here, so nothing can be preserved from
        // it and no replacement of it could ever have landed.
        if (created === undefined) return failReplace('invalid_order');
        const terminal = persisted.orderEvents.find(
          (event) => event.kind !== 'created' && event.orderId === replacement.orderId);
        const replacementEvents = persisted.orderEvents.filter((event) => event.orderId === replacement.newOrderId);
        if (replacementEvents.length > 0) {
          const recreated = replacementEvents.find(
            (event): event is PendingOrderCreatedEvent => event.kind === 'created');
          const landed = terminal !== undefined && terminal.kind === 'cancelled'
            && terminal.eventUtcMs === progress.cursorUtcMs
            && recreated !== undefined && recreated.eventUtcMs === progress.cursorUtcMs
            && recreated.price === replacement.price
            && recreated.type === created.type
            && recreated.quantity === created.quantity;
          // Our uuid is present under terms we did not command. That is a real
          // identity conflict and is never reported as this caller's success.
          if (!landed) return failReplace('id_collision');
          return replacement.capturedReferencePrice !== undefined && isPendingOrderPriceSemanticallyValid(
            created.type, replacement.price, replacement.capturedReferencePrice)
            ? { ok: true, value: cloneSession(persisted), idempotent: true } : failReplace('invalid_order');
        }
        if (replacement.capturedReferencePrice === undefined || !isPendingOrderPriceSemanticallyValid(
          created.type, replacement.price, replacement.capturedReferencePrice)) return failReplace('invalid_order');
        // Not our landed pair, so O1 must genuinely still be the working order.
        // Terminal and unknown orders alike simply are not working, and this
        // command never substitutes whatever is working in O1's place.
        if (terminal !== undefined) return failReplace('invalid_order');
        if (!workingPendingOrders(persisted).some((order) => order.orderId === replacement.orderId)) {
          return failReplace('invalid_order');
        }
        // A replacement is a cancellation AND a placement, so BOTH released
        // frontier guards apply and only equality survives them.
        if (progress.cursorUtcMs < persisted.conditionalOrderFrontierUtcMs) {
          return failReplace('behind_frontier', 'The Replay cursor is behind resolved pending-order history.');
        }
        if (progress.cursorUtcMs > persisted.conditionalOrderFrontierUtcMs) {
          return failReplace('frontier_unresolved', 'Pending history is not resolved through the replacement instant.');
        }
        if (persisted.revision !== expectedRevision) return failReplace('stale_revision');
        let next: BacktestSession;
        try { next = appendPendingOrderReplaced(persisted, replacement, progress, updatedAt); }
        catch (error) {
          const message = error instanceof Error ? error.message : '';
          return failReplace(message === 'behind_frontier' || message === 'frontier_unresolved'
            ? message : 'invalid_order');
        }
        const nextEnvelope = { ...envelope, sessions: { ...envelope.sessions, [sessionId]: next } };
        const write = verifiedWrite(nextEnvelope);
        return write.ok ? { ok: true, value: cloneSession(write.value.sessions[sessionId]) } : write;
      });
    },

    /**
     * Fills one working pending order as ONE logical mutation.
     *
     * The read happens INSIDE the shared lock, so every classification below —
     * cancelled, filled, unknown, stale — reflects the bytes as they stand at
     * this moment, not as a scanner saw them before the lock was granted. The
     * whole envelope is written exactly once, carrying both halves of the fill
     * together; no state holding only one half is ever emitted.
     *
     * Ordering is load-bearing and is pinned by tests: exact-pair recovery is
     * decided BEFORE identity collisions, terminal-order classification, the
     * active-session requirement and the revision check alike, because a write
     * that landed but reported 'outcome_unknown' has already advanced the
     * revision and may since have been followed by other legal history.
     */
    appendPendingFill(sessionId: string, expectedRevision: number, command: PendingOrderFill, updatedAt: string): Promise<BacktestPendingFillResult> {
      return lockedFill(async () => {
        const read = readExisting();
        if (!read.ok) return read;
        const envelope = read.value;
        if (envelope === null || envelope.sessions[sessionId] === undefined) return failFill('not_found');
        const persisted = envelope.sessions[sessionId];
        // Caller identity is proven before anything is probed, so a malformed id
        // can never be mistaken for a duplicate or a collision.
        if (!isUuid(command.orderId)) return failFill('invalid_order');
        if (!isUuid(command.actionId) || !isUuid(command.tradeId)) return failFill('invalid_action');
        const created = persisted.orderEvents.find(
          (event): event is PendingOrderCreatedEvent => event.kind === 'created' && event.orderId === command.orderId,
        );
        const terminal = persisted.orderEvents.find((event) => event.kind !== 'created' && event.orderId === command.orderId);
        if (terminal !== undefined && terminal.kind === 'filled' && terminal.actionId === command.actionId) {
          if (created === undefined) return failFill('corrupt', 'Stored Replay sessions failed validation.');
          const stored = persisted.actions.find((candidate) => candidate.actionId === command.actionId);
          // A FILLED event without its Entry is a half-state, which the reader
          // already rejects as corrupt; the command never repairs stored bytes.
          if (stored === undefined) return failFill('corrupt', 'Stored Replay sessions failed validation.');
          const decision = resolvePendingFillDecision(created, command.bar);
          if (decision === null) return failFill('pending_trigger_mismatch');
          // The STORED sequence, never a recomputed one: later legal actions may
          // have advanced actions.length since this fill landed.
          const expected = buildPendingFillEntryAction(created, command, sessionId, decision, stored.sequence);
          if (canonicalActionEqual(stored, expected)) return { ok: true, value: cloneSession(persisted), idempotent: true };
          // The caller holds the right actionId but cannot reproduce the stored
          // fill. A divergent decision means the wrong bar; an identical one
          // means divergent caller identity or metadata.
          return stored.fill.basis === PENDING_ORDER_FILL_BASIS
            && stored.fill.price === decision.price
            && stored.fill.sourceBarStartUtcMs === decision.sourceBarStartUtcMs
            && stored.fill.sourceBarCloseUtcMs === decision.sourceBarCloseUtcMs
            && stored.fill.decisionUtcMs === decision.decisionUtcMs
            ? failFill('id_collision') : failFill('pending_trigger_mismatch');
        }
        // Not the exact pair, so every remaining use of this actionId is a
        // conflict. Action identity outranks terminal-order classification.
        if (persisted.actions.some((candidate) => candidate.actionId === command.actionId)
          || persisted.orderEvents.some((event) => event.kind === 'filled' && event.actionId === command.actionId)) {
          return failFill('id_collision');
        }
        // A new pending fill opens a new trade, so it may never reuse a tradeId
        // this session has already traded.
        if (persisted.actions.some((candidate) => candidate.tradeId === command.tradeId)) return failFill('id_collision');
        // Unknown, cancelled, or filled under another identity: never resurrected.
        if (created === undefined || terminal !== undefined) return failFill('invalid_order');
        // Defence in depth. Valid storage cannot hold a completed session with a
        // working order, so this is unreachable through the reader; the pure
        // transform is where the status precondition is proven.
        if (persisted.status !== 'active') return failFill('invalid_order');
        if (persisted.revision !== expectedRevision) return failFill('stale_revision');
        let next: BacktestSession;
        try { next = appendPendingOrderFill(persisted, command, updatedAt); }
        catch (error) {
          return failFill(error instanceof Error && error.message === 'pending_trigger_mismatch'
            ? 'pending_trigger_mismatch' : 'invalid_order');
        }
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
