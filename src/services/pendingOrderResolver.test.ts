/**
 * services/pendingOrderResolver.test.ts
 *
 * B2e-c1 — the forward scanner against a fake HistoricalBarReader.
 *
 * Pinned here:
 *   - a non-advancing interval costs ZERO reader work, not even availability
 *   - availability is read before the scan and again before any success
 *   - one read per relevant observed UTC day, each clamped to that day
 *   - a missing observed day is simply not read, and never fabricated
 *   - the first trigger stops further reads but NOT the final availability check
 *   - a moved availability snapshot discards the candidate
 *   - every reader failure, at any point, fails the whole scan
 *   - nothing is mutated, minted, persisted or published
 */
import { describe, expect, it } from 'vitest';
/*
 * The production source, imported as TEXT through Vite's own `?raw` (already
 * available via `vite/client`), so the dependency audit below reads the real
 * file without adding any Node type surface.
 */
import resolverSource from './pendingOrderResolver.ts?raw';
import {
  DAY_MS, MINUTE_MS, utcDayOf,
  type HistoricalBar, type HistoricalSeriesIdentity,
} from '@apptypes/marketData.js';
import type { PendingOrderTerms } from '@apptypes/pendingOrder.js';
import type {
  HistoricalAvailability, HistoricalBarReader, HistoricalReadRequest, HistoricalReadResult,
} from './historicalBarReader.js';
import { findLatestCanonicalClose, scanPendingOrderForward, type PendingScanRequest } from './pendingOrderResolver.js';

const SERIES: HistoricalSeriesIdentity = {
  root: 'NQ',
  expiryYear: 2024,
  expiryMonth: 3,
  timeframe: '1m',
};

/** 2024-03-05T00:00:00.000Z, midnight UTC. */
const DAY1 = Date.UTC(2024, 2, 5);
const DAY2 = DAY1 + DAY_MS;
const DAY3 = DAY1 + 2 * DAY_MS;

function bar(t: number, overrides: Partial<HistoricalBar> = {}): HistoricalBar {
  return { t, o: 100, h: 100, l: 100, c: 100, v: 1, ...overrides };
}

function order(overrides: Partial<PendingOrderTerms> = {}): PendingOrderTerms {
  return {
    orderId: 'order-1',
    type: 'buy_stop',
    price: 110,
    quantity: 1,
    createdAtUtcMs: DAY1,
    ...overrides,
  };
}

function availability(days: string[], firstUtcMs = DAY1, lastUtcMs = DAY3): HistoricalAvailability {
  return { available: true, observedFirstUtcMs: firstUtcMs, observedLastUtcMs: lastUtcMs, observedDays: days };
}

interface FakeReader extends HistoricalBarReader {
  readCalls: HistoricalReadRequest[];
  availabilityCalls: HistoricalSeriesIdentity[];
}

/**
 * `availability` is consumed one entry per call, with the last entry repeating,
 * so an initial/final divergence is expressed as a two-entry script.
 * `bars` are returned in the ARRAY's own order, never sorted, so a deliberately
 * out-of-order fixture reaches the scanner intact.
 */
function createFakeReader(options: {
  availability: HistoricalAvailability | HistoricalAvailability[];
  bars?: HistoricalBar[];
  readResult?: (request: HistoricalReadRequest) => HistoricalReadResult | null;
}): FakeReader {
  const script = Array.isArray(options.availability) ? options.availability : [options.availability];
  const bars = options.bars ?? [];
  const reader: FakeReader = {
    readCalls: [],
    availabilityCalls: [],
    async getLocalAvailability(series) {
      reader.availabilityCalls.push(series);
      const index = Math.min(reader.availabilityCalls.length - 1, script.length - 1);
      return script[index];
    },
    async readBars(readRequest) {
      reader.readCalls.push(readRequest);
      const override = options.readResult?.(readRequest) ?? null;
      if (override !== null) return override;
      const matched = bars.filter((candidate) => candidate.t >= readRequest.fromUtcMs && candidate.t < readRequest.toUtcMs);
      return {
        ok: true,
        bars: matched,
        returnedFirstUtcMs: matched.length === 0 ? null : matched[0].t,
        returnedLastUtcMs: matched.length === 0 ? null : matched[matched.length - 1].t,
      };
    },
  };
  return reader;
}

