/**
 * calculations/replayVisibleExtremes.test.ts
 *
 * Replay UX Refresh UX-5B — the visible-range high/low authority.
 *
 * WHAT THIS PROVES: the frozen definition, exactly. The extremes come from the
 * bars that are inside the logical range and from no others; a range selecting
 * nothing yields `null` rather than a number; and the wick, not the body, is
 * what a high and a low are made of.
 *
 * WHAT IT DELIBERATELY DOES NOT PROVE: that unrevealed bars are excluded — that
 * is not a rule this module enforces, it is a rule the CALLER cannot break. The
 * function has no cursor parameter and no access to the runtime buffer, so the
 * only array it can be given is the one the series is drawn from, which the
 * runtime already revealed. `ReplayChart.test.tsx` pins that wiring.
 */
import { describe, expect, it } from 'vitest';
import { resolveReplayVisibleExtremes } from './replayVisibleExtremes.js';
import type { HistoricalBar } from '@apptypes/marketData.js';

const MINUTE = 60_000;
const T0 = Date.parse('2016-03-01T00:00:00Z');

/** One bar with an explicit high and low; open/close never participate. */
const bar = (index: number, high: number, low: number): HistoricalBar =>
  ({ t: T0 + index * MINUTE, o: low, h: high, l: low, c: high, v: 1 });

/** Five bars whose extremes are unmistakable and all different. */
const BARS: HistoricalBar[] = [
  bar(0, 105, 95),
  bar(1, 130, 100),   // the highest high
  bar(2, 110, 70),    // the lowest low
  bar(3, 120, 90),
  bar(4, 108, 85),
];

const FULL = { from: 0, to: 4 };

describe('resolveReplayVisibleExtremes — the basic answer', () => {
  it('returns the extremes of a single visible bar', () => {
    expect(resolveReplayVisibleExtremes([bar(0, 105, 95)], { from: 0, to: 0 }))
      .toEqual({ high: 105, low: 95 });
  });

  it('returns the highest high across many bars', () => {
    expect(resolveReplayVisibleExtremes(BARS, FULL)?.high).toBe(130);
  });

  it('returns the lowest low across many bars', () => {
    expect(resolveReplayVisibleExtremes(BARS, FULL)?.low).toBe(70);
  });

  /* The wick is the extreme, not the body — this is why `h`/`l` are read. */
  it('reads the wick rather than the open or close', () => {
    const wicky: HistoricalBar[] = [{ t: T0, o: 100, h: 140, l: 60, c: 101, v: 1 }];
    expect(resolveReplayVisibleExtremes(wicky, { from: 0, to: 0 }))
      .toEqual({ high: 140, low: 60 });
  });
});

describe('resolveReplayVisibleExtremes — range clipping', () => {
  it('ignores bars before the range', () => {
    // Drops index 1 (the 130 high); the window is 2..4.
    expect(resolveReplayVisibleExtremes(BARS, { from: 2, to: 4 }))
      .toEqual({ high: 120, low: 70 });
  });

  it('ignores bars after the range', () => {
    // Drops index 2 (the 70 low); the window is 0..1.
    expect(resolveReplayVisibleExtremes(BARS, { from: 0, to: 1 }))
      .toEqual({ high: 130, low: 95 });
  });

  it('ignores bars on both sides at once', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: 3, to: 3 }))
      .toEqual({ high: 120, low: 90 });
  });

  /*
   * A bar occupies half a logical unit either side of its index, so an edge bar
   * the user can partially see still counts. Without that rule the extremes
   * would visibly disagree with the candle at the edge of the viewport.
   */
  it('includes a partially visible bar at the leading edge', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: 1.4, to: 4 })?.high).toBe(130);
  });

  it('includes a partially visible bar at the trailing edge', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: 0, to: 1.6 })?.high).toBe(130);
  });

  it('excludes a bar the range does not reach at all', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: 1.6, to: 4 })?.high).toBe(120);
  });

  /* The library reports ranges that run past the data in both directions. */
  it('clamps a range that starts before the first bar', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: -50, to: 4 }))
      .toEqual({ high: 130, low: 70 });
  });

  it('clamps a range that ends past the last bar', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: 0, to: 500 }))
      .toEqual({ high: 130, low: 70 });
  });
});

