import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import resolverSource from './protectiveOrderResolver.ts?raw';
import * as calculationApi from '@calculations/backtestSession.js';
import * as resolverApi from './protectiveOrderResolver.js';
import type { BacktestAction, BacktestSession } from '@apptypes/backtestSession.js';
import { DAY_MS, MINUTE_MS, utcDayOf, type HistoricalBar } from '@apptypes/marketData.js';
import type { ProtectiveOrderEvent } from '@apptypes/protectiveOrder.js';
import type {
  HistoricalAvailability, HistoricalBarReader, HistoricalReadRequest, HistoricalReadResult,
} from './historicalBarReader.js';
import {
  scanProtectiveOrdersForward, verifyManualExitNoTriggerCertification,
  type ProtectiveResolutionResult, type ProtectiveScanRequest,
} from './protectiveOrderResolver.js';
import type { ProtectiveTriggerDecision } from '@calculations/protectiveResolution.js';

const DAY1 = Date.UTC(2026, 7, 20);
const DAY2 = DAY1 + DAY_MS;
const DAY3 = DAY2 + DAY_MS;
const F = DAY1 + 5 * MINUTE_MS;
const B = DAY1 + 10 * MINUTE_MS;
const ENTRY_ID = '11111111-1111-4111-8111-111111111111';
const EXIT_ID = '22222222-2222-4222-8222-222222222222';
const TRADE_ID = '33333333-3333-4333-8333-333333333333';
const STOP_ID = '44444444-4444-4444-8444-444444444444';
const TAKE_ID = '55555555-5555-4555-8555-555555555555';
const NEXT_ID = '66666666-6666-4666-8666-666666666666';
const SESSION_ID = '77777777-7777-4777-8777-777777777777';
const ISO = '2026-08-20T00:00:00.000Z';

function marketEntry(side: 'long' | 'short' = 'long'): BacktestAction {
  return {
    actionVersion: 1, actionId: ENTRY_ID, tradeId: TRADE_ID, sessionId: SESSION_ID,
    sequence: 1, kind: 'entry', side, quantity: 2, initialStopPrice: null,
    fill: {
      decisionUtcMs: DAY1, sourceBarStartUtcMs: DAY1 - MINUTE_MS,
      sourceBarCloseUtcMs: DAY1, price: 100, basis: 'revealed_1m_close',
    },
    clientCreatedAt: ISO,
  };
}

function created(overrides: Partial<Extract<ProtectiveOrderEvent, { kind: 'CREATED' }>> = {}) {
  return {
    kind: 'CREATED' as const, protectiveOrderId: STOP_ID, tradeId: TRADE_ID,
    eventUtcMs: DAY1 + 1, type: 'stop_loss' as const, price: 99.75,
    capturedReferencePrice: 100, ...overrides,
  };
}

function cancelled(protectiveOrderId: string, eventUtcMs: number): ProtectiveOrderEvent {
  return { kind: 'CANCELLED', protectiveOrderId, eventUtcMs };
}

function session(overrides: Partial<BacktestSession> = {}): BacktestSession {
  return {
    schemaVersion: 5, sessionId: SESSION_ID,
    series: { root: 'NQ', expiryYear: 2026, expiryMonth: 9, timeframe: '1m' },
    status: 'active', createdAt: ISO, updatedAt: ISO, startedAtReplayUtcMs: DAY1,
    cursorUtcMs: B, displayTimeframe: '1m', speed: 1, revision: 1,
    actions: [marketEntry()], orderEvents: [], protectionEvents: [created()],
    conditionalOrderFrontierUtcMs: B, ...overrides,
  };
}

function bar(t: number, overrides: Partial<HistoricalBar> = {}): HistoricalBar {
  return { t, o: 100, h: 100, l: 100, c: 100, v: 1, ...overrides };
}

