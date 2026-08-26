/**
 * services/pendingOrderResolver.ts
 *
 * B2e-c1 — the canonical FORWARD scanner for one working pending entry order.
 *
 * Given the canonical 1m session series, one order's terms, and a proposed
 * forward cursor move A -> B, this answers exactly one question: which is the
 * earliest canonical 1m bar closing inside `(max(A, C), B]` that triggers the
 * order?
 *
 * B2e-c4 adds one SIBLING question to the same authority — does any canonical
 * bar close exist in a cursor interval at all? — because an interval containing
 * no close contains no trigger opportunity and therefore needs no durable
 * certification. See `findLatestCanonicalClose` at the foot of this module.
 *
 * ── ADVISORY, AND MUTATION-FREE BY CONSTRUCTION ────────────────
 * The answer is a CANDIDATE BAR, nothing more. This module does not mint an
 * actionId or tradeId, build a fill, choose a fill price or side, publish a
 * Replay cursor, save progress, take a Web Lock, read a clock, or touch the
 * session repository or the Replay runtime — none of which it imports. The
 * durable pending-fill command recomputes the decision from the bar, so a
 * candidate that never reaches it changes nothing.
 *
 * ── WHAT IT DELIBERATELY DOES NOT KNOW ─────────────────────────
 * There is no session lookup and no working-order projection here: the caller
 * already holds a working order. There is no display timeframe, no derived or
 * HTF candle, no snapshot and no Replay future buffer — the scan reads the
 * canonical 1m series and nothing else. Cross-tab session ownership stays a
 * B2e-c3 concern; this scanner has no source-of-truth authority to protect.
 *
 * ── AVAILABILITY CONSISTENCY, AND ITS LIMIT ────────────────────
 * Availability is captured before the scan and re-read before ANY successful
 * result is returned — including one whose candidate was found in the first
 * chunk. If the snapshot moved, the result is a failure rather than a possibly
 * stale trigger.
 *
 * KNOWN LIMITATION: the reader's public API exposes no manifest revision token,
 * so a new revision of an already-observed day that leaves `observedDays`,
 * `observedFirstUtcMs` and `observedLastUtcMs` unchanged is not detectable
 * here. This is an accepted API limitation, not one this module papers over by
 * hashing datasets or reaching past the reader.
 */
import { MINUTE_MS, type HistoricalBar, type HistoricalSeriesIdentity } from '@apptypes/marketData.js';
import type { PendingOrderTerms } from '@apptypes/pendingOrder.js';
import {
  findFirstTriggeringBar, isStrictlyAscendingByBarStart, pendingScanWindow, planPendingScanChunks,
} from '@calculations/pendingResolution.js';
import type { HistoricalAvailability, HistoricalBarReader } from './historicalBarReader.js';

export interface PendingScanRequest {
  /** The canonical session series. Always 1m; never a display timeframe. */
  series: HistoricalSeriesIdentity;
  order: PendingOrderTerms;
  /** Cursor A — the previously published Replay cursor. Exclusive by close. */
  previousCursorUtcMs: number;
  /** Cursor B — the proposed forward cursor. Inclusive by close. */
  targetCursorUtcMs: number;
}

/**
 * The minimum truthful vocabulary the current reader behaviour supports.
 * Deliberately internal: this is not a UI-facing error taxonomy, and no
 * repository result code is imported or re-exported.
 */
export type PendingScanFailureReason =
  | 'invalid_scan_request'
  | 'availability_unavailable'
  | 'invalid_observed_day'
  | 'series_unavailable'
  | 'read_failed'
  | 'non_ascending'
  | 'availability_changed';

export type PendingResolutionResult =
  | { kind: 'no_trigger' }
  | { kind: 'first_trigger'; bar: HistoricalBar }
  | { kind: 'failed'; reason: PendingScanFailureReason };

/**
 * Whether a canonical trigger OPPORTUNITY exists in a cursor interval.
 *
 * `no_close` is the load-bearing answer: it proves the interval contains no bar
 * close at all, so no pending order — existing or later created inside it —
 * could have missed anything there. `found_close` carries the latest such close
 * purely as evidence; nothing here chooses a trigger, so no order is an input.
 */
export type CanonicalCloseEvidence =
  | { kind: 'no_close' }
  | { kind: 'found_close'; latestCloseUtcMs: number }
  | { kind: 'failed'; reason: PendingScanFailureReason };