function request(overrides: Partial<PendingScanRequest> = {}): PendingScanRequest {
  return {
    series: SERIES,
    order: order(),
    previousCursorUtcMs: DAY1,
    targetCursorUtcMs: DAY1 + 10 * MINUTE_MS,
    ...overrides,
  };
}

describe('scanPendingOrderForward — no reader work at all', () => {
  it('returns no_trigger for a non-advancing interval without reading anything', async () => {
    const reader = createFakeReader({ availability: availability([utcDayOf(DAY1)]) });
    const result = await scanPendingOrderForward(reader, request({ targetCursorUtcMs: DAY1 }));
    expect(result).toEqual({ kind: 'no_trigger' });
    expect(reader.readCalls).toEqual([]);
    expect(reader.availabilityCalls).toEqual([]);
  });

  it('returns no_trigger when the target is at or behind CREATED, without reading anything', async () => {
    const created = DAY1 + 30 * MINUTE_MS;
    const reader = createFakeReader({ availability: availability([utcDayOf(DAY1)]) });
    const result = await scanPendingOrderForward(reader, request({
      order: order({ createdAtUtcMs: created }),
      targetCursorUtcMs: created,
    }));
    expect(result).toEqual({ kind: 'no_trigger' });
    expect(reader.readCalls).toEqual([]);
    expect(reader.availabilityCalls).toEqual([]);
  });

  it('fails an unsafe cursor rather than calling it no_trigger', async () => {
    const reader = createFakeReader({ availability: availability([utcDayOf(DAY1)]) });
    const result = await scanPendingOrderForward(reader, request({ targetCursorUtcMs: Number.NaN }));
    expect(result).toEqual({ kind: 'failed', reason: 'invalid_scan_request' });
    expect(reader.readCalls).toEqual([]);
    expect(reader.availabilityCalls).toEqual([]);
  });
});

describe('scanPendingOrderForward — availability gating', () => {
  it('reads availability for the canonical series before scanning', async () => {
    const reader = createFakeReader({ availability: availability([utcDayOf(DAY1)]) });
    await scanPendingOrderForward(reader, request());
    expect(reader.availabilityCalls[0]).toBe(SERIES);
  });

  it('fails, rather than reporting no_trigger, when the series is unavailable', async () => {
    const reader = createFakeReader({ availability: { available: false } });
    const result = await scanPendingOrderForward(reader, request());
    expect(result).toEqual({ kind: 'failed', reason: 'availability_unavailable' });
    expect(reader.readCalls).toEqual([]);
  });

  it('fails on a non-canonical observed day rather than skipping it', async () => {
    const reader = createFakeReader({ availability: availability(['2024-3-5']) });
    const result = await scanPendingOrderForward(reader, request());
    expect(result).toEqual({ kind: 'failed', reason: 'invalid_observed_day' });
    expect(reader.readCalls).toEqual([]);
  });
});

