/**
 * calculations/pendingResolution.test.ts
 *
 * B2e-c1 — the exact arithmetic of the forward pending-order scan.
 *
 * Every boundary below is pinned with explicit integer millisecond values, not
 * hidden inside a broad integration case:
 *   - the close window is (max(A, C), B], never [A,B), [A-M,B-M) or [A,B]
 *   - a bar closing exactly at A is excluded; closing exactly at B is included
 *   - the CREATED floor excludes the creation bar and keeps the bar STARTING at C
 *   - neither cursor is assumed minute aligned
 *   - each planned read is clamped to exactly one UTC day
 *   - strictly ascending bar starts are required and never repaired
 *   - trigger semantics are delegated to B2e-a, never restated
 */
import { describe, expect, it } from 'vitest';
import { DAY_MS, MINUTE_MS, type HistoricalBar } from '@apptypes/marketData.js';
import type { PendingOrderTerms, PendingOrderType } from '@apptypes/pendingOrder.js';
import {
  findFirstTriggeringBar, isStrictlyAscendingByBarStart, pendingScanWindow, planPendingScanChunks,
} from './pendingResolution.js';

/** 2024-03-05T00:00:00.000Z — an ordinary weekday, midnight UTC. */
const DAY1 = Date.UTC(2024, 2, 5);
const DAY2 = DAY1 + DAY_MS;
const DAY3 = DAY1 + 2 * DAY_MS;

const DAY1_KEY = '2024-03-05';
const DAY2_KEY = '2024-03-06';
const DAY3_KEY = '2024-03-07';

function bar(t: number, overrides: Partial<HistoricalBar> = {}): HistoricalBar {
  return { t, o: 100, h: 100, l: 100, c: 100, v: 1, ...overrides };
}

function order(overrides: Partial<PendingOrderTerms> = {}): PendingOrderTerms {
  return {
    orderId: 'order-1',
    type: 'buy_stop',
    price: 100,
    quantity: 1,
    createdAtUtcMs: DAY1,
    ...overrides,
  };
}

describe('pendingScanWindow — empty intervals', () => {
  it('is empty when A equals B', () => {
    expect(pendingScanWindow(DAY1 + 10 * MINUTE_MS, DAY1 + 10 * MINUTE_MS, DAY1))
      .toEqual({ kind: 'empty' });
  });

  it('is empty when B is behind A', () => {
    expect(pendingScanWindow(DAY1 + 10 * MINUTE_MS, DAY1 + 9 * MINUTE_MS, DAY1))
      .toEqual({ kind: 'empty' });
  });

  it('is empty when B is at or behind C, even though B advances past A', () => {
    const created = DAY1 + 30 * MINUTE_MS;
    expect(pendingScanWindow(DAY1, created, created)).toEqual({ kind: 'empty' });
    expect(pendingScanWindow(DAY1, created - 1, created)).toEqual({ kind: 'empty' });
  });
});