export interface CanonicalCloseRequest {
  /** The canonical session series. Always 1m; never a display timeframe. */
  series: HistoricalSeriesIdentity;
  /** The certified frontier F. Exclusive by close. */
  fromCursorUtcMs: number;
  /** The proposed cursor B. Inclusive by close. */
  toCursorUtcMs: number;
}

/**
 * Exact equality of everything the reader's availability surface exposes.
 * Day order is compared as well as membership — the reader returns sorted keys,
 * so a reordering is itself a change worth failing on.
 */
function sameAvailability(left: HistoricalAvailability, right: HistoricalAvailability): boolean {
  if (!left.available || !right.available) return left.available === right.available;
  if (left.observedFirstUtcMs !== right.observedFirstUtcMs) return false;
  if (left.observedLastUtcMs !== right.observedLastUtcMs) return false;
  if (left.observedDays.length !== right.observedDays.length) return false;
  return left.observedDays.every((day, index) => day === right.observedDays[index]);
}

/**
 * Scan `(max(A, C), B]` for the earliest triggering canonical 1m bar.
 *
 * Reads at most one UTC day at a time and holds at most that day's bars plus a
 * single candidate, so a long span costs bounded memory rather than a single
 * array holding the whole span. Scanning stops at the first triggering bar; the
 * remaining days are never read.
 *
 * Any read failure — at any point, including after several successful days —
 * makes the WHOLE scan a failure. A partial scan never degrades into
 * `no_trigger`, which would be a claim that nothing triggered, and never
 * returns a safe-prefix cursor.
 */
export async function scanPendingOrderForward(
  reader: HistoricalBarReader,
  request: PendingScanRequest,
): Promise<PendingResolutionResult> {
  const scanWindow = pendingScanWindow(
    request.previousCursorUtcMs,
    request.targetCursorUtcMs,
    request.order.createdAtUtcMs,
  );
  if (scanWindow.kind === 'invalid') return { kind: 'failed', reason: 'invalid_scan_request' };
  // A non-advancing interval admits no bar close. Return without any reader
  // work at all — not even an availability read.
  if (scanWindow.kind === 'empty') return { kind: 'no_trigger' };

  const initialAvailability = await reader.getLocalAvailability(request.series);
  if (!initialAvailability.available) {
    return { kind: 'failed', reason: 'availability_unavailable' };
  }

  const plan = planPendingScanChunks(
    scanWindow.fromUtcMs,
    scanWindow.toUtcMs,
    initialAvailability.observedDays,
  );
  if (!plan.ok) return { kind: 'failed', reason: plan.reason };

  let candidate: HistoricalBar | null = null;
  let lastScannedBarStartUtcMs: number | null = null;

  for (const chunk of plan.chunks) {
    const read = await reader.readBars({
      series:    request.series,
      fromUtcMs: chunk.fromUtcMs,
      toUtcMs:   chunk.toUtcMs,
    });
    if (!read.ok) return { kind: 'failed', reason: read.reason };
    if (!isStrictlyAscendingByBarStart(read.bars, lastScannedBarStartUtcMs)) {
      return { kind: 'failed', reason: 'non_ascending' };
    }
    // An empty chunk is legitimate absence, not failure: the search simply
    // continues into the later observed chunks.
    candidate = findFirstTriggeringBar(request.order, read.bars);
    if (candidate !== null) break;
    if (read.bars.length > 0) lastScannedBarStartUtcMs = read.bars[read.bars.length - 1].t;
    // This chunk's bars go out of scope here; nothing accumulates across days.
  }

  // The candidate is held, never returned, until the snapshot is re-read.
  const finalAvailability = await reader.getLocalAvailability(request.series);
  if (!sameAvailability(initialAvailability, finalAvailability)) {
    return { kind: 'failed', reason: 'availability_changed' };
  }

  return candidate === null ? { kind: 'no_trigger' } : { kind: 'first_trigger', bar: candidate };
}