describe('scanPendingOrderForward — chunk planning against the reader', () => {
  it('issues exactly one read, with exact (A,B] bar-start bounds, for a same-day window', async () => {
    const reader = createFakeReader({ availability: availability([utcDayOf(DAY1)]) });
    const result = await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1 + 5 * MINUTE_MS,
      targetCursorUtcMs: DAY1 + 9 * MINUTE_MS,
    }));
    expect(result).toEqual({ kind: 'no_trigger' });
    expect(reader.readCalls).toEqual([{
      series: SERIES,
      fromUtcMs: DAY1 + 4 * MINUTE_MS + 1,
      toUtcMs: DAY1 + 8 * MINUTE_MS + 1,
    }]);
  });

  it('issues one read per relevant observed day, each clamped to one UTC day', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)]),
    });
    await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1 + 23 * 60 * MINUTE_MS,
      targetCursorUtcMs: DAY3 + 60 * MINUTE_MS,
    }));
    expect(reader.readCalls).toHaveLength(3);
    expect(reader.readCalls.map((call) => [call.fromUtcMs, call.toUtcMs])).toEqual([
      [DAY1 + 23 * 60 * MINUTE_MS - MINUTE_MS + 1, DAY2],
      [DAY2, DAY3],
      [DAY3, DAY3 + 59 * MINUTE_MS + 1],
    ]);
    for (const call of reader.readCalls) {
      expect(call.toUtcMs - call.fromUtcMs).toBeLessThanOrEqual(DAY_MS);
      expect(call.series).toBe(SERIES);
    }
  });

  it('does not read an observed day that falls outside the window', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)]),
    });
    await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY2 + 60 * MINUTE_MS,
      targetCursorUtcMs: DAY2 + 120 * MINUTE_MS,
    }));
    expect(reader.readCalls).toHaveLength(1);
    expect(reader.readCalls[0].fromUtcMs).toBeGreaterThanOrEqual(DAY2);
    expect(reader.readCalls[0].toUtcMs).toBeLessThanOrEqual(DAY3);
  });

  it('reads no chunk for an unobserved day and never fabricates one', async () => {
    // DAY2 is a gap — a weekend, a holiday, or simply never imported.
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY3)]),
    });
    await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1 + 60 * MINUTE_MS,
      targetCursorUtcMs: DAY3 + 60 * MINUTE_MS,
    }));
    expect(reader.readCalls.map((call) => utcDayOf(call.fromUtcMs)))
      .toEqual([utcDayOf(DAY1), utcDayOf(DAY3)]);
  });

  it('applies no arbitrary bar or day cap', async () => {
    const days = Array.from({ length: 40 }, (_, index) => utcDayOf(DAY1 + index * DAY_MS));
    const triggerBar = bar(DAY1 + 39 * DAY_MS + 60 * MINUTE_MS, { h: 200 });
    const reader = createFakeReader({
      availability: availability(days, DAY1, DAY1 + 39 * DAY_MS),
      bars: [triggerBar],
    });
    const result = await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY1 + 39 * DAY_MS + DAY_MS,
    }));
    expect(result).toEqual({ kind: 'first_trigger', bar: triggerBar });
    expect(reader.readCalls).toHaveLength(40);
  });
});

describe('scanPendingOrderForward — first trigger selection', () => {
  it('returns no_trigger when no observed bar triggers', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      bars: [bar(DAY1 + MINUTE_MS, { h: 105 }), bar(DAY1 + 2 * MINUTE_MS, { h: 106 })],
    });
    const result = await scanPendingOrderForward(reader, request());
    expect(result).toEqual({ kind: 'no_trigger' });
  });

  it('continues past an empty chunk and triggers on a later observed day', async () => {
    const triggerBar = bar(DAY3 + 5 * MINUTE_MS, { h: 200 });
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)]),
      // DAY2 holds no bars at all — legitimate absence, not failure.
      bars: [bar(DAY1 + 5 * MINUTE_MS, { h: 105 }), triggerBar],
    });
    const result = await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY3 + 60 * MINUTE_MS,
    }));
    expect(result).toEqual({ kind: 'first_trigger', bar: triggerBar });
    expect(reader.readCalls).toHaveLength(3);
  });

  it('returns the EARLIEST triggering bar, not the largest penetration or the latest', async () => {
    const first = bar(DAY1 + 3 * MINUTE_MS, { h: 111 });
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      bars: [
        bar(DAY1 + MINUTE_MS, { h: 105 }),
        first,
        bar(DAY1 + 4 * MINUTE_MS, { h: 900 }),
        bar(DAY1 + 5 * MINUTE_MS, { h: 800 }),
      ],
    });
    const result = await scanPendingOrderForward(reader, request());
    expect(result).toEqual({ kind: 'first_trigger', bar: first });
  });

  it('returns the bar itself, not a prebuilt fill', async () => {
    const triggerBar = bar(DAY1 + 3 * MINUTE_MS, { h: 111 });
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      bars: [triggerBar],
    });
    const result = await scanPendingOrderForward(reader, request());
    if (result.kind !== 'first_trigger') throw new Error('expected a trigger');
    expect(result.bar).toBe(triggerBar);
    expect(Object.keys(result).sort()).toEqual(['bar', 'kind']);
    expect(Object.keys(result.bar).sort()).toEqual(['c', 'h', 'l', 'o', 't', 'v']);
  });

  it('never triggers on the bar that had already closed at CREATED', async () => {
    const created = DAY1 + 5 * MINUTE_MS;
    const creationBar = bar(created - MINUTE_MS, { h: 900 });
    const nextBar = bar(created, { h: 900 });
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      bars: [creationBar, nextBar],
    });
    const result = await scanPendingOrderForward(reader, request({
      order: order({ createdAtUtcMs: created }),
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY1 + 30 * MINUTE_MS,
    }));
    expect(result).toEqual({ kind: 'first_trigger', bar: nextBar });
    // The creation-close bar is not merely rejected — it is never even read.
    expect(reader.readCalls[0].fromUtcMs).toBe(created - MINUTE_MS + 1);
  });
});