describe('pendingScanWindow — exact (A,B] bar-start bounds', () => {
  it('converts the close window to [A-M+1, B-M+1) over bar starts', () => {
    const a = DAY1 + 10 * MINUTE_MS;
    const b = DAY1 + 15 * MINUTE_MS;
    expect(pendingScanWindow(a, b, DAY1)).toEqual({
      kind: 'window',
      fromUtcMs: DAY1 + 9 * MINUTE_MS + 1,
      toUtcMs: DAY1 + 14 * MINUTE_MS + 1,
    });
  });

  it('excludes the bar closing exactly at A and includes the bar closing exactly at B', () => {
    const a = DAY1 + 10 * MINUTE_MS;
    const b = DAY1 + 15 * MINUTE_MS;
    const window = pendingScanWindow(a, b, DAY1);
    expect(window.kind).toBe('window');
    if (window.kind !== 'window') return;

    // Closes exactly at A (t = A - M) — outside.
    expect(a - MINUTE_MS < window.fromUtcMs).toBe(true);
    // Closes at A + 1ms — the first eligible bar start.
    expect(a - MINUTE_MS + 1).toBe(window.fromUtcMs);
    // Closes exactly at B (t = B - M) — inside, because `to` is exclusive.
    expect(b - MINUTE_MS < window.toUtcMs).toBe(true);
    // Closes at B + 1ms — outside.
    expect(b - MINUTE_MS + 1 < window.toUtcMs).toBe(false);
  });

  it('is not [A,B), [A-M,B-M) or [A,B]', () => {
    const a = DAY1 + 10 * MINUTE_MS;
    const b = DAY1 + 15 * MINUTE_MS;
    const window = pendingScanWindow(a, b, DAY1);
    if (window.kind !== 'window') throw new Error('expected a window');
    expect(window.fromUtcMs).not.toBe(a);
    expect(window.fromUtcMs).not.toBe(a - MINUTE_MS);
    expect(window.toUtcMs).not.toBe(b);
    expect(window.toUtcMs).not.toBe(b - MINUTE_MS);
    expect(window.toUtcMs).not.toBe(b + 1);
  });

  it('does not assume either cursor is minute aligned', () => {
    const a = DAY1 + 10 * MINUTE_MS + 137;
    const b = DAY1 + 15 * MINUTE_MS + 42;
    expect(pendingScanWindow(a, b, DAY1)).toEqual({
      kind: 'window',
      fromUtcMs: DAY1 + 9 * MINUTE_MS + 138,
      toUtcMs: DAY1 + 14 * MINUTE_MS + 43,
    });
  });

  it('keeps a minute-aligned bar whose close falls inside an unaligned window', () => {
    const a = DAY1 + 10 * MINUTE_MS + 137;
    const b = DAY1 + 15 * MINUTE_MS + 42;
    const window = pendingScanWindow(a, b, DAY1);
    if (window.kind !== 'window') throw new Error('expected a window');
    // t = A's own minute start closes at A + (M - 137) which is > A and <= B.
    const aligned = DAY1 + 10 * MINUTE_MS;
    expect(aligned >= window.fromUtcMs && aligned < window.toUtcMs).toBe(true);
    // The preceding aligned bar closes at DAY1 + 10m, strictly before A.
    const preceding = DAY1 + 9 * MINUTE_MS;
    expect(preceding >= window.fromUtcMs).toBe(false);
  });
});

describe('pendingScanWindow — the CREATED floor', () => {
  it('raises the lower bound to C when C is ahead of A', () => {
    const created = DAY1 + 5 * MINUTE_MS + 250;
    expect(pendingScanWindow(DAY1, DAY1 + 20 * MINUTE_MS, created)).toEqual({
      kind: 'window',
      fromUtcMs: created - MINUTE_MS + 1,
      toUtcMs: DAY1 + 19 * MINUTE_MS + 1,
    });
  });

  it('leaves the bound at A when C equals A', () => {
    const a = DAY1 + 10 * MINUTE_MS;
    expect(pendingScanWindow(a, DAY1 + 20 * MINUTE_MS, a)).toEqual({
      kind: 'window',
      fromUtcMs: a - MINUTE_MS + 1,
      toUtcMs: DAY1 + 19 * MINUTE_MS + 1,
    });
  });

  it('excludes the creation-close bar and retains the bar starting exactly at C', () => {
    const created = DAY1 + 5 * MINUTE_MS;
    const window = pendingScanWindow(DAY1, DAY1 + 20 * MINUTE_MS, created);
    if (window.kind !== 'window') throw new Error('expected a window');
    // The bar that had already closed at C (t = C - M, close = C) is excluded.
    expect(created - MINUTE_MS >= window.fromUtcMs).toBe(false);
    // The bar STARTING at C closes at C + M and is the first legal trigger bar.
    expect(created >= window.fromUtcMs && created < window.toUtcMs).toBe(true);
  });
});

describe('pendingScanWindow — arithmetic safety', () => {
  it('rejects non-integer and non-finite cursors', () => {
    expect(pendingScanWindow(DAY1 + 0.5, DAY1 + MINUTE_MS, DAY1)).toEqual({ kind: 'invalid' });
    expect(pendingScanWindow(DAY1, Number.NaN, DAY1)).toEqual({ kind: 'invalid' });
    expect(pendingScanWindow(DAY1, Number.POSITIVE_INFINITY, DAY1)).toEqual({ kind: 'invalid' });
    expect(pendingScanWindow(DAY1, DAY1 + MINUTE_MS, Number.NaN)).toEqual({ kind: 'invalid' });
  });

  it('rejects bounds that leave the safe integer range once shifted by a minute', () => {
    expect(pendingScanWindow(Number.MIN_SAFE_INTEGER, 0, Number.MIN_SAFE_INTEGER))
      .toEqual({ kind: 'invalid' });
  });
});

