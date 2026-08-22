import type { HistoricalBar } from '@apptypes/marketData.js';

/**
 * calculations/replayVisibleExtremes.ts
 *
 * Replay UX Refresh UX-5B — the VISIBLE-RANGE high/low authority.
 *
 * ── THE FROZEN DEFINITION ──────────────────────────────────────
 *   high   the greatest `h` among bars that are BOTH revealed at the cursor
 *          AND inside the current visible range
 *   low    the least `l` among the same set
 *
 * It is deliberately NOT the trading day's, the session's, all loaded history's
 * or the whole retained buffer's extremes. Two of those need a futures session
 * calendar this application does not have, and the last would silently change
 * value when the runtime's five-day retention floor evicts a day — a number that
 * appears to work and then quietly becomes wrong.
 *
 * ── HOW NO-LOOKAHEAD IS GUARANTEED ─────────────────────────────
 * Structurally, by what the caller can pass. The only bar array in the Replay
 * chart is the one the series is drawn from, which the runtime already produced
 * through `revealClosedBars` (bar revealed ⟺ `t + 60_000 <= nowUtcMs`) and then
 * folded to the display timeframe through `deriveReplayBars`. This module has no
 * access to the runtime's buffer, no access to storage and no cursor parameter,
 * so it CANNOT read an unrevealed bar even by mistake. The visible range may
 * extend far into empty future space; that space contains no bars, so it
 * contributes nothing.
 *
 * That is also why this module does no aggregation of its own: the HTF bars it
 * receives are whatever `deriveReplayBars` already built from revealed 1m bars,
 * including a final partial bucket. There is exactly one aggregation engine.
 *
 * ── WHY IT IS PURE ─────────────────────────────────────────────
 * The inputs arrive from a pan/zoom event handler, and calculation inside an
 * event handler is calculation nobody can test. Everything decidable from
 * `(bars, range)` is decided here; the chart is left with primitives to
 * reconcile.
 */

/** The two prices, or the absence of both. Never a partial answer. */
export interface ReplayVisibleExtremes {
  high: number;
  low: number;
}

/**
 * The library's logical range: FRACTIONAL indices into the series data, which
 * may legitimately run negative or past the last bar when the chart is scrolled
 * into empty space.
 */
export interface ReplayLogicalRange {
  from: number;
  to: number;
}

/**
 * A bar occupies half a logical unit either side of its index, so an index is
 * on screen when it lies within the range widened by that half unit. This is
 * what makes a partially-visible edge bar count: the user can see its wick, so
 * it belongs to the extremes they are looking at.
 */
const HALF_BAR = 0.5;

/**
 * The inclusive index window this range covers, clamped to the array, or null
 * when the range selects nothing.
 */
function eligibleIndexWindow(
  length: number,
  range: ReplayLogicalRange,
): { first: number; last: number } | null {
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) return null;
  if (range.to < range.from) return null;
  const first = Math.max(0, Math.ceil(range.from - HALF_BAR));
  const last = Math.min(length - 1, Math.floor(range.to + HALF_BAR));
  return first > last ? null : { first, last };
}

/**
 * The high and low of the revealed bars inside `range`, or `null` when there are
 * none.
 *
 * `null` is a real answer, not an error: a chart scrolled entirely into future
 * space genuinely has no visible high, and the caller must render nothing rather
 * than zero, NaN or the previous value.
 *
 * `bars` must be the DISPLAYED bars — already revealed, already folded to the
 * display timeframe — because the range's indices are positions in exactly that
 * array. `range` is the library's own answer, never a guess.
 */
export function resolveReplayVisibleExtremes(
  bars: readonly HistoricalBar[],
  range: ReplayLogicalRange | null,
): ReplayVisibleExtremes | null {
  if (range === null || bars.length === 0) return null;
  const window = eligibleIndexWindow(bars.length, range);
  if (window === null) return null;

  let high = Number.NEGATIVE_INFINITY;
  let low = Number.POSITIVE_INFINITY;
  for (let index = window.first; index <= window.last; index += 1) {
    const bar = bars[index];
    // A non-finite price in stored data must not poison both extremes; the bar
    // simply does not participate, exactly as an out-of-range bar does not.
    if (Number.isFinite(bar.h) && bar.h > high) high = bar.h;
    if (Number.isFinite(bar.l) && bar.l < low) low = bar.l;
  }
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
  return { high, low };
}