function availability(days = [utcDayOf(DAY1)], first = DAY1, last = DAY3): HistoricalAvailability {
  return { available: true, observedFirstUtcMs: first, observedLastUtcMs: last, observedDays: days };
}

interface FakeReader extends HistoricalBarReader {
  readCalls: HistoricalReadRequest[];
  availabilityCalls: number;
}

function reader(options: {
  bars?: HistoricalBar[];
  availability?: HistoricalAvailability | HistoricalAvailability[];
  readResult?: (request: HistoricalReadRequest) => HistoricalReadResult | null;
} = {}): FakeReader {
  const bars = options.bars ?? [];
  const snapshots = Array.isArray(options.availability)
    ? options.availability : [options.availability ?? availability()];
  const result: FakeReader = {
    readCalls: [], availabilityCalls: 0,
    async getLocalAvailability() {
      const value = snapshots[Math.min(result.availabilityCalls, snapshots.length - 1)];
      result.availabilityCalls += 1;
      return value;
    },
    async readBars(request) {
      result.readCalls.push(request);
      const override = options.readResult?.(request) ?? null;
      if (override !== null) return override;
      const matched = bars.filter((candidate) => candidate.t >= request.fromUtcMs && candidate.t < request.toUtcMs);
      return { ok: true, bars: matched, returnedFirstUtcMs: matched[0]?.t ?? null,
        returnedLastUtcMs: matched[matched.length - 1]?.t ?? null };
    },
  };
  return result;
}

function request(overrides: Partial<ProtectiveScanRequest> = {}): ProtectiveScanRequest {
  return { session: session(), previousCursorUtcMs: F, targetCursorUtcMs: B, ...overrides };
}

describe('canonical protective scan bounds and authority', () => {
  it('uses exact (F,B] bounds, canonical 1m session series, and two availability reads', async () => {
    const source = reader();
    const result = await scanProtectiveOrdersForward(source, request());
    expect(result).toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });
    if (result.kind !== 'no_trigger') throw new Error('expected no_trigger');
    expect(verifyManualExitNoTriggerCertification(result.certification, session(), F, B)).toBe(true);
    expect(source.readCalls).toEqual([{
      series: session().series, fromUtcMs: F - MINUTE_MS + 1, toUtcMs: B - MINUTE_MS + 1,
    }]);
    expect(source.availabilityCalls).toBe(2);
  });

  it('does no reader work for a non-advancing valid interval', async () => {
    const source = reader();
    const result = await scanProtectiveOrdersForward(source, request({ targetCursorUtcMs: F }));
    expect(result).toEqual({ kind: 'no_trigger' });
    expect(result).not.toHaveProperty('certification');
    expect(source.readCalls).toEqual([]);
    expect(source.availabilityCalls).toBe(0);
  });

  it('rejects invalid session and unsafe request inputs before reader work', async () => {
    const source = reader();
    const invalid = { ...session(), protectionEvents: [{ ...created(), price: 0 }] } as BacktestSession;
    expect(await scanProtectiveOrdersForward(source, request({ session: invalid })))
      .toEqual({ kind: 'failed', reason: 'invalid_session' });
    expect(await scanProtectiveOrdersForward(source, request({ targetCursorUtcMs: Number.NaN })))
      .toEqual({ kind: 'failed', reason: 'invalid_scan_request' });
    expect(source.readCalls).toEqual([]);
  });

  it('ignores display timeframe and mutates neither session nor bars', async () => {
    const trigger = bar(F, { l: 99 });
    const input = session({ displayTimeframe: '15m' });
    const before = structuredClone(input);
    const source = reader({ bars: [trigger] });
    const triggerBefore = { ...trigger };
    expect(await scanProtectiveOrdersForward(source, request({ session: input })))
      .toMatchObject({ kind: 'first_trigger', decision: { protectiveOrderId: STOP_ID } });
    expect(input).toEqual(before);
    expect(trigger).toEqual(triggerBefore);
  });
});

