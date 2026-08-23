import type { HistoricalBar } from '@apptypes/marketData.js';
import { tickDecimals } from './replayWorkspace.js';

/**
 * calculations/replayStatusLine.ts
 *
 * Replay UX Refresh UX-5C-b — the ONE authority for the Replay STATUS LINE.
 *
 * ── WHAT THIS MODULE OWNS ──────────────────────────────────────
 *   the single released status-line preference, written down exactly once
 *   its validation, with per-field fallback
 *   which bar the status line describes
 *   the absolute, tick-aware text each of its four values is written with
 *
 * It is the fourth module built this way, after `replayAppearance.ts`,
 * `replayScaleDisplay.ts` and `replayCanvas.ts`: `useSettings` builds its default
 * from `REPLAY_STATUS_DEFAULTS`, the page resolves through the functions here,
 * and the Full Settings Status line category reads the same default for its
 * Reset. Three consumers, one authority.
 *
 * ── ADVISORY DISPLAY ONLY. THIS IS THE WHOLE POINT ─────────────
 * What this produces is CHART-BAR INFORMATION: four facts about a bar that is
 * already drawn on screen. It is exactly as advisory as `lastRevealedClose`,
 * whose rule it inherits — it is not a Bid, not an Ask, not a spread, not a
 * quote, and no command path may consult it. `beginExecutionCommand` remains the
 * sole execution authority, and nothing here can be reached from it.
 *
 * ── NO SECOND BAR AUTHORITY ────────────────────────────────────
 * The bars arrive as an argument and are never fetched. This module cannot see
 * the runtime, its retained buffer, the canonical day cache, the market-data
 * reader or storage, so it cannot read an unrevealed bar even by mistake. The
 * caller passes `snapshot.bars`, which the runtime has already put through
 * `revealClosedBars` and the timeframe derivation — the same array the chart
 * draws. No reveal rule and no higher-timeframe rule is restated here.
 */

// ─── The released status line ─────────────────────────────────

/**
 * The one status-line preference.
 *
 * `true` because UX-5C-b's decision is that the status line is VISIBLE by
 * default. Unlike its Canvas sibling, this default deliberately does NOT
 * reproduce what the released chart drew: the released status row carried only
 * the Replay time, so an existing stored record will gain the OHLC group. That
 * is the intended behaviour of this phase, not an accident of the default.
 */
export const REPLAY_STATUS_DEFAULTS = {
  replayStatusOhlcVisible: true,
};

/** The one settings key, as a type. Flat and top-level — see `useSettings`. */
export type ReplayStatusSettingKey = keyof typeof REPLAY_STATUS_DEFAULTS;

/**
 * Per-field validation, at the consumption boundary.
 *
 * The argument is `unknown` for the same reason its three siblings' are: what
 * reaches here came out of storage, where nothing was validated. A missing field
 * is the ordinary "settings written before UX-5C-b" case and resolves to the
 * default, exactly as an out-of-shape value does.
 */
export function resolveReplayStatusOhlcVisible(value: unknown): boolean {
  return typeof value === 'boolean' ? value : REPLAY_STATUS_DEFAULTS.replayStatusOhlcVisible;
}

// ─── The four values ──────────────────────────────────────────

/** What the status line renders: four already-written strings, never numbers. */
export interface ReplayStatusOhlc {
  o: string;
  h: string;
  l: string;
  c: string;
}

/**
 * The honest unavailable value. An em dash states "there is no bar to describe",
 * which a zero would not — a zero is a price, and no bar here means no price.
 */
export const REPLAY_STATUS_UNAVAILABLE = '—';

/**
 * The displayed bars -> the four strings the status line shows.
 *
 * THE LAST ELEMENT, and nothing else. `bars` is what the chart is currently
 * drawing, so its final element is the newest bar the user can already see:
 * on 1m a canonical minute that has closed, on a higher timeframe a bucket that
 * may still be PARTIAL because only some of its canonical minutes have been
 * revealed. The partial case is correct rather than tolerated — it is what makes
 * H and L live values while the bucket fills, and it contains no bar the user
 * has not already been shown.
 *
 * ABSOLUTE PRICES, ALWAYS. These four strings are canonical instrument prices in
 * every price-scale mode. When the axis is Percent or IndexedTo100 the LIBRARY
 * relabels its own scale; that is a display transform belonging to the axis, and
 * letting it reach these values would put two contradictory price semantics in
 * one workspace. The released rule is that canonical prices never transform —
 * Copy Price, AVG, STOP and `coordinateToPrice` all stay absolute — and the
 * status line is not the place to break it.
 *
 * WRITTEN, NEVER SNAPPED. `tickDecimals` supplies how many decimals a price of
 * this instrument is written with, and `toFixed` writes it. The numeric value is
 * not consulted for tick alignment and `roundPriceToTick` is deliberately NOT
 * called: a bar's high can legitimately sit off the lattice, and rounding it
 * onto one would state a price that never traded.
 */
export function resolveReplayStatusOhlc(
  bars: readonly HistoricalBar[],
  tickSize: number,
): ReplayStatusOhlc {
  const bar = bars.length === 0 ? null : bars[bars.length - 1];
  if (bar === null) {
    return {
      o: REPLAY_STATUS_UNAVAILABLE, h: REPLAY_STATUS_UNAVAILABLE,
      l: REPLAY_STATUS_UNAVAILABLE, c: REPLAY_STATUS_UNAVAILABLE,
    };
  }
  const decimals = tickDecimals(tickSize);
  return {
    o: bar.o.toFixed(decimals),
    h: bar.h.toFixed(decimals),
    l: bar.l.toFixed(decimals),
    c: bar.c.toFixed(decimals),
  };
}
