/**
 * calculations/pendingResolution.ts
 *
 * B2e-c1 — the pure arithmetic of scanning ONE working pending entry order
 * across a proposed FORWARD Replay interval.
 *
 * Every function here is total, deterministic and side-effect free. There is no
 * clock, no id generation, no storage and no reader: this module converts a
 * cursor interval into exact reader bounds, partitions those bounds across UTC
 * days, validates bar ordering, and selects the first triggering bar out of a
 * supplied array. `services/pendingOrderResolver.ts` performs the actual reads.
 *
 * ── THE (A,B] CLOSE WINDOW ─────────────────────────────────────
 * A pending order resolves against a bar when that bar CLOSES inside the
 * advancing interval — closes at or before the target cursor, and strictly
 * after the previous cursor, so a bar already resolved at A is never resolved
 * twice:
 *
 *   A < barClose <= B
 *
 * A canonical 1m bar's close is `t + MINUTE_MS`, and `HistoricalBarReader`
 * ranges over bar START instants as `[fromUtcMs, toUtcMs)`. Substituting:
 *
 *   A < t + MINUTE_MS <= B     <=>     A - MINUTE_MS < t <= B - MINUTE_MS
 *
 * which, over integer milliseconds, is exactly the half-open bar-start range
 *
 *   [A - MINUTE_MS + 1, B - MINUTE_MS + 1)
 *
 * This is NOT `[A, B)`, NOT `[A - MINUTE_MS, B - MINUTE_MS)` and NOT `[A, B]`,
 * and none of it assumes either cursor is minute aligned.
 *
 * ── THE CREATED FLOOR ──────────────────────────────────────────
 * An order never executes retrospectively, so the lower bound is raised to the
 * order's CREATED instant C: the effective lower cursor is `max(A, C)`. The
 * bar the order was created inside — the one that closes at or before C — is
 * therefore excluded, while the first bar STARTING at C is eligible, because it
 * closes at `C + MINUTE_MS`. `resolvePendingOrderTrigger` applies the same
 * temporal guard independently; this floor exists so no ineligible bar is ever
 * read, not to replace it.
 */
import { DAY_MS, MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type { PendingOrderTerms } from '@apptypes/pendingOrder.js';
import { resolvePendingOrderTrigger } from './pendingOrder.js';

// ─── Scan window ──────────────────────────────────────────────

/**
 * The exact reader bounds for one forward scan, over bar START instants.
 *
 * `empty` is an ordinary, fully truthful outcome — a non-advancing or fully
 * pre-CREATED interval contains no eligible bar and warrants no read at all.
 * `invalid` means the arithmetic itself cannot be trusted, which is a failure
 * and must never be reported as "nothing triggered".
 */
export type PendingScanWindow =
  | { kind: 'invalid' }
  | { kind: 'empty' }
  | { kind: 'window'; fromUtcMs: number; toUtcMs: number };

/**
 * Bar-start bounds for close-window `(max(A, C), B]`.
 *
 * Both cursors and the CREATED instant are epoch milliseconds and need not be
 * minute aligned. Non-integer or unsafe inputs — and bounds that leave the safe
 * integer range once shifted by a minute — yield `invalid` rather than a
 * silently wrong range.
 */
export function pendingScanWindow(
  previousCursorUtcMs: number,
  targetCursorUtcMs: number,
  createdAtUtcMs: number,
): PendingScanWindow {
  if (!Number.isSafeInteger(previousCursorUtcMs)
    || !Number.isSafeInteger(targetCursorUtcMs)
    || !Number.isSafeInteger(createdAtUtcMs)) {
    return { kind: 'invalid' };
  }
  const lowerCursorUtcMs = Math.max(previousCursorUtcMs, createdAtUtcMs);
  // Covers A == B, B < A, B <= C and C > A in one comparison: a target at or
  // behind the effective lower cursor admits no bar close.
  if (targetCursorUtcMs <= lowerCursorUtcMs) return { kind: 'empty' };
  const fromUtcMs = lowerCursorUtcMs - MINUTE_MS + 1;
  const toUtcMs = targetCursorUtcMs - MINUTE_MS + 1;
  if (!Number.isSafeInteger(fromUtcMs) || !Number.isSafeInteger(toUtcMs)) {
    return { kind: 'invalid' };
  }
  return { kind: 'window', fromUtcMs, toUtcMs };
}

// ─── UTC day chunk planning ───────────────────────────────────

/** One reader call: a bar-start range clamped to a single UTC day. */
export interface PendingScanChunk {
  /** The canonical 'YYYY-MM-DD' UTC key this chunk was clamped to. */
  day: string;
  fromUtcMs: number;
  toUtcMs: number;
}

export type PendingScanPlan =
  | { ok: true; chunks: PendingScanChunk[] }
  | { ok: false; reason: 'invalid_observed_day'; day: string };

const CANONICAL_UTC_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Midnight UTC of a canonical 'YYYY-MM-DD' key, or null if the key is not
 * canonical or does not round-trip (e.g. '2024-02-30').
 */
function utcDayStartMs(day: string): number | null {
  const match = CANONICAL_UTC_DAY.exec(day);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, date);
  if (!Number.isSafeInteger(utcMs)) return null;
  const roundTrip = new Date(utcMs);
  return roundTrip.getUTCFullYear() === year
    && roundTrip.getUTCMonth() === month - 1
    && roundTrip.getUTCDate() === date
    ? utcMs
    : null;
}