describe('lifecycle projection advances at each canonical close', () => {
  it('excludes creation at a close, but allows a mid-bar creation at that close', async () => {
    const start = F;
    const close = start + MINUTE_MS;
    const trigger = bar(start, { l: 99 });
    const atClose = session({ protectionEvents: [created({ eventUtcMs: close })] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [trigger] }), request({ session: atClose })))
      .toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });
    const midBar = session({ protectionEvents: [created({ eventUtcMs: start + 1 })] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [trigger] }), request({ session: midBar })))
      .toMatchObject({ kind: 'first_trigger', decision: { decisionUtcMs: close } });
  });

  it('honors cancellation before a candidate and preserves a trigger before cancellation', async () => {
    const first = bar(F, { l: 100 });
    const second = bar(F + MINUTE_MS, { l: 99 });
    const cancelledBefore = session({ protectionEvents: [created(), cancelled(STOP_ID, second.t + MINUTE_MS - 1)] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [first, second] }), request({ session: cancelledBefore })))
      .toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });
    const cancelledLater = session({ protectionEvents: [created(), cancelled(STOP_ID, second.t + MINUTE_MS + 1)] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [first, second] }), request({ session: cancelledLater })))
      .toMatchObject({ kind: 'first_trigger', decision: { sourceBarStartUtcMs: second.t } });
  });

  it('includes a trigger exactly at the cancellation instant', async () => {
    const trigger = bar(F, { l: 99 });
    const close = trigger.t + MINUTE_MS;
    const input = session({ protectionEvents: [created(), cancelled(STOP_ID, close)] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [trigger] }), request({ session: input })))
      .toMatchObject({ kind: 'first_trigger', decision: { decisionUtcMs: close } });
  });

  it('gives same-instant create/cancel no decision and switches cancel/recreate strictly after K', async () => {
    const k = F + MINUTE_MS;
    const atK = bar(k - MINUTE_MS, { l: 99 });
    const afterK = bar(k, { l: 99 });
    const simultaneous = session({ protectionEvents: [created({ eventUtcMs: k }), cancelled(STOP_ID, k)] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [atK] }), request({ session: simultaneous })))
      .toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });

    const replaced = session({ protectionEvents: [
      created(), cancelled(STOP_ID, k),
      created({ protectiveOrderId: NEXT_ID, eventUtcMs: k, price: 99.5 }),
    ] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [atK] }), request({ session: replaced })))
      .toMatchObject({ kind: 'first_trigger', decision: { protectiveOrderId: STOP_ID } });
    expect(await scanProtectiveOrdersForward(reader({ bars: [afterK] }), request({
      session: replaced, previousCursorUtcMs: k, targetCursorUtcMs: k + MINUTE_MS,
    }))).toMatchObject({ kind: 'first_trigger', decision: { protectiveOrderId: NEXT_ID } });
  });

  it('ignores a future creation and supports sequential protection lifecycles', async () => {
    const firstStart = F;
    const secondStart = F + 2 * MINUTE_MS;
    const future = session({ protectionEvents: [created({ eventUtcMs: B + 1 })] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [bar(firstStart, { l: 99 })] }), request({ session: future })))
      .toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });

    const sequential = session({ protectionEvents: [
      created(), cancelled(STOP_ID, firstStart + MINUTE_MS),
      created({ protectiveOrderId: NEXT_ID, eventUtcMs: firstStart + MINUTE_MS, price: 99.5 }),
    ] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [
      bar(firstStart, { l: 100 }), bar(secondStart, { l: 99 }),
    ] }), request({ session: sequential })))
      .toMatchObject({ kind: 'first_trigger', decision: { protectiveOrderId: NEXT_ID } });
  });

  it('includes the FILLED terminal boundary', async () => {
    const trigger = bar(F, { l: 99 });
    const close = F + MINUTE_MS;
    const exit: BacktestAction = {
      actionVersion: 1, actionId: EXIT_ID, tradeId: TRADE_ID, sessionId: SESSION_ID,
      sequence: 2, kind: 'exit', quantity: 2,
      fill: { decisionUtcMs: close, sourceBarStartUtcMs: F, sourceBarCloseUtcMs: close,
        price: 99.75, basis: 'protective_order_trigger', protectiveOrderId: STOP_ID },
      clientCreatedAt: ISO,
    };
    const filledSession = session({
      actions: [marketEntry(), exit],
      protectionEvents: [created(), { kind: 'FILLED', protectiveOrderId: STOP_ID, eventUtcMs: close, actionId: EXIT_ID }],
    });
    expect(await scanProtectiveOrdersForward(reader({ bars: [trigger] }), request({ session: filledSession })))
      .toMatchObject({ kind: 'first_trigger', decision: { decisionUtcMs: close } });
  });
});