/*
 * Resolving a 'YYYY-MM-DD' key to its midnight instant is not a boundary of its
 * own — it exists only to serve chunk planning, and is pinned through it. These
 * two cases carry the same facts the helper is responsible for: a canonical key
 * resolves to the calendar day it actually names, and any other key fails the
 * plan rather than resolving to something.
 */
describe('planPendingScanChunks — UTC day key resolution', () => {
  it('resolves a canonical key to the midnight UTC of the day it names', () => {
    // A window strictly containing the whole day leaves the chunk clamped to the
    // day itself, exposing both the resolved start and the day length. The
    // expected instant is derived from the KEY's own calendar fields, not from
    // DAY2, so a mis-resolution cannot cancel out.
    expect(planPendingScanChunks(DAY2 - MINUTE_MS, DAY3 + MINUTE_MS, [DAY2_KEY])).toEqual({
      ok: true,
      chunks: [{
        day: DAY2_KEY,
        fromUtcMs: Date.UTC(2024, 2, 6),
        toUtcMs: Date.UTC(2024, 2, 7),
      }],
    });
  });

  it('fails the plan on a key that is not canonical or does not round-trip', () => {
    for (const day of ['2024-3-5', '2024-02-30', 'not-a-day']) {
      expect(planPendingScanChunks(DAY1, DAY3, [DAY1_KEY, day]))
        .toEqual({ ok: false, reason: 'invalid_observed_day', day });
    }
  });
});

describe('planPendingScanChunks', () => {
  it('produces one chunk for a window inside a single UTC day', () => {
    const from = DAY1 + 9 * MINUTE_MS + 1;
    const to = DAY1 + 14 * MINUTE_MS + 1;
    expect(planPendingScanChunks(from, to, [DAY1_KEY])).toEqual({
      ok: true,
      chunks: [{ day: DAY1_KEY, fromUtcMs: from, toUtcMs: to }],
    });
  });

  it('splits a midnight-crossing window at the boundary, with no duplicate or omitted bar', () => {
    const from = DAY2 - 3 * MINUTE_MS;
    const to = DAY2 + 2 * MINUTE_MS;
    const plan = planPendingScanChunks(from, to, [DAY1_KEY, DAY2_KEY]);
    expect(plan).toEqual({
      ok: true,
      chunks: [
        { day: DAY1_KEY, fromUtcMs: from, toUtcMs: DAY2 },
        { day: DAY2_KEY, fromUtcMs: DAY2, toUtcMs: to },
      ],
    });
    if (!plan.ok) return;
    // Adjacent and non-overlapping: the boundary bar start DAY2 belongs to
    // exactly one chunk.
    expect(plan.chunks[0].toUtcMs).toBe(plan.chunks[1].fromUtcMs);
    expect(DAY2 >= plan.chunks[0].fromUtcMs && DAY2 < plan.chunks[0].toUtcMs).toBe(false);
    expect(DAY2 >= plan.chunks[1].fromUtcMs && DAY2 < plan.chunks[1].toUtcMs).toBe(true);
  });

  it('clamps every chunk of a multi-day window to at most one UTC day', () => {
    const from = DAY1 + 12 * 60 * MINUTE_MS;
    const to = DAY3 + 60 * MINUTE_MS;
    const plan = planPendingScanChunks(from, to, [DAY1_KEY, DAY2_KEY, DAY3_KEY]);
    expect(plan).toEqual({
      ok: true,
      chunks: [
        { day: DAY1_KEY, fromUtcMs: from, toUtcMs: DAY2 },
        { day: DAY2_KEY, fromUtcMs: DAY2, toUtcMs: DAY3 },
        { day: DAY3_KEY, fromUtcMs: DAY3, toUtcMs: to },
      ],
    });
    if (!plan.ok) return;
    for (const chunk of plan.chunks) {
      expect(chunk.toUtcMs - chunk.fromUtcMs).toBeLessThanOrEqual(DAY_MS);
    }
  });

  it('ignores observed days that do not intersect the window', () => {
    const from = DAY2 + MINUTE_MS;
    const to = DAY2 + 5 * MINUTE_MS;
    expect(planPendingScanChunks(from, to, [DAY1_KEY, DAY2_KEY, DAY3_KEY])).toEqual({
      ok: true,
      chunks: [{ day: DAY2_KEY, fromUtcMs: from, toUtcMs: to }],
    });
  });

  it('never fabricates a day that was not observed', () => {
    const from = DAY1 + 60 * MINUTE_MS;
    const to = DAY3 + 60 * MINUTE_MS;
    const plan = planPendingScanChunks(from, to, [DAY1_KEY, DAY3_KEY]);
    if (!plan.ok) throw new Error('expected a plan');
    expect(plan.chunks.map((chunk) => chunk.day)).toEqual([DAY1_KEY, DAY3_KEY]);
  });

  it('produces no chunk when no observed day intersects the window', () => {
    expect(planPendingScanChunks(DAY2, DAY2 + MINUTE_MS, [DAY3_KEY])).toEqual({ ok: true, chunks: [] });
    expect(planPendingScanChunks(DAY2, DAY2 + MINUTE_MS, [])).toEqual({ ok: true, chunks: [] });
  });

  it('fails rather than skipping a non-canonical observed day', () => {
    expect(planPendingScanChunks(DAY1, DAY3, [DAY1_KEY, '2024-3-6'])).toEqual({
      ok: false,
      reason: 'invalid_observed_day',
      day: '2024-3-6',
    });
  });
});