describe('scanPendingOrderForward — first-trigger early exit and the final availability check', () => {
  it('stops reading after the first trigger but still re-reads availability', async () => {
    const triggerBar = bar(DAY1 + 5 * MINUTE_MS, { h: 200 });
    const days = [utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)];
    const reader = createFakeReader({
      availability: availability(days),
      bars: [triggerBar, bar(DAY2 + 5 * MINUTE_MS, { h: 900 }), bar(DAY3 + 5 * MINUTE_MS, { h: 900 })],
    });
    const result = await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY3 + 60 * MINUTE_MS,
    }));
    expect(result).toEqual({ kind: 'first_trigger', bar: triggerBar });
    // Day 1 only: days 2 and 3 are never read.
    expect(reader.readCalls).toHaveLength(1);
    expect(utcDayOf(reader.readCalls[0].fromUtcMs)).toBe(utcDayOf(DAY1));
    // The candidate did not escape the post-scan consistency check.
    expect(reader.availabilityCalls).toHaveLength(2);
  });

  it('re-reads availability before returning no_trigger too', async () => {
    const reader = createFakeReader({ availability: availability([utcDayOf(DAY1)]) });
    const result = await scanPendingOrderForward(reader, request());
    expect(result).toEqual({ kind: 'no_trigger' });
    expect(reader.availabilityCalls).toHaveLength(2);
  });

  it('discards an early candidate when the observed day set changed during the scan', async () => {
    const triggerBar = bar(DAY1 + 5 * MINUTE_MS, { h: 200 });
    const reader = createFakeReader({
      availability: [
        availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)]),
        availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3), utcDayOf(DAY3 + DAY_MS)]),
      ],
      bars: [triggerBar],
    });
    const result = await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY3 + 60 * MINUTE_MS,
    }));
    expect(result).toEqual({ kind: 'failed', reason: 'availability_changed' });
  });

  it('fails when the observed first or last instant changed during the scan', async () => {
    const days = [utcDayOf(DAY1)];
    const movedFirst = createFakeReader({
      availability: [availability(days, DAY1, DAY3), availability(days, DAY1 - DAY_MS, DAY3)],
    });
    expect(await scanPendingOrderForward(movedFirst, request()))
      .toEqual({ kind: 'failed', reason: 'availability_changed' });

    const movedLast = createFakeReader({
      availability: [availability(days, DAY1, DAY3), availability(days, DAY1, DAY3 + DAY_MS)],
    });
    expect(await scanPendingOrderForward(movedLast, request()))
      .toEqual({ kind: 'failed', reason: 'availability_changed' });
  });

  it('fails when the series became unavailable during the scan', async () => {
    const reader = createFakeReader({
      availability: [availability([utcDayOf(DAY1)]), { available: false }],
    });
    expect(await scanPendingOrderForward(reader, request()))
      .toEqual({ kind: 'failed', reason: 'availability_changed' });
  });

  it('accepts a result when the availability snapshot is identical', async () => {
    const days = [utcDayOf(DAY1)];
    const triggerBar = bar(DAY1 + 5 * MINUTE_MS, { h: 200 });
    const reader = createFakeReader({
      // Two distinct but deep-equal snapshots: identity is compared by value.
      availability: [availability([...days]), availability([...days])],
      bars: [triggerBar],
    });
    expect(await scanPendingOrderForward(reader, request({ targetCursorUtcMs: DAY1 + 30 * MINUTE_MS })))
      .toEqual({ kind: 'first_trigger', bar: triggerBar });
  });
});