describe('earliest-close, sparse-day, and same-bar selection', () => {
  it('returns the earliest trigger across many sparse bars', async () => {
    const first = bar(F + MINUTE_MS, { l: 99 });
    const later = bar(F + 3 * MINUTE_MS, { l: 90 });
    expect(await scanProtectiveOrdersForward(reader({ bars: [bar(F), first, later] }), request()))
      .toMatchObject({ kind: 'first_trigger', decision: { sourceBarStartUtcMs: first.t, fillPrice: 99.75 } });
  });

  it('scans observed UTC days in one ascending pass and skips absent days', async () => {
    const trigger = bar(DAY3 + MINUTE_MS, { l: 99 });
    const source = reader({
      availability: availability([utcDayOf(DAY1), utcDayOf(DAY3)]), bars: [trigger],
    });
    const result = await scanProtectiveOrdersForward(source, request({
      previousCursorUtcMs: DAY1, targetCursorUtcMs: DAY3 + 2 * MINUTE_MS,
    }));
    expect(result).toMatchObject({ kind: 'first_trigger', decision: { sourceBarStartUtcMs: trigger.t } });
    expect(source.readCalls).toHaveLength(2);
    expect(source.readCalls.map((call) => utcDayOf(call.fromUtcMs))).toEqual([utcDayOf(DAY1), utcDayOf(DAY3)]);
  });

  it.each([
    ['long', 98, 102, 98, 'stop_loss'],
    ['short', 102, 102, 98, 'stop_loss'],
  ] as const)('applies %s same-bar policy with both legs in one pass', async (side, o, h, l, type) => {
    const stop = side === 'long' ? created() : created({ price: 100.25, capturedReferencePrice: 100 });
    const take = side === 'long'
      ? created({ protectiveOrderId: TAKE_ID, type: 'take_profit', price: 100.25 })
      : created({ protectiveOrderId: TAKE_ID, type: 'take_profit', price: 99.75 });
    const input = session({ actions: [marketEntry(side)], protectionEvents: [stop, take] });
    expect(await scanProtectiveOrdersForward(reader({ bars: [bar(F, { o, h, l })] }), request({ session: input })))
      .toMatchObject({ kind: 'first_trigger', decision: { type } });
  });
});