describe('isStrictlyAscendingByBarStart', () => {
  it('accepts an empty run, a single bar and a strictly ascending run', () => {
    expect(isStrictlyAscendingByBarStart([])).toBe(true);
    expect(isStrictlyAscendingByBarStart([bar(DAY1)])).toBe(true);
    expect(isStrictlyAscendingByBarStart([bar(DAY1), bar(DAY1 + MINUTE_MS), bar(DAY1 + 5 * MINUTE_MS)]))
      .toBe(true);
  });

  it('rejects a duplicate bar start', () => {
    expect(isStrictlyAscendingByBarStart([bar(DAY1), bar(DAY1)])).toBe(false);
  });

  it('rejects a decreasing bar start', () => {
    expect(isStrictlyAscendingByBarStart([bar(DAY1 + MINUTE_MS), bar(DAY1)])).toBe(false);
  });

  it('rejects a run that does not advance past the previously scanned bar', () => {
    expect(isStrictlyAscendingByBarStart([bar(DAY1 + MINUTE_MS)], DAY1)).toBe(true);
    expect(isStrictlyAscendingByBarStart([bar(DAY1)], DAY1)).toBe(false);
    expect(isStrictlyAscendingByBarStart([bar(DAY1 - MINUTE_MS)], DAY1)).toBe(false);
    expect(isStrictlyAscendingByBarStart([], DAY1)).toBe(true);
  });
});

/*
 * A relational check alone would let these through — `NaN > x` and `NaN <= x`
 * are both false — so every bar start is validated in its own right. Each case
 * is pinned in the FIRST position, where no comparison exists to lean on, and
 * again in a LATER position, so a first-element-only guard cannot pass.
 */
describe('isStrictlyAscendingByBarStart — malformed bar starts', () => {
  const malformed: ReadonlyArray<readonly [string, number]> = [
    ['NaN', Number.NaN],
    ['+Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['a fractional millisecond', DAY1 + 0.5],
    ['a negative instant', -1],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 2],
  ];

  for (const [label, t] of malformed) {
    it(`rejects ${label} in the first position`, () => {
      expect(isStrictlyAscendingByBarStart([bar(t)])).toBe(false);
    });

    it(`rejects ${label} in a later position, after a valid bar`, () => {
      expect(isStrictlyAscendingByBarStart([bar(DAY1), bar(t)])).toBe(false);
      expect(isStrictlyAscendingByBarStart([bar(DAY1), bar(DAY1 + MINUTE_MS), bar(t)])).toBe(false);
    });

    it(`rejects ${label} in the first position even against a prior scanned bar`, () => {
      expect(isStrictlyAscendingByBarStart([bar(t)], DAY1)).toBe(false);
    });
  }

  it('accepts a valid, NON-minute-aligned bar start', () => {
    // Load-bearing against an over-correction to `t % MINUTE_MS === 0`.
    expect(isStrictlyAscendingByBarStart([bar(DAY1 + 137)])).toBe(true);
    expect(isStrictlyAscendingByBarStart([bar(DAY1 + 137), bar(DAY1 + 9_042)])).toBe(true);
    expect(isStrictlyAscendingByBarStart([bar(DAY1 + 137)], DAY1 + 42)).toBe(true);
  });

  it('accepts the boundary values that are canonical', () => {
    expect(isStrictlyAscendingByBarStart([bar(0)])).toBe(true);
    expect(isStrictlyAscendingByBarStart([bar(Number.MAX_SAFE_INTEGER)])).toBe(true);
  });
});