describe('scanPendingOrderForward — reader failures', () => {
  it('fails on series_unavailable', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      readResult: () => ({ ok: false, reason: 'series_unavailable' }),
    });
    expect(await scanPendingOrderForward(reader, request()))
      .toEqual({ kind: 'failed', reason: 'series_unavailable' });
  });

  it('fails on read_failed', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      readResult: () => ({ ok: false, reason: 'read_failed', message: 'storage error' }),
    });
    const result = await scanPendingOrderForward(reader, request());
    expect(result).toEqual({ kind: 'failed', reason: 'read_failed' });
    // No reader message is re-exported: this is not a UI-facing taxonomy.
    expect(Object.keys(result).sort()).toEqual(['kind', 'reason']);
  });

  it('fails the whole scan when a later day fails after earlier days succeeded', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)]),
      bars: [bar(DAY1 + 5 * MINUTE_MS, { h: 105 }), bar(DAY2 + 5 * MINUTE_MS, { h: 105 })],
      readResult: (call) => (utcDayOf(call.fromUtcMs) === utcDayOf(DAY3)
        ? { ok: false, reason: 'read_failed', message: 'storage error' }
        : null),
    });
    const result = await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY3 + 60 * MINUTE_MS,
    }));
    // Not no_trigger, and no safe-prefix cursor.
    expect(result).toEqual({ kind: 'failed', reason: 'read_failed' });
    expect(reader.readCalls).toHaveLength(3);
  });

  it('stops before the failing day when an earlier day already triggered', async () => {
    const triggerBar = bar(DAY1 + 5 * MINUTE_MS, { h: 200 });
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2)]),
      bars: [triggerBar],
      readResult: (call) => (utcDayOf(call.fromUtcMs) === utcDayOf(DAY2)
        ? { ok: false, reason: 'read_failed', message: 'storage error' }
        : null),
    });
    expect(await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY2 + 60 * MINUTE_MS,
    }))).toEqual({ kind: 'first_trigger', bar: triggerBar });
  });
});

