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
import type { HistoricalBar, HistoricalSeriesIdentity } from '@apptypes/marketData.js';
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