describe('findFirstTriggeringBar', () => {
  it('returns null for no bars and for a single non-triggering bar', () => {
    expect(findFirstTriggeringBar(order(), [])).toBeNull();
    expect(findFirstTriggeringBar(order({ price: 110 }), [bar(DAY1 + MINUTE_MS, { h: 105 })]))
      .toBeNull();
  });

  it('returns the single triggering bar', () => {
    const triggering = bar(DAY1 + MINUTE_MS, { h: 120 });
    expect(findFirstTriggeringBar(order({ price: 110 }), [triggering])).toBe(triggering);
  });

  it('skips leading non-triggering bars', () => {
    const quiet = bar(DAY1 + MINUTE_MS, { h: 105 });
    const triggering = bar(DAY1 + 2 * MINUTE_MS, { h: 120 });
    expect(findFirstTriggeringBar(order({ price: 110 }), [quiet, triggering])).toBe(triggering);
  });

  it('selects the FIRST trigger, never a later or better one', () => {
    const first = bar(DAY1 + MINUTE_MS, { h: 111 });
    const bigger = bar(DAY1 + 2 * MINUTE_MS, { h: 500 });
    const last = bar(DAY1 + 3 * MINUTE_MS, { h: 400 });
    expect(findFirstTriggeringBar(order({ price: 110 }), [first, bigger, last])).toBe(first);
  });

  it('rejects a bar that had already closed at creation, through B2e-a', () => {
    const created = DAY1 + 5 * MINUTE_MS;
    const closesAtCreation = bar(created - MINUTE_MS, { h: 500 });
    const closesAfter = bar(created, { h: 500 });
    const terms = order({ price: 110, createdAtUtcMs: created });
    expect(findFirstTriggeringBar(terms, [closesAtCreation])).toBeNull();
    expect(findFirstTriggeringBar(terms, [closesAtCreation, closesAfter])).toBe(closesAfter);
  });

  /*
   * Fixed fixtures with HARD-CODED expected selections. The expectation is
   * never derived by asking `resolvePendingOrderTrigger` what it would answer,
   * which would only prove the scanner calls the function it visibly calls.
   * Production still delegates; the B2e-a formula suite is not reproduced here,
   * only the two bars needed to separate touch from penetration.
   */
  const TOUCH_BAR_START = DAY1 + 60_000;
  const PENETRATION_BAR_START = DAY1 + 120_000;
  const FIXTURE: HistoricalBar[] = [
    // Tags 100 exactly from both sides; never trades through it.
    bar(TOUCH_BAR_START, { o: 100, h: 100, l: 100, c: 100 }),
    // Trades strictly through 100 in both directions.
    bar(PENETRATION_BAR_START, { o: 100, h: 101, l: 99, c: 100 }),
  ];

  const BOTH_BARS: ReadonlyArray<readonly [PendingOrderType, number]> = [
    ['buy_stop', TOUCH_BAR_START],
    ['sell_stop', TOUCH_BAR_START],
    ['buy_limit', PENETRATION_BAR_START],
    ['sell_limit', PENETRATION_BAR_START],
  ];

  for (const [type, expectedBarStartUtcMs] of BOTH_BARS) {
    it(`selects bar ${expectedBarStartUtcMs - DAY1}ms into the day for ${type} at 100`, () => {
      const selected = findFirstTriggeringBar(order({ type, price: 100 }), FIXTURE);
      expect(selected?.t).toBe(expectedBarStartUtcMs);
    });
  }

  const TOUCH_ONLY: ReadonlyArray<readonly [PendingOrderType, number | null]> = [
    ['buy_stop', TOUCH_BAR_START],
    ['sell_stop', TOUCH_BAR_START],
    ['buy_limit', null],
    ['sell_limit', null],
  ];

  for (const [type, expectedBarStartUtcMs] of TOUCH_ONLY) {
    it(`${expectedBarStartUtcMs === null ? 'does not select' : 'selects'} the exact-touch bar for ${type} at 100`, () => {
      const selected = findFirstTriggeringBar(order({ type, price: 100 }), [FIXTURE[0]]);
      expect(selected === null ? null : selected.t).toBe(expectedBarStartUtcMs);
    });
  }
});