describe('canonical first-trigger evidence', () => {
  it.each([
    {
      name: 'long stop loss with a gap through the trigger', side: 'long' as const,
      protection: created({ price: 99.75 }),
      evidence: bar(F, { o: 98.13, h: 101.37, l: 97.91, c: 100.44, v: 111 }),
      fillPrice: 98.13,
    },
    {
      name: 'short stop loss', side: 'short' as const,
      protection: created({ price: 100.25 }),
      evidence: bar(F, { o: 99.11, h: 100.61, l: 98.73, c: 100.17, v: 222 }),
      fillPrice: 100.25,
    },
    {
      name: 'long take profit', side: 'long' as const,
      protection: created({ protectiveOrderId: TAKE_ID, type: 'take_profit', price: 100.25 }),
      evidence: bar(F, { o: 99.43, h: 101.29, l: 99.07, c: 100.83, v: 333 }),
      fillPrice: 100.25,
    },
    {
      name: 'short take profit', side: 'short' as const,
      protection: created({ protectiveOrderId: TAKE_ID, type: 'take_profit', price: 99.75 }),
      evidence: bar(F, { o: 100.57, h: 101.31, l: 99.19, c: 99.61, v: 444 }),
      fillPrice: 99.75,
    },
  ])('returns the exact reader-produced bar for $name', async ({ side, protection, evidence, fillPrice }) => {
    const input = session({ actions: [marketEntry(side)], protectionEvents: [protection] });
    const source = reader({ bars: [evidence] });
    const result = await scanProtectiveOrdersForward(source, request({ session: input }));
    expect(result.kind).toBe('first_trigger');
    if (result.kind !== 'first_trigger') throw new Error('expected first_trigger');

    expect(source.readCalls).toHaveLength(1);
    expect(result.bar).toBe(evidence);
    expect(result.bar).toEqual(evidence);
    expect(result.bar).toEqual({
      t: evidence.t, o: evidence.o, h: evidence.h, l: evidence.l,
      c: evidence.c, v: evidence.v,
    });
    expect(result.decision).toMatchObject({
      protectiveOrderId: protection.protectiveOrderId,
      type: protection.type,
      fillPrice,
      sourceBarStartUtcMs: result.bar.t,
      sourceBarCloseUtcMs: result.bar.t + MINUTE_MS,
      decisionUtcMs: result.bar.t + MINUTE_MS,
    });
  });

  it('atomically returns the exact earliest triggering bar, not a timestamp substitute or later bar', async () => {
    const earliest = bar(F + MINUTE_MS, { o: 100.11, h: 100.73, l: 99.41, c: 99.91, v: 551 });
    const sameTimestampSubstitute = bar(earliest.t, {
      o: 99.75, h: 102.17, l: 97.63, c: 101.19, v: 552,
    });
    const later = bar(F + 2 * MINUTE_MS, { o: 98.21, h: 103.37, l: 96.43, c: 102.29, v: 553 });
    const result = await scanProtectiveOrdersForward(
      reader({ bars: [bar(F, { o: 100.01, h: 100.51, l: 99.81, c: 100.21, v: 550 }), earliest, later] }),
      request(),
    );
    expect(result.kind).toBe('first_trigger');
    if (result.kind !== 'first_trigger') throw new Error('expected first_trigger');

    expect(result.bar).toBe(earliest);
    expect(result.bar).not.toBe(sameTimestampSubstitute);
    expect(result.bar).not.toEqual(sameTimestampSubstitute);
    expect(result.bar).not.toBe(later);
    expect(result.decision.sourceBarStartUtcMs).toBe(earliest.t);
  });

  it('narrows trigger evidence to first_trigger only', () => {
    type FirstTrigger = Extract<ProtectiveResolutionResult, { kind: 'first_trigger' }>;
    type OtherResults = Exclude<ProtectiveResolutionResult, { kind: 'first_trigger' }>;
    expectTypeOf<FirstTrigger['decision']>().toEqualTypeOf<ProtectiveTriggerDecision>();
    expectTypeOf<FirstTrigger['bar']>().toEqualTypeOf<HistoricalBar>();
    expectTypeOf<Extract<OtherResults, { bar: unknown }>>().toEqualTypeOf<never>();
  });
});

