import { DAY_MS, MINUTE_MS, type HistoricalBar, type HistoricalSeriesIdentity } from '@apptypes/marketData.js';
import type { HistoricalBarReader } from './historicalBarReader.js';
import { type ReplayCanonicalCaptureResult, type ReplaySnapshot, type ReplayTimeframe } from '@apptypes/replay.js';
import type { BacktestSessionSeries, ExecutionFill } from '@apptypes/backtestSession.js';
import { deriveReplayBars } from '@calculations/htfDerivation.js';
import { isReplaySpeed, projectReplayCursor } from '@calculations/replayClock.js';
import { mergeBarsInsertIfAbsent, revealClosedBars } from '@calculations/replayReveal.js';
import {
  currentRevealedBarStart, previousCommittedDayStart, previousExistingBarStart,
} from '@calculations/replayStepBack.js';
import {
  beginAuthoritativeOperation, canCommitAuthoritative, canCommitPrefetch,
  capturePrefetchAuthority, createAuthority, enterImportBarrier, markCommitted,
  replaceWindow, settleImportBarrier, type AuthorityToken,
} from '@calculations/replayAuthority.js';

const INITIAL_DAYS = 2;
const EXTENSION_DAYS = 1;
const RETENTION_DAYS = 5;
const PREFETCH_TRIGGER_MS = 30 * MINUTE_MS;

/**
 * B2e-c2 — the minimum WALL-CLOCK gap between two resolved playback
 * publications while a forward resolver is installed.
 *
 * This is a performance/UX policy and NOTHING else. It is not a canonical
 * market-time boundary, not a bar cadence, not an alignment assumption, and
 * not a claim that no bar exists between two ticks. Correctness does not
 * depend on its value: coalescing changes only the SIZE and FREQUENCY of the
 * proposed intervals, never which milliseconds are resolved. Consecutive
 * resolved intervals still tile `(A0,B0] (B0,B1] ...` with no gap and no
 * overlap, because each one's published target becomes the next one's `A`.
 */
const FORWARD_RESOLUTION_CADENCE_MS = 100;

/**
 * B2e-c2 — the runtime-facing outcome of resolving one proposed FORWARD
 * canonical movement.
 *
 * `settled` reports that the movement was canonically resolved AT `cursorUtcMs`
 * — any cursor inside `(previousCursorUtcMs, targetCursorUtcMs]`, the proposed
 * target itself included. The runtime stops there and publishes nothing beyond
 * it. `abort` reports that the interval could not be resolved truthfully, and
 * the runtime stays where it was.
 */
export type ForwardResolution =
  | { kind: 'proceed' }
  | { kind: 'settled'; cursorUtcMs: number }
  | { kind: 'abort' };

/**
 * The nullable forward-resolution port.
 *
 * It receives ONLY the canonical cursor interval `(previousCursorUtcMs,
 * targetCursorUtcMs]`. It is deliberately not told which movement proposed it,
 * and it is handed no order, no bar, no repository and no session state: this
 * runtime resolves canonical movement, it does not know what a pending order
 * is. When no resolver is installed every released path is untouched.
 */
export type ForwardResolver = (
  previousCursorUtcMs: number,
  targetCursorUtcMs: number,
) => Promise<ForwardResolution>;

export interface ReplayRuntimeDependencies {
  openReader: () => Promise<HistoricalBarReader>;
  monotonicNow?: () => number;
  requestFrame?: (callback: (time: number) => void) => number;
  cancelFrame?: (id: number) => void;
  visibility?: {
    isHidden: () => boolean;
    add: (listener: () => void) => void;
    remove: (listener: () => void) => void;
  };
}

export type ReplayMutationResult =
  | { ok: true; message?: string }
  | { ok: false; reason: string; message?: string };

export interface ReplayRuntime {
  attach(): void;
  detach(): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): ReplaySnapshot;
  selectSeries(series: HistoricalSeriesIdentity): void;
  resumeSession(series: HistoricalSeriesIdentity, cursorUtcMs: number): Promise<boolean>;
  /**
   * B2d Phase 7A — NAVIGATION OUTCOME CONTRACT.
   *
   * The four navigation commands below report whether the requested navigation
   * was applied and published. Each value is a fact this runtime already
   * computes — `startReestablish`'s commit decision, the next-bar selection, the
   * predecessor settle — surfaced instead of discarded; no navigation algorithm,
   * clock or error model is added to produce it.
   *
   * The boolean says ONLY that. It does not claim that historical storage is
   * healthy, that a progress checkpoint was written, that execution is allowed,
   * that the chart overlay is eligible, or that the session is mutable: those
   * domains keep their own authorities.
   */
  setTimeframe(timeframe: ReplayTimeframe): boolean;
  setSpeed(speed: number): boolean;
  play(): void;
  pause(): void;
  goTo(utcMs: number): Promise<boolean>;
  stepForward(): Promise<boolean>;
  stepBackward(): Promise<boolean>;
  runImport(series: HistoricalSeriesIdentity, mutation: () => Promise<ReplayMutationResult>): Promise<ReplayMutationResult>;
  beginExecutionCommand(series: BacktestSessionSeries): ReplayCanonicalCaptureResult & ({ ok: true; fill: ExecutionFill } | { ok: false });
  beginCompletionCommand(series: BacktestSessionSeries): ReplayCanonicalCaptureResult;
  /**
   * B2e-d — the PENDING-ORDER command seam.
   *
   * Deliberately the SAME `'action'` barrier the released execution commands
   * publish, and deliberately NOT a new `canonicalBarrier` value: nothing
   * downstream distinguishes a pending-order command from any other manual one,
   * and a fourth barrier value would fork every existing barrier check.
   *
   * It differs from `beginExecutionCommand` in exactly one way — no fill quote
   * is required. A pending order carries its OWN price, so a stale or missing
   * revealed close is irrelevant to it and rejecting a placement for
   * 'stale_quote' would be untruthful. Everything else is identical: the
   * semantic cursor is frozen, Replay is paused, and the existing
   * `releaseCanonicalCommand` is what clears it.
   */
  beginPendingOrderCommand(series: BacktestSessionSeries): ReplayCanonicalCaptureResult;
  /** Protective create/cancel command using the existing no-fill action barrier. */
  beginProtectiveOrderCommand(series: BacktestSessionSeries): ReplayCanonicalCaptureResult;
  releaseCanonicalCommand(): void;
  setSessionSafetyBlock(blocked: boolean): void;
  setSessionMutationBlocked(blocked: boolean): void;
  setSessionSeriesLock(series: HistoricalSeriesIdentity | null): void;
  /**
   * Install or remove the forward-resolution port. Installing or removing it
   * while idle publishes nothing. Doing either while a resolution is in flight
   * cancels that resolution FAIL-CLOSED: neither the old port's late answer nor
   * any reestablish already launched for its resolved cursor can publish, the
   * cursor stays where it was, and the runtime settles paused and not loading —
   * a cancelled read never clears its own `loading`, so the cancellation does.
   */
  setForwardResolver(resolver: ForwardResolver | null): void;
}