describe('scanPendingOrderForward — strict bar ordering', () => {
  function outOfOrderReader(bars: HistoricalBar[]): FakeReader {
    return createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      readResult: () => ({
        ok: true, bars, returnedFirstUtcMs: bars[0]?.t ?? null, returnedLastUtcMs: bars[bars.length - 1]?.t ?? null,
      }),
    });
  }

  it('accepts a strictly ascending chunk', async () => {
    const reader = outOfOrderReader([bar(DAY1 + MINUTE_MS, { h: 105 }), bar(DAY1 + 2 * MINUTE_MS, { h: 106 })]);
    expect(await scanPendingOrderForward(reader, request())).toEqual({ kind: 'no_trigger' });
  });

  it('fails on a duplicate bar start rather than deduplicating', async () => {
    const reader = outOfOrderReader([bar(DAY1 + MINUTE_MS, { h: 900 }), bar(DAY1 + MINUTE_MS, { h: 900 })]);
    expect(await scanPendingOrderForward(reader, request()))
      .toEqual({ kind: 'failed', reason: 'non_ascending' });
  });

  it('fails on a decreasing bar start rather than sorting', async () => {
    const reader = outOfOrderReader([bar(DAY1 + 2 * MINUTE_MS, { h: 900 }), bar(DAY1 + MINUTE_MS, { h: 900 })]);
    expect(await scanPendingOrderForward(reader, request()))
      .toEqual({ kind: 'failed', reason: 'non_ascending' });
  });

  /*
   * The regression that closed the first-review blocker. A malformed bar start
   * survived a purely relational ordering guard and could be returned as a
   * candidate carrying NaN canonical instants. It must now fail closed — and
   * fail, not degrade into no_trigger.
   */
  it('fails on a malformed bar start rather than returning it as a candidate', async () => {
    for (const malformed of [Number.NaN, Number.POSITIVE_INFINITY, DAY1 + 0.5, -1]) {
      // `h` is well past the order price, so a leaked bar WOULD be selected.
      const reader = outOfOrderReader([bar(malformed, { h: 900 })]);
      const result = await scanPendingOrderForward(reader, request());
      expect(result).toEqual({ kind: 'failed', reason: 'non_ascending' });
    }
  });

  it('fails on a malformed bar start in a later position, after valid bars', async () => {
    const reader = outOfOrderReader([
      bar(DAY1 + MINUTE_MS, { h: 105 }),
      bar(DAY1 + 2 * MINUTE_MS, { h: 105 }),
      bar(Number.NaN, { h: 900 }),
    ]);
    expect(await scanPendingOrderForward(reader, request()))
      .toEqual({ kind: 'failed', reason: 'non_ascending' });
  });

  it('treats no later chunk as authoritative once a chunk is malformed', async () => {
    const cleanTrigger = bar(DAY2 + 5 * MINUTE_MS, { h: 900 });
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2)]),
      readResult: (call) => {
        const bars = utcDayOf(call.fromUtcMs) === utcDayOf(DAY1)
          ? [bar(Number.NaN, { h: 900 })]
          : [cleanTrigger];
        return { ok: true, bars, returnedFirstUtcMs: bars[0].t, returnedLastUtcMs: bars[0].t };
      },
    });
    const result = await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY2 + 60 * MINUTE_MS,
    }));
    expect(result).toEqual({ kind: 'failed', reason: 'non_ascending' });
    // The scan stopped at the malformed chunk; the later day was never read.
    expect(reader.readCalls).toHaveLength(1);
  });

  it('still accepts valid, NON-minute-aligned bar starts', async () => {
    const unaligned = bar(DAY1 + MINUTE_MS + 137, { h: 900 });
    const reader = outOfOrderReader([bar(DAY1 + 137, { h: 105 }), unaligned]);
    expect(await scanPendingOrderForward(reader, request()))
      .toEqual({ kind: 'first_trigger', bar: unaligned });
  });

  it('fails when a later chunk does not advance past the previous chunk', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2)]),
      readResult: (call) => {
        const bars = utcDayOf(call.fromUtcMs) === utcDayOf(DAY1)
          ? [bar(DAY1 + 5 * MINUTE_MS, { h: 105 })]
          : [bar(DAY1 + 4 * MINUTE_MS, { h: 900 })];
        return { ok: true, bars, returnedFirstUtcMs: bars[0].t, returnedLastUtcMs: bars[0].t };
      },
    });
    expect(await scanPendingOrderForward(reader, request({
      previousCursorUtcMs: DAY1,
      targetCursorUtcMs: DAY2 + 60 * MINUTE_MS,
    }))).toEqual({ kind: 'failed', reason: 'non_ascending' });
  });
});

describe('scanPendingOrderForward — mutation and dependency absence', () => {
  it('mutates neither the request, the order terms nor the returned bar', async () => {
    const triggerBar = bar(DAY1 + 5 * MINUTE_MS, { h: 200 });
    const barBefore = { ...triggerBar };
    const scanRequest = request({ targetCursorUtcMs: DAY1 + 30 * MINUTE_MS });
    const requestBefore = JSON.parse(JSON.stringify(scanRequest));
    const reader = createFakeReader({ availability: availability([utcDayOf(DAY1)]), bars: [triggerBar] });

    await scanPendingOrderForward(reader, scanRequest);

    expect(JSON.parse(JSON.stringify(scanRequest))).toEqual(requestBefore);
    expect(triggerBar).toEqual(barBefore);
  });

  it('imports nothing that could mutate, mint an id or read a clock', () => {
    const specifiers = [...resolverSource.matchAll(/^import[^;]*?from '([^']+)';$/gm)].map((match) => match[1]);
    expect(specifiers.sort()).toEqual([
      './historicalBarReader.js',
      '@apptypes/marketData.js',
      '@apptypes/pendingOrder.js',
      '@calculations/pendingResolution.js',
    ].sort());
    // No repository, runtime, hook, storage, lock, clock or id-generation reach.
    for (const forbidden of [
      'backtestSessionRepository', 'replayRuntime', 'useReplaySessions', 'indexedDb',
      'idGenerator', 'Date.now', 'randomUUID', 'navigator.locks', 'localStorage',
      'appendPendingFill', 'saveProgress', 'snapshot.bars', 'displayTimeframe',
    ]) {
      expect(resolverSource).not.toContain(forbidden);
    }
  });
});