/**
 * NO VALUE IS A REAL ANSWER. A chart scrolled entirely into future space has no
 * visible high, and the caller must draw nothing — never zero, never NaN, never
 * the value from before the pan.
 */
describe('resolveReplayVisibleExtremes — unavailable', () => {
  it('returns null for an empty bar array', () => {
    expect(resolveReplayVisibleExtremes([], FULL)).toBeNull();
  });

  it('returns null when no range is published yet', () => {
    expect(resolveReplayVisibleExtremes(BARS, null)).toBeNull();
  });

  /* The whole viewport sits in empty space to the right of the last bar. */
  it('returns null when the range is entirely past the data', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: 40, to: 90 })).toBeNull();
  });

  it('returns null when the range is entirely before the data', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: -90, to: -40 })).toBeNull();
  });

  it('returns null for an inverted range', () => {
    expect(resolveReplayVisibleExtremes(BARS, { from: 4, to: 1 })).toBeNull();
  });

  it.each([
    [Number.NaN, 4], [0, Number.NaN],
    [Number.POSITIVE_INFINITY, 4], [0, Number.NEGATIVE_INFINITY],
  ])('returns null for a non-finite range (%p, %p)', (from, to) => {
    expect(resolveReplayVisibleExtremes(BARS, { from, to })).toBeNull();
  });

  /* One corrupt price must not poison the pair into NaN. */
  it('skips a bar whose prices are not finite', () => {
    const withBadBar: HistoricalBar[] = [
      bar(0, 105, 95),
      { t: T0 + MINUTE, o: 1, h: Number.NaN, l: Number.NaN, c: 1, v: 1 },
      bar(2, 120, 80),
    ];
    expect(resolveReplayVisibleExtremes(withBadBar, { from: 0, to: 2 }))
      .toEqual({ high: 120, low: 80 });
  });

  it('returns null when every visible bar is unusable', () => {
    const allBad: HistoricalBar[] = [
      { t: T0, o: 1, h: Number.NaN, l: Number.NaN, c: 1, v: 1 },
    ];
    expect(resolveReplayVisibleExtremes(allBad, { from: 0, to: 0 })).toBeNull();
  });
});

describe('resolveReplayVisibleExtremes — determinism', () => {
  it('gives the same answer for the same inputs', () => {
    expect(resolveReplayVisibleExtremes(BARS, FULL))
      .toEqual(resolveReplayVisibleExtremes(BARS, FULL));
  });

  it('follows the range when the range changes', () => {
    const wide = resolveReplayVisibleExtremes(BARS, FULL);
    const narrow = resolveReplayVisibleExtremes(BARS, { from: 3, to: 4 });
    expect(wide).not.toEqual(narrow);
    expect(narrow).toEqual({ high: 120, low: 85 });
  });

  it('mutates neither input', () => {
    const bars = [bar(0, 105, 95), bar(1, 130, 100)];
    const snapshot = JSON.stringify(bars);
    const range = { from: 0, to: 1 };
    resolveReplayVisibleExtremes(bars, range);
    expect(JSON.stringify(bars)).toBe(snapshot);
    expect(range).toEqual({ from: 0, to: 1 });
  });

  /*
   * Timeframe independence is a NON-issue by construction, and this states why:
   * the function is given whatever array the chart is drawing, so folding 1m into
   * HTF happens upstream in `deriveReplayBars` and never here. There is one
   * aggregation engine.
   */
  it('reads the array it is given, whatever timeframe produced it', () => {
    const hourly: HistoricalBar[] = [bar(0, 200, 50), bar(1, 180, 60)];
    expect(resolveReplayVisibleExtremes(hourly, { from: 0, to: 1 }))
      .toEqual({ high: 200, low: 50 });
  });
});