function utcDayStart(utcMs: number): number { return Math.floor(utcMs / DAY_MS) * DAY_MS; }

export function createReplayRuntime(deps: ReplayRuntimeDependencies): ReplayRuntime {
  const authority = createAuthority();
  const buffer = new Map<number, HistoricalBar>();
  const listeners = new Set<() => void>();
  const perfNow = deps.monotonicNow ?? (() => performance.now());
  const requestFrame = deps.requestFrame ?? ((cb) => requestAnimationFrame(cb));
  const cancelFrame = deps.cancelFrame ?? ((id) => cancelAnimationFrame(id));
  const visibility = deps.visibility ?? {
    isHidden: () => document.hidden,
    add: (listener) => document.addEventListener('visibilitychange', listener),
    remove: (listener) => document.removeEventListener('visibilitychange', listener),
  };

  let reader: HistoricalBarReader | null = null;
  let attached = false;
  let attachEpoch = 0;
  let pendingReestablish = true;
  let frameId: number | null = null;
  let resumeAfterVisibility = false;
  let activePrefetch: { edgeUtcMs: number } | null = null;
  let completedPrefetchEdgeUtcMs: number | null = null;
  let sessionSafetyBlocked = false;
  let sessionMutationBlocked = false;
  let sessionSeriesLock: HistoricalSeriesIdentity | null = null;
  let forwardResolver: ForwardResolver | null = null;
  /**
   * The single in-flight forward resolution, or null. Object IDENTITY is the
   * stale-completion token — the same pattern `prefetch` already uses for its
   * attempt — so no second generation counter is introduced. It carries the
   * lifecycle epoch and an existing session/window authority token, which is
   * what stops a late completion publishing into a newer runtime authority.
   */
  let activeResolution: { epoch: number; token: AuthorityToken } | null = null;
  let state: ReplaySnapshot = {
    series: { root: 'NQ', expiryYear: new Date().getUTCFullYear(), expiryMonth: 3, timeframe: '1m' },
    nowUtcMs: Date.now(), speed: 1, timeframe: '1m', playState: 'paused', bars: [],
    availability: { available: false }, coverageStartUtcMs: null, coverageEndUtcMs: null,
    loading: false, importing: false, error: null, canonicalBarrier: null,
  };
  let anchor = { cursorUtcMs: state.nowUtcMs, perfMs: 0, speed: state.speed };

  function publish(patch: Partial<ReplaySnapshot> = {}): void {
    state = { ...state, ...patch };
    const revealed = revealClosedBars(
      buffer.values(), state.nowUtcMs,
      state.coverageStartUtcMs ?? Number.NEGATIVE_INFINITY,
      state.coverageEndUtcMs ?? Number.POSITIVE_INFINITY,
    );
    state = { ...state, bars: deriveReplayBars(revealed, state.timeframe) };
    if (attached) listeners.forEach((listener) => listener());
  }

  function reanchor(): void {
    anchor = { cursorUtcMs: state.nowUtcMs, perfMs: perfNow(), speed: state.speed };
  }

  function seriesMatches(series: BacktestSessionSeries): boolean {
    return state.series.root === series.root && state.series.expiryYear === series.expiryYear
      && state.series.expiryMonth === series.expiryMonth && state.series.timeframe === series.timeframe;
  }

  function allowedBySessionSeries(series: HistoricalSeriesIdentity): boolean {
    return sessionSeriesLock === null || (sessionSeriesLock.root === series.root
      && sessionSeriesLock.expiryYear === series.expiryYear && sessionSeriesLock.expiryMonth === series.expiryMonth
      && sessionSeriesLock.timeframe === series.timeframe);
  }

  /*
   * B2e-c2 — while a forward resolution is in flight the replay CLOCK is
   * suspended: the scan's wall-clock duration is not replay time, so no
   * elapsed perf time may be projected into the cursor across it. This is the
   * only reason `settleAndPause` grows a condition; every released caller
   * reaches it with no resolution in flight and is unaffected.
   */
  function settleAndPause(): void {
    if (state.playState === 'playing' && !visibility.isHidden() && activeResolution === null) {
      const projected = projectReplayCursor(anchor, perfNow());
      const end = state.availability.available && state.availability.observedLastUtcMs !== undefined
        ? state.availability.observedLastUtcMs + MINUTE_MS : projected;
      state = { ...state, nowUtcMs: Math.min(projected, end), playState: 'paused' };
    } else if (state.playState !== 'paused') state = { ...state, playState: 'paused' };
    resumeAfterVisibility = false;
    reanchor();
  }

  function beginCanonical(kind: 'action' | 'completion', series: BacktestSessionSeries, fillRequired: boolean): ReplayCanonicalCaptureResult {
    if (state.canonicalBarrier !== null) return { ok: false, reason: 'command_pending' };
    if (sessionSafetyBlocked || sessionMutationBlocked) return { ok: false, reason: 'not_ready' };
    settleAndPause();
    publish();
    if (!attached || state.loading || state.importing || state.error !== null) return { ok: false, reason: 'not_ready' };
    if (!seriesMatches(series)) return { ok: false, reason: 'series_mismatch' };
    const progress = { cursorUtcMs: state.nowUtcMs, displayTimeframe: state.timeframe, speed: state.speed } as const;
    if (!fillRequired) {
      publish({ canonicalBarrier: kind });
      return { ok: true, progress };
    }
    const candidates = [...buffer.values()].filter((bar) => bar.t + MINUTE_MS <= state.nowUtcMs)
      .sort((a, b) => b.t - a.t);
    const source = candidates[0];
    if (source === undefined) return { ok: false, reason: 'no_closed_bar' };
    const ageMs = state.nowUtcMs - (source.t + MINUTE_MS);
    if (ageMs < 0 || ageMs >= MINUTE_MS) return { ok: false, reason: 'stale_quote' };
    const fill: ExecutionFill = {
      decisionUtcMs: state.nowUtcMs, sourceBarStartUtcMs: source.t,
      sourceBarCloseUtcMs: source.t + MINUTE_MS, price: source.c, basis: 'revealed_1m_close',
    };
    publish({ canonicalBarrier: kind });
    return { ok: true, progress, fill };
  }

  function lifecycleCurrent(epoch: number): boolean { return attached && attachEpoch === epoch; }

  /**
   * B2e-c2 — ENTER the non-advancing forward-resolution barrier.
   *
   * Deliberately NOT `beginCanonical`/`settleAndPause`: those project the
   * playing perf clock into `nowUtcMs` before publishing their barrier, which
   * would move the very cursor `A` the resolver is about to be told about.
   * This entry publishes the barrier at the ALREADY-PUBLISHED cursor and
   * touches neither `nowUtcMs` nor the anchor.
   *
   * ── SUPERSEDING OLDER AUTHORITATIVE WORK ───────────────────────
   * Freezing the cursor is not enough on its own. An authoritative operation
   * that started EARLIER — a `startReestablish` still awaiting its reader, or
   * a coverage extension — would otherwise keep a valid token, commit, and
   * publish a cursor straight through the barrier, which is exactly the
   * unresolved forward movement this seam exists to prevent. Released code
   * tolerated that only because a second navigation superseded the first by
   * bumping the OPERATION generation; awaiting a resolver instead of starting
   * a read removed that supersession, so it is restored here explicitly.
   *
   * Two different authority dimensions are used, and the split is load-bearing:
   *   - the OPERATION generation is bumped to invalidate everything older;
   *   - ownership is held as a session/window (prefetch-kind) token, because
   *     this operation's own child `startReestablish` legitimately bumps the
   *     operation generation again and must not thereby disown its parent.
   */
  function beginForwardResolution(): { epoch: number; token: AuthorityToken } | null {
    if (state.canonicalBarrier !== null || activeResolution !== null) return null;
    const token = capturePrefetchAuthority(authority);
    if (token === null) return null;                     // an import barrier owns the runtime
    beginAuthoritativeOperation(authority);              // older authoritative work can no longer commit
    const record = { epoch: attachEpoch, token };
    activeResolution = record;
    // `loading` is settled in the publish that immediately follows the bump
    // above, and that placement is what makes it ownership-safe rather than a
    // blind reset — see SETTLING A SUPERSEDED LOAD below. A read superseded by
    // that bump may still be physically in flight, but it can no longer publish
    // anything, including the `loading: false` that would have cleared its own
    // flag.
    publish({ canonicalBarrier: 'pending_fill', loading: false });
    // `publish` notifies subscribers SYNCHRONOUSLY, and a subscriber may call
    // `setForwardResolver` from inside that notification. Re-check ownership
    // before the caller invokes its captured resolver, so the callback-entry
    // invariant is structural rather than a property of today's subscribers.
    if (forwardResolutionCurrent(record)) return record;
    endForwardResolution(record);                        // ownership-checked; a no-op once cancelled
    return null;
  }

  /** Whether `record` may still publish: it still owns the barrier, and neither the lifecycle nor the session/window authority has moved on. */
  function forwardResolutionCurrent(record: { epoch: number; token: AuthorityToken }): boolean {
    return activeResolution === record && state.canonicalBarrier === 'pending_fill'
      && lifecycleCurrent(record.epoch) && canCommitPrefetch(authority, record.token).ok;
  }

  /** Release, but only the barrier this record actually owns — never a newer one. */
  function endForwardResolution(record: { epoch: number; token: AuthorityToken }): void {
    if (activeResolution !== record) return;
    activeResolution = null;
    if (state.canonicalBarrier === 'pending_fill') publish({ canonicalBarrier: null });
  }

  /*
   * ── SETTLING A SUPERSEDED LOAD ─────────────────────────────────
   *
   * `loading: true` is published by `startReestablish` alone, and cleared by
   * whichever read completes. A read that loses authority instead exits
   * through `abortReestablish`, which for `'superseded'` publishes nothing at
   * all — so every read this checkpoint supersedes would otherwise strand
   * `loading: true` forever, blocking `play`, Step Backward and every canonical
   * capture behind a flag no one will ever clear.
   *
   * Both places that bump the operation generation therefore also publish
   * `loading: false`, in the publish immediately following their
   * `beginAuthoritativeOperation` call, and that placement is the whole safety
   * argument. Nothing observable runs in between — the bump neither awaits nor
   * calls back — so at that point every outstanding authoritative read has just
   * been superseded and will clear nothing, and no newer read can have started.
   * A settlement deferred to the losing read's own late completion would have
   * neither property, and could clear a `loading` that a NEWER read had since
   * taken ownership of.
   *
   * This reuses the existing authority generation and adds no load-ownership
   * bookkeeping: the authority record cannot answer "is a read outstanding?"
   * on its own — a never-committed operation leaves `lastCommittedOp` behind
   * exactly like an aborted one — so ownership is established by WHERE the
   * settlement happens rather than by new state.
   */

  /**
   * CANCEL the in-flight forward resolution and everything it owns.
   *
   * Dropping the ownership record alone would not be enough: by this point the
   * operation may already have launched a barrier-held `startReestablish` for
   * its resolved cursor, and that child still holds a committable token. The
   * operation generation is therefore bumped here too, which is what makes the
   * child's own commit check fail and its late completion inert.
   *
   * `activeResolution !== null` implies the barrier is `'pending_fill'` — only
   * this pair sets it, `releaseCanonicalCommand` cannot clear it, and every
   * manual canonical capture is rejected while it is held — so clearing the
   * barrier here can never discard another owner's.
   */
  function cancelForwardResolution(patch: Partial<ReplaySnapshot> = {}): boolean {
    if (activeResolution === null) return false;
    activeResolution = null;
    beginAuthoritativeOperation(authority);
    publish({ ...patch, canonicalBarrier: null, loading: false });
    return true;
  }

  /** Fail closed at the current cursor: settle paused without projecting the suspended clock. */
  function abortForwardMovement(): void {
    publish({ playState: 'paused' });
    reanchor();
  }

  /**
   * Await the port and reduce whatever it returns to something the runtime can
   * act on. A throw is an ABORT, and so is any settled cursor the runtime
   * cannot structurally trust: `A < T <= B` over safe integers, with `T === B`
   * accepted. Minute alignment is deliberately NOT required — canonical bar
   * starts carry no such invariant.
   */
  async function resolveForward(
    resolver: ForwardResolver, previousCursorUtcMs: number, targetCursorUtcMs: number,
  ): Promise<ForwardResolution> {
    let result: ForwardResolution;
    try { result = await resolver(previousCursorUtcMs, targetCursorUtcMs); }
    catch { return { kind: 'abort' }; }
    if (result?.kind === 'proceed') return result;
    if (result?.kind === 'settled') {
      const cursorUtcMs = result.cursorUtcMs;
      return Number.isSafeInteger(cursorUtcMs) && cursorUtcMs > previousCursorUtcMs
        && cursorUtcMs <= targetCursorUtcMs ? result : { kind: 'abort' };
    }
    return { kind: 'abort' };
  }

  async function getReader(): Promise<HistoricalBarReader> {
    if (reader === null) reader = await deps.openReader();
    return reader;
  }

  function classifyAbort(token: AuthorityToken, epoch: number): 'barrier' | 'superseded' | 'lifecycle' | null {
    if (authority.barrierDepth > 0) return 'barrier';
    const decision = canCommitAuthoritative(authority, token);
    if (!decision.ok) return 'superseded';
    if (!lifecycleCurrent(epoch)) return 'lifecycle';
    return null;
  }

  function abortReestablish(reason: 'barrier' | 'superseded' | 'lifecycle'): void {
    if (reason === 'barrier') pendingReestablish = true;
    if (reason === 'lifecycle') {
      pendingReestablish = true;
      requestReestablish();
    }
  }

  async function startReestablish(targetUtcMs?: number, targetSeries: HistoricalSeriesIdentity = state.series): Promise<boolean> {
    if (!attached) { pendingReestablish = true; return false; }
    resumeAfterVisibility = false;
    pendingReestablish = false;
    const epoch = attachEpoch;
    const token = beginAuthoritativeOperation(authority);
    if (token === null) { pendingReestablish = true; return false; }
    publish({ loading: true, error: null });
    let opened: HistoricalBarReader;
    try { opened = await getReader(); }
    catch {
      const reason = classifyAbort(token, epoch);
      if (reason !== null) abortReestablish(reason);
      else publish({ loading: false, playState: 'paused', error: 'Market-data storage could not be opened.' });
      return false;
    }
    let aborted = classifyAbort(token, epoch);
    if (aborted !== null) { abortReestablish(aborted); return false; }
    let availability;
    try { availability = await opened.getLocalAvailability(targetSeries); }
    catch {
      const reason = classifyAbort(token, epoch);
      if (reason !== null) abortReestablish(reason);
      else publish({ loading: false, playState: 'paused', error: 'Historical availability could not be read.' });
      return false;
    }
    aborted = classifyAbort(token, epoch);
    if (aborted !== null) { abortReestablish(aborted); return false; }

    let cursor = targetUtcMs ?? state.nowUtcMs;
    if (availability.available && state.coverageStartUtcMs === null && targetUtcMs === undefined
      && (cursor < availability.observedFirstUtcMs || cursor > availability.observedLastUtcMs + MINUTE_MS)) {
      cursor = availability.observedFirstUtcMs + MINUTE_MS;
    }
    const fromUtcMs = utcDayStart(cursor);
    const toUtcMs = fromUtcMs + INITIAL_DAYS * DAY_MS;
    let result;
    try { result = await opened.readBars({ series: targetSeries, fromUtcMs, toUtcMs }); }
    catch {
      const reason = classifyAbort(token, epoch);
      if (reason !== null) abortReestablish(reason);
      else publish({ loading: false, playState: 'paused', error: 'Historical bars could not be read.' });
      return false;
    }
    aborted = classifyAbort(token, epoch);
    if (aborted !== null) { abortReestablish(aborted); return false; }
    const decision = markCommitted(authority, token);
    if (!decision.ok) return false;
    if (!result.ok) {
      publish({ loading: false, playState: 'paused', error: result.reason === 'series_unavailable'
        ? 'This historical series is unavailable.' : result.message,
        availability: availability.available ? availability : { available: false } });
      return false;
    }
    buffer.clear();
    activePrefetch = null;
    completedPrefetchEdgeUtcMs = null;
    mergeBarsInsertIfAbsent(buffer, result.bars);
    reanchor();
    publish({ series: targetSeries, nowUtcMs: cursor, loading: false, error: null, playState: 'paused',
      coverageStartUtcMs: fromUtcMs, coverageEndUtcMs: toUtcMs,
      availability: availability.available ? availability : { available: false } });
    return true;
  }

  function requestReestablish(): void {
    if (!pendingReestablish || !attached || authority.barrierDepth > 0) return;
    void startReestablish();
  }

  async function extendCoverage(resumePlayback = false): Promise<boolean> {
    if (state.coverageEndUtcMs === null || authority.barrierDepth > 0 || !attached) return false;
    const epoch = attachEpoch;
    const token = beginAuthoritativeOperation(authority);
    if (token === null) return false;
    const fromUtcMs = state.coverageEndUtcMs;
    const toUtcMs = fromUtcMs + EXTENSION_DAYS * DAY_MS;
    let opened: HistoricalBarReader;
    try { opened = await getReader(); }
    catch {
      if (classifyAbort(token, epoch) === null) publish({ playState: 'paused', error: 'Market-data storage could not be opened.' });
      return false;
    }
    let aborted = classifyAbort(token, epoch);
    if (aborted !== null) return false;
    let result;
    try { result = await opened.readBars({ series: state.series, fromUtcMs, toUtcMs }); }
    catch {
      if (classifyAbort(token, epoch) === null) publish({ playState: 'paused', error: 'Historical bars could not be read.' });
      return false;
    }
    aborted = classifyAbort(token, epoch);
    if (aborted !== null) return false;
    if (!result.ok || !markCommitted(authority, token).ok) {
      if (!result.ok) publish({ playState: 'paused', error: result.reason === 'series_unavailable' ? 'This historical series is unavailable.' : result.message });
      return false;
    }
    mergeBarsInsertIfAbsent(buffer, result.bars);
    publish({ coverageEndUtcMs: toUtcMs, playState: resumePlayback ? 'playing' : state.playState });
    if (resumePlayback) reanchor();
    return true;
  }

  async function prefetch(): Promise<void> {
    if (activePrefetch !== null || state.coverageEndUtcMs === null || completedPrefetchEdgeUtcMs === state.coverageEndUtcMs
      || authority.barrierDepth > 0 || !attached) return;
    const token = capturePrefetchAuthority(authority);
    if (token === null) return;
    const epoch = attachEpoch;
    const fromUtcMs = state.coverageEndUtcMs;
    const toUtcMs = fromUtcMs + EXTENSION_DAYS * DAY_MS;
    const attempt = { edgeUtcMs: fromUtcMs };
    activePrefetch = attempt;
    try {
      const opened = await getReader();
      if (activePrefetch !== attempt || authority.barrierDepth > 0
        || !canCommitPrefetch(authority, token).ok || !lifecycleCurrent(epoch)) return;
      const result = await opened.readBars({ series: state.series, fromUtcMs, toUtcMs });
      if (activePrefetch === attempt && result.ok && authority.barrierDepth === 0
        && canCommitPrefetch(authority, token).ok && lifecycleCurrent(epoch)) {
        mergeBarsInsertIfAbsent(buffer, result.bars); // buffer-only: coverage/view never advances
        completedPrefetchEdgeUtcMs = fromUtcMs;
      }
    } catch {
      // Prefetch is speculative and buffer-only. An authoritative read
      // owns any user-visible storage failure and retry decision.
    } finally {
      if (activePrefetch === attempt) activePrefetch = null;
    }
  }

  /**
   * The released Step Forward TARGET selection, extracted unchanged so the
   * resolver-installed path can reuse it verbatim rather than restate it.
   *
   * The raw buffer selects the target and nothing else. It is never trigger,
   * candidate or fill authority — a bar's OHLC is not read here, and the
   * canonical scanner behind the resolver port owns every execution decision.
   */
  async function findStepForwardTarget(): Promise<HistoricalBar | undefined> {
    const findNext = () => [...buffer.values()]
      .filter((b) => b.t + MINUTE_MS > state.nowUtcMs
        && state.coverageEndUtcMs !== null && b.t < state.coverageEndUtcMs)
      .sort((a, b) => a.t - b.t)[0];
    let next = findNext();
    while (next === undefined && state.availability.available && state.availability.observedLastUtcMs !== undefined
      && (state.coverageEndUtcMs ?? 0) <= state.availability.observedLastUtcMs) {
      if (!await extendCoverage()) break;
      next = findNext();
    }
    return next;
  }

  // The outcome is the STEP, not the extension: a coverage read that stopped
  // early still reports success when a next bar was already found, and a
  // successful extension that revealed no further bar still reports failure.
  function settleStepForward(next: HistoricalBar | undefined): boolean {
    if (next === undefined) return false;
    publish({ nowUtcMs: next.t + MINUTE_MS, playState: 'paused' });
    reanchor();
    return true;
  }

  function evict(): void {
    const floor = utcDayStart(state.nowUtcMs) - RETENTION_DAYS * DAY_MS;
    for (const t of buffer.keys()) if (t < floor) buffer.delete(t);
  }

  /**
   * The three released playback publications, captured as a value so the exact
   * same effect can be applied either immediately (no resolver) or after a
   * resolution completes — without recomputing the target from a LATER perf
   * clock, which would silently charge the scan's duration to replay time.
   */
  type PlaybackStep = { kind: 'ended' | 'coverage_edge' | 'normal'; cursorUtcMs: number };

  function selectPlaybackStep(cursorUtcMs: number): PlaybackStep {
    const end = state.availability.available && state.availability.observedLastUtcMs !== undefined
      ? state.availability.observedLastUtcMs + MINUTE_MS : null;
    if (end !== null && cursorUtcMs >= end) return { kind: 'ended', cursorUtcMs: end };
    if (state.coverageEndUtcMs !== null && cursorUtcMs >= state.coverageEndUtcMs) {
      return { kind: 'coverage_edge', cursorUtcMs: state.coverageEndUtcMs };
    }
    return { kind: 'normal', cursorUtcMs };
  }

  function applyPlaybackStep(step: PlaybackStep): void {
    if (step.kind === 'ended') {
      publish({ nowUtcMs: step.cursorUtcMs, playState: 'ended' }); reanchor(); return;
    }
    if (step.kind === 'coverage_edge') {
      publish({ nowUtcMs: step.cursorUtcMs, playState: 'paused' }); reanchor(); void extendCoverage(true); return;
    }
    publish({ nowUtcMs: step.cursorUtcMs }); evict();
    if (state.coverageEndUtcMs !== null
      && state.coverageEndUtcMs - step.cursorUtcMs <= PREFETCH_TRIGGER_MS) void prefetch();
  }

  /**
   * B2e-c2 — COALESCED playback resolution.
   *
   * With a resolver installed a frame publishes nothing until the wall-clock
   * cadence has elapsed, then proposes ONE interval for everything crossed
   * since the last publication. The target is captured once, here, and is
   * never recomputed after the await.
   */
  function startPlaybackResolution(
    resolver: ForwardResolver, previousCursorUtcMs: number, step: PlaybackStep,
  ): void {
    const record = beginForwardResolution();
    if (record === null) return;
    void (async () => {
      try {
        const outcome = await resolveForward(resolver, previousCursorUtcMs, step.cursorUtcMs);
        if (!forwardResolutionCurrent(record)) return;   // superseded, detached or torn down
        // A settled run ends paused without an extra stop here: the settled
        // cursor is published paused, and so is every READ failure. The abort
        // classifications publish nothing at all, but each of them means this
        // record no longer owns the runtime, and whatever superseded it — a
        // cancellation, or a newer operation — settles the play state itself.
        if (outcome.kind === 'settled') { await startReestablish(outcome.cursorUtcMs); return; }
        if (outcome.kind === 'abort') { abortForwardMovement(); return; }
        // A user Pause during the scan wins: the published play state is the
        // whole authority, and the interval simply resolves again on resume.
        if (state.playState !== 'playing') return;
        applyPlaybackStep(step);
        // Re-anchor on the RESOLVED cursor at a fresh instant so the scan's
        // duration is discarded rather than counted as elapsed replay time.
        reanchor();
      } finally {
        endForwardResolution(record);
      }
    })();
  }

  function onFrame(): void {
    frameId = null;
    if (!attached) return;
    if (state.playState === 'playing' && !visibility.isHidden() && authority.barrierDepth === 0
      // A held barrier suspends the clock. For a manual canonical command the
      // released `settleAndPause` had already paused playback, so this is
      // inert there; it is load-bearing only for `'pending_fill'`, which
      // deliberately keeps the public play state `'playing'`.
      && state.canonicalBarrier === null
      && (forwardResolver === null || perfNow() - anchor.perfMs >= FORWARD_RESOLUTION_CADENCE_MS)) {
      const cursor = projectReplayCursor(anchor, perfNow());
      const step = selectPlaybackStep(cursor);
      if (forwardResolver !== null && step.cursorUtcMs > state.nowUtcMs) {
        startPlaybackResolution(forwardResolver, state.nowUtcMs, step);
      } else {
        applyPlaybackStep(step);
      }
    }
    frameId = requestFrame(onFrame);
  }

  function onVisibility(): void {
    if (visibility.isHidden()) {
      if (state.playState === 'playing' && authority.barrierDepth === 0
        && !state.loading && !state.importing && state.error === null) {
        resumeAfterVisibility = true;
        publish({ playState: 'paused' });
      }
      reanchor();
      return;
    }
    const shouldResume = resumeAfterVisibility && attached && state.playState === 'paused'
      && authority.barrierDepth === 0 && !state.loading && !state.importing && state.error === null;
    resumeAfterVisibility = false;
    reanchor();
    if (shouldResume) publish({ playState: 'playing' });
  }

  return {
    attach() {
      if (attached) return;
      attachEpoch += 1; attached = true;
      visibility.add(onVisibility);
      reanchor();
      frameId = requestFrame(onFrame);
      if (visibility.isHidden()) onVisibility();
      requestReestablish();
    },
    detach() {
      if (!attached) return;
      attachEpoch += 1; attached = false;
      resumeAfterVisibility = false;
      activePrefetch = null;
      // A forward resolution that never settles would otherwise keep its
      // `'pending_fill'` barrier forever — surviving re-attach and blocking
      // every movement. Cancelling here also invalidates its child work; the
      // bumped lifecycle epoch already stops the resolver's own completion.
      //
      // RELEASED RECOVERY CONTRACT. A reestablish interrupted by detach re-arms
      // itself, because it aborts as `'lifecycle'` and that branch sets
      // `pendingReestablish` for the next attach to consume. This checkpoint's
      // supersession makes a cancelled CHILD abort as `'superseded'` instead —
      // `classifyAbort` tests authority before lifecycle — so the re-arm is
      // performed here for that child alone. Scoped to a resolution this detach
      // actually cancels, so a released detach keeps its own timing exactly.
      const strandedLoad = activeResolution !== null && state.loading;
      cancelForwardResolution();
      if (strandedLoad) pendingReestablish = true;
      visibility.remove(onVisibility);
      if (frameId !== null) cancelFrame(frameId);
      frameId = null;
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot() { return state; },
    selectSeries(series) {
      if (state.canonicalBarrier !== null || sessionSafetyBlocked || !allowedBySessionSeries(series)) return;
      replaceWindow(authority);
      activePrefetch = null;
      completedPrefetchEdgeUtcMs = null;
      pendingReestablish = false;
      void startReestablish(undefined, series);
    },
    async resumeSession(series, cursorUtcMs) {
      if (state.canonicalBarrier !== null || sessionSafetyBlocked || !allowedBySessionSeries(series) || !Number.isSafeInteger(cursorUtcMs)) return false;
      replaceWindow(authority);
      activePrefetch = null;
      completedPrefetchEdgeUtcMs = null;
      pendingReestablish = false;
      return startReestablish(cursorUtcMs, series);
    },
    /**
     * The display timeframe is a pure view transform over the same canonical 1m
     * buffer, so it is deliberately NOT gated on the import barrier, on loading
     * or on a published error — only the released canonical-command and safety
     * guards reject it. Requesting the timeframe already in effect republishes
     * it and is therefore applied, not rejected.
     */
    setTimeframe(timeframe) {
      if (state.canonicalBarrier !== null || sessionSafetyBlocked) return false;
      publish({ timeframe });
      return true;
    },
    setSpeed(speed) { if (state.canonicalBarrier !== null || sessionSafetyBlocked || !isReplaySpeed(speed)) return false; publish({ speed }); reanchor(); return true; },
    play() { if (state.canonicalBarrier !== null || sessionSafetyBlocked || authority.barrierDepth > 0 || state.loading || state.error !== null) return; resumeAfterVisibility = false; publish({ playState: 'playing' }); reanchor(); },
    pause() { resumeAfterVisibility = false; publish({ playState: 'paused' }); reanchor(); },
    /**
     * `startReestablish` is the existing commit authority for a requested
     * cursor: it publishes the settled snapshot and reports whether its own
     * operation won. Returning that value is what makes Go To truthful — the
     * caller never inspects the snapshot afterwards to guess.
     *
     * B2e-c2 — with a forward resolver installed, a FORWARD request is
     * resolved before the target cursor is published — the barrier itself is
     * published first, at `A`. The boolean widens by exactly
     * one case: a movement SETTLED at a canonical cursor `T` in `(A,B]` —
     * the requested target itself included — reports `true`,
     * because a resolved canonical movement really was applied and published.
     * It has never meant "the requested target was reached" in any other
     * sense, and no navigation result type is added to say so.
     *
     * A backward request, and a request for the cursor already published, keep
     * the released path exactly: `B <= A` admits no forward interval, and the
     * equality case stays a real reestablish rather than a synthetic no-op.
     */
    async goTo(utcMs) {
      if (state.canonicalBarrier !== null || sessionSafetyBlocked || !Number.isSafeInteger(utcMs)) return false;
      const resolver = forwardResolver;
      if (resolver === null || utcMs <= state.nowUtcMs) return startReestablish(utcMs);
      const previousCursorUtcMs = state.nowUtcMs;
      const record = beginForwardResolution();
      if (record === null) return false;
      try {
        const outcome = await resolveForward(resolver, previousCursorUtcMs, utcMs);
        if (!forwardResolutionCurrent(record)) return false;
        if (outcome.kind === 'abort') { abortForwardMovement(); return false; }
        // The barrier is still held here, so the resolved cursor's own
        // reestablish publishes inside it and no checkpoint can capture the
        // half-applied navigation. `startReestablish` is the raw commit
        // authority and never re-enters this seam.
        return await startReestablish(outcome.kind === 'settled' ? outcome.cursorUtcMs : utcMs);
      } finally {
        endForwardResolution(record);
      }
    },
    async stepForward() {
      if (state.canonicalBarrier !== null || sessionSafetyBlocked) return false;
      resumeAfterVisibility = false;
      const resolver = forwardResolver;
      if (resolver === null) return settleStepForward(await findStepForwardTarget());
      // The barrier is entered BEFORE the awaited coverage extension: step
      // forward has no play-state guard, so without it a frame could advance
      // the very cursor `A` this resolution is about to be measured from.
      // Extending coverage under the barrier is safe because `extendCoverage`
      // never assigns `nowUtcMs` and reveals nothing ahead of it.
      const previousCursorUtcMs = state.nowUtcMs;
      const record = beginForwardResolution();
      if (record === null) return false;
      try {
        const next = await findStepForwardTarget();
        if (next === undefined) return false;
        const targetUtcMs = next.t + MINUTE_MS;
        const outcome = await resolveForward(resolver, previousCursorUtcMs, targetUtcMs);
        if (!forwardResolutionCurrent(record)) return false;
        if (outcome.kind === 'abort') { abortForwardMovement(); return false; }
        if (outcome.kind === 'settled') return await startReestablish(outcome.cursorUtcMs);
        return settleStepForward(next);
      } finally {
        endForwardResolution(record);
      }
    },
    /**
     * Move from the CURRENT revealed canonical 1m bar to the immediately
     * PREVIOUS EXISTING canonical 1m bar. Never `cursor - MINUTE_MS`: selection
     * is over the bar set, so a missing minute, a session gap and a weekend are
     * each crossed in one press and no bar is ever synthesized.
     *
     * Selection lives in `@calculations/replayStepBack.js` — this method owns
     * only the guards, the reload orchestration and the cursor publish. The
     * predecessor is always ranked against `currentBarStart`, never against
     * cursor milliseconds, which is what makes every cursor inside the current
     * bar's revealed interval land on the same predecessor.
     *
     * The buffer holds raw canonical 1m bars, so the step size is independent of
     * `state.timeframe`, matching released `stepForward`.
     */
    async stepBackward() {
      if (!attached || state.canonicalBarrier !== null || sessionSafetyBlocked) return false;
      // Navigation may not start on top of another operation: an import barrier,
      // an in-flight authoritative read, or a published operational error.
      if (authority.barrierDepth > 0 || state.loading || state.importing || state.error !== null) return false;
      resumeAfterVisibility = false;
      const retainedFloor = (): number => state.coverageStartUtcMs ?? Number.NEGATIVE_INFINITY;
      const originCursorUtcMs = state.nowUtcMs;
      const currentBarStartUtcMs = currentRevealedBarStart(buffer.values(), originCursorUtcMs, retainedFloor());
      if (currentBarStartUtcMs === null) return false;
      const settle = (previousBarStartUtcMs: number): void => {
        publish({ nowUtcMs: previousBarStartUtcMs + MINUTE_MS, playState: 'paused' });
        reanchor();
      };
      const retained = previousExistingBarStart(buffer.values(), currentBarStartUtcMs, retainedFloor());
      if (retained !== null) { settle(retained); return true; } // no historical read in the normal case

      // Off buffer. Both boundaries below are deterministic no-ops WITHOUT a
      // reload: an unknown availability cannot authorize a committed-day search,
      // and the first observed bar has no predecessor to load.
      const observed = state.availability;
      if (!observed.available || observed.observedFirstUtcMs === undefined) return false;
      if (currentBarStartUtcMs <= observed.observedFirstUtcMs) return false;
      // The current committed UTC day is reloaded FIRST when the current bar is
      // not that day's first instant: the predecessor being absent from the
      // retained buffer does not prove it belongs to an earlier day.
      const currentDayStartUtcMs = utcDayStart(currentBarStartUtcMs);
      let dayTargetUtcMs: number | null = currentBarStartUtcMs > currentDayStartUtcMs
        ? currentDayStartUtcMs
        : previousCommittedDayStart(observed.observedDays, currentDayStartUtcMs);
      // Bounded by the committed-day metadata, never by wall-clock day stepping:
      // weekends and empty days never appear in `observedDays`.
      let remainingDays = (observed.observedDays?.length ?? 0) + 1;
      while (dayTargetUtcMs !== null && remainingDays > 0) {
        remainingDays -= 1;
        /*
         * NO-LOOK-AHEAD TARGET. `startReestablish` publishes its settled
         * snapshot to subscribers BEFORE its promise resolves here, so every
         * intermediate cursor of this operation is observable and must never sit
         * later than the origin cursor. `dayEnd` alone would break that for the
         * CURRENT day: with the current bar at 14:30 and the origin cursor at
         * 14:31, a reload at 23:59:59.999 would reveal 14:31, 15:00 and every
         * other later bar of that same day.
         *
         * Clamping to the origin cursor keeps both required properties:
         *   - load: `dayStart <= min(origin, dayEnd) <= dayEnd`, because
         *     `origin >= currentBarStart + MINUTE_MS > dayStart` whenever the
         *     target is the current bar's own day, and `dayEnd < currentBarStart
         *     < origin` for every strictly earlier committed day (so the clamp
         *     is inert there). The floor therefore always lands on the intended
         *     UTC day — including a current bar starting at 23:59, whose target
         *     is `dayEnd` = 23:59:59.999 and NOT the 00:00 next-day close that
         *     `currentBarStart + MINUTE_MS` would have produced.
         *   - reveal: the published cursor is <= the origin cursor, and
         *     `revealClosedBars` is monotonic in the cursor, so the revealed set
         *     is always a subset of the origin revealed set. Replay time may
         *     stand still or move backward during the operation, never forward.
         */
        const reloadCursorUtcMs = Math.min(originCursorUtcMs, dayTargetUtcMs + DAY_MS - 1);
        // A failed or superseded reload publishes no predecessor. The accepted
        // Item-B window may leave an earlier intermediate view behind, and that
        // is deliberately still NOT a successful predecessor step.
        if (!await startReestablish(reloadCursorUtcMs)) return false;
        // Ranked against the ORIGINAL current bar, never against the temporary
        // cursor the reload published.
        const reloaded = previousExistingBarStart(buffer.values(), currentBarStartUtcMs, retainedFloor());
        if (reloaded !== null) { settle(reloaded); return true; }
        dayTargetUtcMs = previousCommittedDayStart(
          state.availability.available ? state.availability.observedDays : undefined, dayTargetUtcMs);
      }
      return false;   // every committed day was exhausted without a predecessor
    },
    async runImport(series, mutation) {
      if (state.canonicalBarrier !== null || sessionSafetyBlocked || !allowedBySessionSeries(series)) return { ok: false, reason: 'command_pending', message: 'A Replay session command is still being saved or owns another series.' };
      resumeAfterVisibility = false;
      enterImportBarrier(authority);
      buffer.clear();
      activePrefetch = null;
      completedPrefetchEdgeUtcMs = null;
      publish({ importing: true, playState: 'paused', error: null });
      reanchor();
      let result: ReplayMutationResult;
      try {
        result = await mutation();
        if (result.ok) state = { ...state, series };
      }
      catch { result = { ok: false, reason: 'write_failed', message: 'The historical import failed unexpectedly.' }; }
      finally {
        const usable = settleImportBarrier(authority);
        if (usable) { pendingReestablish = true; requestReestablish(); }
      }
      publish({ importing: authority.barrierDepth > 0, error: result.ok ? null : (result.message ?? result.reason) });
      return result;
    },
    beginExecutionCommand(series) {
      return beginCanonical('action', series, true) as ReplayCanonicalCaptureResult & ({ ok: true; fill: ExecutionFill } | { ok: false });
    },
    beginCompletionCommand(series) { return beginCanonical('completion', series, false); },
    beginPendingOrderCommand(series) { return beginCanonical('action', series, false); },
    beginProtectiveOrderCommand(series) { return beginCanonical('action', series, false); },
    /**
     * Releases only the MANUAL canonical commands this method has always
     * owned. The runtime's own `'pending_fill'` forward-resolution barrier is
     * deliberately excluded: the controller calls this on several manual
     * Entry/Exit/Complete and recovery paths, and any of them could otherwise
     * clear a barrier it never established, unblocking movement while a scan
     * is still in flight. There is no bypass flag.
     */
    releaseCanonicalCommand() {
      if (state.canonicalBarrier === 'action' || state.canonicalBarrier === 'completion') {
        publish({ canonicalBarrier: null });
      }
    },
    setSessionSafetyBlock(blocked) { sessionSafetyBlocked = blocked; if (blocked) { settleAndPause(); publish(); } },
    setSessionMutationBlocked(blocked) { sessionMutationBlocked = blocked; },
    setSessionSeriesLock(series) { sessionSeriesLock = series === null ? null : { ...series }; },
    setForwardResolver(resolver) {
      forwardResolver = resolver;
      // Fail closed. The port being replaced no longer speaks for this runtime,
      // so neither its pending answer nor any reestablish already launched for
      // its resolved cursor may publish. `cancelForwardResolution` invalidates
      // both and releases the barrier; an idle install or removal publishes
      // nothing at all.
      if (cancelForwardResolution({ playState: 'paused' })) reanchor();
    },
  };
}