describe('availability, read, and canonical-bar failures', () => {
  it('fails unavailable availability and invalid observed days', async () => {
    expect(await scanProtectiveOrdersForward(reader({ availability: { available: false } }), request()))
      .toEqual({ kind: 'failed', reason: 'availability_unavailable' });
    expect(await scanProtectiveOrdersForward(reader({ availability: availability(['2026-8-20']) }), request()))
      .toEqual({ kind: 'failed', reason: 'invalid_observed_day' });
  });

  it.each(['series_unavailable', 'read_failed'] as const)('propagates %s without claiming no_trigger', async (reason) => {
    const readResult: HistoricalReadResult = reason === 'series_unavailable'
      ? { ok: false, reason } : { ok: false, reason, message: 'io' };
    expect(await scanProtectiveOrdersForward(reader({ readResult: () => readResult }), request()))
      .toEqual({ kind: 'failed', reason });
  });

  it('rechecks availability after an early trigger and discards it when availability changed', async () => {
    const source = reader({
      bars: [bar(F, { l: 99 })],
      availability: [availability(), availability([utcDayOf(DAY1), utcDayOf(DAY2)])],
    });
    expect(await scanProtectiveOrdersForward(source, request()))
      .toEqual({ kind: 'failed', reason: 'availability_changed' });
    expect(source.availabilityCalls).toBe(2);
  });

  it('fails malformed or out-of-range bars as invalid_bar', async () => {
    for (const malformed of [bar(F, { h: 99 }), bar(F, { o: Number.NaN }), bar(B + MINUTE_MS)]) {
      const source = reader({ readResult: () => ({ ok: true, bars: [malformed],
        returnedFirstUtcMs: malformed.t, returnedLastUtcMs: malformed.t }) });
      expect(await scanProtectiveOrdersForward(source, request()))
        .toEqual({ kind: 'failed', reason: 'invalid_bar' });
    }
  });

  it.each([
    [bar(F), bar(F)],
    [bar(F + MINUTE_MS), bar(F)],
  ])('fails duplicate/decreasing starts without sorting %#', async (...bars) => {
    const source = reader({ readResult: () => ({ ok: true, bars,
      returnedFirstUtcMs: bars[0].t, returnedLastUtcMs: bars[bars.length - 1].t }) });
    expect(await scanProtectiveOrdersForward(source, request()))
      .toEqual({ kind: 'failed', reason: 'non_ascending' });
  });
});