/**
 * The reads a scan of `[globalFromUtcMs, globalToUtcMs)` requires.
 *
 * One chunk per OBSERVED UTC day that intersects the window, clamped to both
 * the window and that day, so every read covers at most one UTC day and the
 * chunks partition the window without duplicating or omitting a bar at a
 * midnight boundary. There is no bar or day cap: the plan is bounded by what
 * the series has actually observed.
 *
 * Days absent from `observedDays` — weekends, holidays, never-imported days —
 * simply produce no read. No day and no bar is ever synthesized.
 *
 * `observedDays` is consumed in the order supplied; `HistoricalBarReader`
 * guarantees ascending canonical keys. A key that is not canonical is a
 * canonical inconsistency and fails the plan rather than being skipped, since
 * skipping it could hide the earliest triggering bar.
 */
export function planPendingScanChunks(
  globalFromUtcMs: number,
  globalToUtcMs: number,
  observedDays: readonly string[],
): PendingScanPlan {
  const chunks: PendingScanChunk[] = [];
  for (const day of observedDays) {
    const dayStartUtcMs = utcDayStartMs(day);
    if (dayStartUtcMs === null) return { ok: false, reason: 'invalid_observed_day', day };
    const fromUtcMs = Math.max(globalFromUtcMs, dayStartUtcMs);
    const toUtcMs = Math.min(globalToUtcMs, dayStartUtcMs + DAY_MS);
    if (toUtcMs > fromUtcMs) chunks.push({ day, fromUtcMs, toUtcMs });
  }
  return { ok: true, chunks };
}

// ─── Ordering ─────────────────────────────────────────────────

/**
 * A canonical bar start: a non-negative safe integer millisecond.
 *
 * Minute alignment is deliberately NOT required. Canonical 1m data may carry
 * any integer start instant, and demanding `t % MINUTE_MS === 0` here would
 * invent an invariant neither the reader nor `HistoricalBar` actually has.
 */
function isCanonicalBarStart(utcMs: number): boolean {
  return Number.isSafeInteger(utcMs) && utcMs >= 0;
}

/**
 * Whether EVERY bar carries a canonical bar start AND the run is STRICTLY
 * ascending by it — and, when `afterUtcMs` is supplied, strictly after the last
 * bar already scanned.
 *
 * Each `t` is validated in its own right BEFORE it is compared with anything.
 * A relational check alone is not sufficient and is not a safe shorthand: both
 * `NaN > previous` and `NaN <= previous` are false, so a malformed timestamp
 * survives a purely comparative guard — and, once past it, produces NaN
 * canonical instants downstream. The validation applies to every element, not
 * merely to the first or to the position where a comparison happens to exist.
 *
 * A duplicate or decreasing `t` fails. The caller must not sort or deduplicate
 * in response: canonical inconsistency is reported, never normalized away.
 */
export function isStrictlyAscendingByBarStart(
  bars: readonly HistoricalBar[],
  afterUtcMs: number | null = null,
): boolean {
  let previousUtcMs = afterUtcMs;
  for (const bar of bars) {
    if (!isCanonicalBarStart(bar.t)) return false;
    if (previousUtcMs !== null && !(bar.t > previousUtcMs)) return false;
    previousUtcMs = bar.t;
  }
  return true;
}

// ─── First trigger ────────────────────────────────────────────

/**
 * The FIRST bar of an ascending run that triggers `order`, or null.
 *
 * Trigger semantics are not restated here: `resolvePendingOrderTrigger` is the
 * sole authority for the four order types, their touch/penetration asymmetry,
 * gap fills and the CREATED guard. Selection stops at the earliest triggering
 * bar — never the best price, the largest penetration or a later trigger — so
 * the result is the earliest EXISTING canonical bar that could have filled the
 * order, with intra-day holes left as holes.
 */
export function findFirstTriggeringBar(
  order: PendingOrderTerms,
  bars: readonly HistoricalBar[],
): HistoricalBar | null {
  for (const bar of bars) {
    if (resolvePendingOrderTrigger(order, bar) !== null) return bar;
  }
  return null;
}