/**
 * B2e-c4 — the canonical-close EXISTENCE authority.
 *
 * Every fixture here closes at :30 past the minute, so any implementation that
 * bucketed by wall clock, floored by `MINUTE_MS`, or assumed `t % MINUTE_MS`
 * were zero would answer differently.
 */
describe('findLatestCanonicalClose — canonical trigger opportunity in (F, B]', () => {
  /** Bars deliberately OFF the wall-clock minute grid: they close at :30. */
  const OFFSET = 30_000;
  const OFF_GRID = [
    bar(DAY1 + OFFSET),                   // closes DAY1 + 90s
    bar(DAY1 + OFFSET + MINUTE_MS),       // closes DAY1 + 150s
    bar(DAY1 + OFFSET + 2 * MINUTE_MS),   // closes DAY1 + 210s
  ];
  const CLOSE_1 = DAY1 + OFFSET + MINUTE_MS;
  const CLOSE_2 = CLOSE_1 + MINUTE_MS;
  const CLOSE_3 = CLOSE_2 + MINUTE_MS;

  const offGridReader = (overrides: Partial<Parameters<typeof createFakeReader>[0]> = {}) =>
    createFakeReader({ availability: availability([utcDayOf(DAY1)]), bars: OFF_GRID, ...overrides });

  it('reports no close for a movement that stays inside one bar', async () => {
    const reader = offGridReader();
    // Strictly between two closes: the movement crosses no trigger opportunity,
    // so nothing needs certifying and the mover may publish untouched.
    const result = await findLatestCanonicalClose(reader, {
      series: SERIES, fromCursorUtcMs: CLOSE_1, toCursorUtcMs: CLOSE_1 + 40_000,
    });
    expect(result).toEqual({ kind: 'no_close' });
  });

  it('includes a close landing exactly on the target and excludes one on the floor', async () => {
    const reader = offGridReader();
    // `(F, B]` — B is inclusive by close...
    expect(await findLatestCanonicalClose(reader, {
      series: SERIES, fromCursorUtcMs: CLOSE_1, toCursorUtcMs: CLOSE_2,
    })).toEqual({ kind: 'found_close', latestCloseUtcMs: CLOSE_2 });
    // ...and F is exclusive, so a close sitting exactly on it is already
    // certified and must not be reported again.
    expect(await findLatestCanonicalClose(reader, {
      series: SERIES, fromCursorUtcMs: CLOSE_2, toCursorUtcMs: CLOSE_2 + 1,
    })).toEqual({ kind: 'no_close' });
  });

  it('returns the LATEST close when several are crossed at once', async () => {
    const reader = offGridReader();
    // One high-speed interval crossing three closes still yields one answer:
    // the frontier moves once, never once per bar.
    expect(await findLatestCanonicalClose(reader, {
      series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: CLOSE_3 + 5_000,
    })).toEqual({ kind: 'found_close', latestCloseUtcMs: CLOSE_3 });
  });

  it('treats a non-advancing interval as empty without touching the reader', async () => {
    const reader = offGridReader();
    for (const toCursorUtcMs of [CLOSE_2, CLOSE_2 - 1, 0]) {
      expect(await findLatestCanonicalClose(reader, {
        series: SERIES, fromCursorUtcMs: CLOSE_2, toCursorUtcMs,
      }), String(toCursorUtcMs)).toEqual({ kind: 'no_close' });
    }
    expect(reader.readCalls).toHaveLength(0);
    expect(reader.availabilityCalls).toHaveLength(0);
  });

  it('rejects an uncanonical interval rather than claiming absence', async () => {
    const reader = offGridReader();
    for (const from of [Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect(await findLatestCanonicalClose(reader, {
        series: SERIES, fromCursorUtcMs: from, toCursorUtcMs: CLOSE_3,
      }), String(from)).toEqual({ kind: 'failed', reason: 'invalid_scan_request' });
    }
    // A safe integer beyond the target is merely a non-advancing interval, which
    // is ordinary absence rather than a fault.
    expect(await findLatestCanonicalClose(reader, {
      series: SERIES, fromCursorUtcMs: Number.MAX_SAFE_INTEGER, toCursorUtcMs: CLOSE_3,
    })).toEqual({ kind: 'no_close' });
  });

  it('fails closed on every read, availability and ordering fault', async () => {
    // Claiming "no close" on unproven evidence would license exactly the
    // uncertified movement this authority exists to prevent.
    expect(await findLatestCanonicalClose(
      createFakeReader({ availability: { available: false }, bars: OFF_GRID }),
      { series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: CLOSE_3 },
    )).toEqual({ kind: 'failed', reason: 'availability_unavailable' });

    expect(await findLatestCanonicalClose(
      offGridReader({ readResult: () => ({ ok: false, reason: 'read_failed', message: 'io' }) }),
      { series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: CLOSE_3 },
    )).toEqual({ kind: 'failed', reason: 'read_failed' });

    expect(await findLatestCanonicalClose(
      offGridReader({ readResult: () => ({ ok: false, reason: 'series_unavailable' }) }),
      { series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: CLOSE_3 },
    )).toEqual({ kind: 'failed', reason: 'series_unavailable' });

    // A malformed or non-ascending run may never name a canonical close.
    const outOfOrder = [bar(DAY1 + OFFSET + MINUTE_MS), bar(DAY1 + OFFSET)];
    expect(await findLatestCanonicalClose(
      createFakeReader({
        availability: availability([utcDayOf(DAY1)]),
        readResult: () => ({ ok: true, bars: outOfOrder, returnedFirstUtcMs: outOfOrder[0].t, returnedLastUtcMs: outOfOrder[1].t }),
      }),
      { series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: CLOSE_3 },
    )).toEqual({ kind: 'failed', reason: 'non_ascending' });

    // An availability snapshot that moved between the opening and closing reads
    // invalidates the answer, exactly as the forward scanner treats it.
    expect(await findLatestCanonicalClose(
      createFakeReader({
        availability: [availability([utcDayOf(DAY1)]), availability([utcDayOf(DAY1), utcDayOf(DAY2)])],
        bars: OFF_GRID,
      }),
      { series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: CLOSE_3 },
    )).toEqual({ kind: 'failed', reason: 'availability_changed' });
  });

  it('counts only bars inside the requested window, never the reported extreme', async () => {
    // A reader that answers with bars outside the range it was asked about
    // must not be able to name a close this interval does not contain.
    const stray = [bar(DAY1 + OFFSET + 10 * MINUTE_MS)];
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1)]),
      readResult: () => ({ ok: true, bars: stray, returnedFirstUtcMs: stray[0].t, returnedLastUtcMs: stray[0].t }),
    });
    expect(await findLatestCanonicalClose(reader, {
      series: SERIES, fromCursorUtcMs: CLOSE_1, toCursorUtcMs: CLOSE_1 + 40_000,
    })).toEqual({ kind: 'no_close' });
  });

  it('proves absence only after exhausting every observed day it planned', async () => {
    const reader = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)]),
      bars: [bar(DAY1 + OFFSET)],
    });
    // The latest close is found on the FIRST day walked backwards, so the older
    // days are never read: existence is cheap, absence is thorough.
    expect(await findLatestCanonicalClose(reader, {
      series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: DAY3 + DAY_MS,
    })).toEqual({ kind: 'found_close', latestCloseUtcMs: DAY1 + OFFSET + MINUTE_MS });

    const empty = createFakeReader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY2), utcDayOf(DAY3)]),
      bars: [],
    });
    expect(await findLatestCanonicalClose(empty, {
      series: SERIES, fromCursorUtcMs: DAY1, toCursorUtcMs: DAY3 + DAY_MS,
    })).toEqual({ kind: 'no_close' });
    expect(empty.readCalls.length).toBeGreaterThanOrEqual(3);
  });
});