/**
 * B2e-c4 — does any canonical bar CLOSE exist in `(fromCursor, toCursor]`?
 *
 * This is the CERTIFICATION-ELISION authority. A forward movement that crosses
 * no canonical close has crossed no pending-order trigger opportunity, so it
 * needs no durable certification: an order created anywhere inside such an
 * interval is provably unable to have missed anything, because every close at
 * or before its creation instant is temporally ineligible and every close after
 * the interval is still ahead of it.
 *
 * ── SAME AUTHORITY, SAME ARITHMETIC ────────────────────────────
 * The interval is `pendingScanWindow(from, to, 0)` — the identical close-window
 * algebra `scanPendingOrderForward` uses, with a zero creation floor because no
 * order is involved. Nothing here assumes minute alignment, reads the Replay
 * buffer, consults rendered bars, or buckets by wall clock: the canonical
 * reader is the only source of bar existence.
 *
 * ── REVERSE TRAVERSAL ──────────────────────────────────────────
 * Existence needs the LATEST close, not the earliest, so planned days are read
 * newest-first and the scan stops at the first day that returns a bar. Proving
 * ABSENCE still costs every planned day, which is correct: only an exhausted
 * plan can claim nothing closed.
 *
 * ── FAIL CLOSED, WITH THE SAME DISCLOSED LIMIT ─────────────────
 * Any read failure, unavailable series, malformed timestamp, or availability
 * change between the opening and closing snapshots is a failure, never
 * `no_close` — claiming absence on unproven evidence would license exactly the
 * uncertified movement this exists to prevent. The reader exposes no manifest
 * revision token, so a new revision of an already-observed day that leaves
 * `observedDays` and the observed bounds unchanged is NOT detectable here; that
 * is the same accepted API limitation `scanPendingOrderForward` carries, and it
 * is inherited rather than papered over.
 */
export async function findLatestCanonicalClose(
  reader: HistoricalBarReader,
  request: CanonicalCloseRequest,
): Promise<CanonicalCloseEvidence> {
  const window = pendingScanWindow(request.fromCursorUtcMs, request.toCursorUtcMs, 0);
  if (window.kind === 'invalid') return { kind: 'failed', reason: 'invalid_scan_request' };
  // A non-advancing interval admits no bar close. No reader work at all.
  if (window.kind === 'empty') return { kind: 'no_close' };

  const initialAvailability = await reader.getLocalAvailability(request.series);
  if (!initialAvailability.available) return { kind: 'failed', reason: 'availability_unavailable' };

  const plan = planPendingScanChunks(window.fromUtcMs, window.toUtcMs, initialAvailability.observedDays);
  if (!plan.ok) return { kind: 'failed', reason: plan.reason };

  let latestBarStartUtcMs: number | null = null;
  for (let index = plan.chunks.length - 1; index >= 0; index -= 1) {
    const chunk = plan.chunks[index];
    const read = await reader.readBars({
      series:    request.series,
      fromUtcMs: chunk.fromUtcMs,
      toUtcMs:   chunk.toUtcMs,
    });
    if (!read.ok) return { kind: 'failed', reason: read.reason };
    // Ordering is proven before any bar is trusted: a malformed or non-ascending
    // run cannot be allowed to name a canonical close.
    if (!isStrictlyAscendingByBarStart(read.bars)) return { kind: 'failed', reason: 'non_ascending' };
    // Only bars INSIDE the requested bar-start range count. The reported extreme
    // is deliberately not used: a bar outside the window would name a close this
    // interval does not contain, and existence must be decided by the window
    // this function was asked about rather than by whatever the read returned.
    for (let bar = read.bars.length - 1; bar >= 0; bar -= 1) {
      const start = read.bars[bar].t;
      if (start >= chunk.fromUtcMs && start < chunk.toUtcMs) { latestBarStartUtcMs = start; break; }
    }
    if (latestBarStartUtcMs !== null) break;
    // An empty chunk is legitimate absence, not failure: keep walking backward.
  }

  // The answer is held, never returned, until the snapshot is re-read.
  const finalAvailability = await reader.getLocalAvailability(request.series);
  if (!sameAvailability(initialAvailability, finalAvailability)) {
    return { kind: 'failed', reason: 'availability_changed' };
  }

  if (latestBarStartUtcMs === null) return { kind: 'no_close' };
  const latestCloseUtcMs = latestBarStartUtcMs + MINUTE_MS;
  if (!Number.isSafeInteger(latestCloseUtcMs)) return { kind: 'failed', reason: 'invalid_scan_request' };
  return { kind: 'found_close', latestCloseUtcMs };
}