describe('resolver-owned manual Exit certification provenance', () => {
  async function issue(input = session(), from = F, through = B) {
    const result = await scanProtectiveOrdersForward(reader(), request({
      session: input, previousCursorUtcMs: from, targetCursorUtcMs: through,
    }));
    expect(result).toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });
    if (result.kind !== 'no_trigger' || result.certification === undefined) {
      throw new Error('expected certified no_trigger');
    }
    return result.certification;
  }

  it('is authentic, rejects structural copies/plain objects, and verifies non-consumingly', async () => {
    const input = session();
    const certification = await issue(input);
    expect(verifyManualExitNoTriggerCertification(certification, input, F, B)).toBe(true);
    expect(verifyManualExitNoTriggerCertification(certification, input, F, B)).toBe(true);
    expect(verifyManualExitNoTriggerCertification({ ...certification }, input, F, B)).toBe(false);
    expect(verifyManualExitNoTriggerCertification(
      {} as typeof certification, input, F, B,
    )).toBe(false);
  });

  it('binds session, complete series, revision, exact F/E, trade, side, quantity, and every leg field', async () => {
    const input = session();
    const certification = await issue(input);
    const changed: BacktestSession[] = [
      { ...input, sessionId: '88888888-8888-4888-8888-888888888888' },
      { ...input, series: { ...input.series, root: 'ES' } },
      { ...input, series: { ...input.series, expiryYear: 2027 } },
      { ...input, series: { ...input.series, expiryMonth: 12 } },
      { ...input, revision: input.revision + 1 },
      { ...input, actions: [{ ...marketEntry(), tradeId: NEXT_ID }],
        protectionEvents: [{ ...created(), tradeId: NEXT_ID }] },
      { ...input, actions: [marketEntry('short')] },
      { ...input, actions: [{ ...marketEntry(), quantity: 3 }] },
      { ...input, protectionEvents: [{ ...created(), protectiveOrderId: NEXT_ID }] },
      { ...input, protectionEvents: [{ ...created(), tradeId: NEXT_ID }] },
      { ...input, protectionEvents: [{ ...created(), type: 'take_profit' }] },
      { ...input, protectionEvents: [{ ...created(), price: 99.5 }] },
      { ...input, protectionEvents: [{ ...created(), eventUtcMs: DAY1 + 2 }] },
      { ...input, protectionEvents: [created(), cancelled(STOP_ID, B)] },
    ];
    expect(verifyManualExitNoTriggerCertification(certification, input, F + 1, B)).toBe(false);
    expect(verifyManualExitNoTriggerCertification(certification, input, F, B + 1)).toBe(false);
    for (const candidate of changed) {
      expect(verifyManualExitNoTriggerCertification(certification, candidate, F, B)).toBe(false);
    }
  });

  it('returns no capability for empty, first_trigger, failed, and availability_changed outcomes', async () => {
    const empty = await scanProtectiveOrdersForward(reader(), request({ targetCursorUtcMs: F }));
    const trigger = await scanProtectiveOrdersForward(reader({ bars: [bar(F, { l: 99 })] }), request());
    const failed = await scanProtectiveOrdersForward(reader({ availability: { available: false } }), request());
    const changed = await scanProtectiveOrdersForward(reader({
      availability: [availability(), availability([utcDayOf(DAY1), utcDayOf(DAY2)])],
    }), request());
    for (const result of [empty, trigger, failed, changed]) expect(result).not.toHaveProperty('certification');
    for (const result of [empty, failed, changed]) {
      expect(result).not.toHaveProperty('decision');
      expect(result).not.toHaveProperty('bar');
    }
    expect(trigger).toMatchObject({ kind: 'first_trigger', decision: expect.any(Object), bar: expect.any(Object) });

    const advancing = await scanProtectiveOrdersForward(reader(), request());
    expect(advancing).toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });
    expect(advancing).not.toHaveProperty('decision');
    expect(advancing).not.toHaveProperty('bar');
  });

  it('does not resolve or expose certification before the final availability check completes', async () => {
    let release!: (value: HistoricalAvailability) => void;
    const finalAvailability = new Promise<HistoricalAvailability>((resolve) => { release = resolve; });
    let calls = 0;
    const source: HistoricalBarReader = {
      async getLocalAvailability() {
        calls += 1;
        return calls === 1 ? availability() : finalAvailability;
      },
      async readBars() {
        return { ok: true, bars: [], returnedFirstUtcMs: null, returnedLastUtcMs: null };
      },
    };
    let settled = false;
    const pending = scanProtectiveOrdersForward(source, request()).then((result) => {
      settled = true;
      return result;
    });
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(settled).toBe(false);
    release(availability());
    const result = await pending;
    expect(result).toMatchObject({ kind: 'no_trigger', certification: expect.any(Object) });
  });

  it('exports verification but no generic certification creator from either public module', () => {
    expect(Object.keys(calculationApi).filter((name) => /Certification/i.test(name))).toEqual([]);
    expect(Object.keys(resolverApi).filter((name) => /Certification/i.test(name)))
      .toEqual(['verifyManualExitNoTriggerCertification']);
    expect(resolverSource).not.toMatch(/export\s+function\s+(?:certify|mint|create)\w*Certification/i);
  });
});

describe('scanner purity and dependency boundary', () => {
  it('imports no repository, runtime, hook, UI, persistence, clock, or id source', () => {
    for (const forbidden of [
      'backtestSessionRepository', 'replayRuntime', 'useReplaySessions', 'indexedDb',
      'Date.now', 'randomUUID', 'appendProtective', 'saveProgress', 'displayTimeframe',
    ]) expect(resolverSource).not.toContain(forbidden);
  });

  it('performs one reader call at a time without sleeps', async () => {
    const source = reader();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    await scanProtectiveOrdersForward(source, request());
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
