import { describe, expect, it } from 'vitest';
import type { HistoricalBar, HistoricalSeriesIdentity } from '@apptypes/marketData.js';
import {
  computeDayAuthorityId,
  computeRangeAuthorityId,
  deriveCoveredUtcDays,
  encodeDayAuthority,
  encodeRangeAuthority,
  encodeSeriesAuthority,
} from './marketDataAuthority.js';

const SERIES: HistoricalSeriesIdentity = {
  root: 'NQ', expiryYear: 2026, expiryMonth: 3, timeframe: '1m',
};

const PRESENT_BAR: HistoricalBar = {
  t: 1772495940000, o: 100, h: 101, l: 99, c: 100.5, v: 42,
};

const PRESENT_DIGEST = 'c7ff992d8d67a14401efd9dbb4fff93e6250ac0fafc03ae9acde767ad6ca915c';
const ABSENT_DIGEST = '3aa40af4db7e77afdf28e5ad33fb88841e2f9f3fcd80fe3d0db63ca2342c0135';
const RANGE_DIGEST = '4eda2922d305c40c799bd0ab2cdfd19b36aed64329895810bfb3ac4b2b804bd6';
const ZERO_DIGEST = '8efc6577a8b585a4a9580cfb615cdd05c893232d55dfa6c58a7a11299a203022';
const ZERO_BYTES = '00000022544a41493a5265706c6179436f6e646974696f6e616c446179417574686f7269747901000000024e51000007ea03010000000a323032362d30332d303401000000010000019cb624f000405900000000000040594000000000004058c0000000000040590000000000000000000000000000';

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('canonical market-data authority golden vectors', () => {
  it('reproduces Vector 1 PRESENT', async () => {
    expect(await computeDayAuthorityId({ series: SERIES, day: '2026-03-02', state: 'PRESENT', bars: [PRESENT_BAR] }))
      .toBe(PRESENT_DIGEST);
  });

  it('reproduces Vector 2 ABSENT', async () => {
    expect(await computeDayAuthorityId({ series: SERIES, day: '2026-03-03', state: 'ABSENT' }))
      .toBe(ABSENT_DIGEST);
  });

  it('reproduces Vector 3 RANGE', async () => {
    const input = {
      series: SERIES,
      fromExclusiveUtcMs: 1772495880000,
      throughInclusiveUtcMs: 1772496060000,
      days: [
        { day: '2026-03-02', digest: PRESENT_DIGEST },
        { day: '2026-03-03', digest: ABSENT_DIGEST },
      ],
    } as const;
    expect(deriveCoveredUtcDays(input.fromExclusiveUtcMs, input.throughInclusiveUtcMs))
      .toEqual(['2026-03-02', '2026-03-03']);
    expect(await computeRangeAuthorityId(input)).toBe(RANGE_DIGEST);
  });

  it('reproduces Vector 4 bytes and digest for both signs of zero', async () => {
    const makeInput = (v: number) => ({
      series: SERIES,
      day: '2026-03-04',
      state: 'PRESENT' as const,
      bars: [{ t: 1772582400000, o: 100, h: 101, l: 99, c: 100, v }],
    });
    expect(hex(encodeDayAuthority(makeInput(-0)))).toBe(ZERO_BYTES);
    expect(hex(encodeDayAuthority(makeInput(+0)))).toBe(ZERO_BYTES);
    expect(await computeDayAuthorityId(makeInput(-0))).toBe(ZERO_DIGEST);
    expect(await computeDayAuthorityId(makeInput(+0))).toBe(ZERO_DIGEST);
  });

  it('reproduces Vector 5 across provenance and revision variations', async () => {
    const a = {
      series: { ...SERIES, provider: 'ninjatrader' }, day: '2026-03-02', state: 'PRESENT' as const,
      bars: [{ ...PRESENT_BAR, revision: 7 }], provenance: { source: 'first.csv' },
    };
    const b = {
      series: { ...SERIES, provider: 'future-provider' }, day: '2026-03-02', state: 'PRESENT' as const,
      bars: [{ ...PRESENT_BAR, revision: 99 }], provenance: { source: 'second.csv' },
    };
    expect(hex(encodeDayAuthority(a))).toBe(hex(encodeDayAuthority(b)));
    expect(await computeDayAuthorityId(a)).toBe(PRESENT_DIGEST);
    expect(await computeDayAuthorityId(b)).toBe(PRESENT_DIGEST);
  });
});

describe('canonical authority validation and equivalence', () => {
  it('encodes equivalent independently constructed objects identically', () => {
    const first = { series: SERIES, day: '2026-03-02', state: 'PRESENT' as const, bars: [PRESENT_BAR] };
    const second = {
      bars: [{ v: 42, c: 100.5, l: 99, h: 101, o: 100, t: 1772495940000 }],
      state: 'PRESENT' as const, day: ['2026', '03', '02'].join('-'), series: { ...SERIES },
    };
    expect(encodeDayAuthority(first)).toEqual(encodeDayAuthority(second));
  });

  it.each([
    ['invalid month', { ...SERIES, expiryMonth: 0 }],
    ['invalid month above range', { ...SERIES, expiryMonth: 13 }],
    ['fractional year', { ...SERIES, expiryYear: 2026.5 }],
    ['unsafe year', { ...SERIES, expiryYear: Number.MAX_SAFE_INTEGER }],
    ['unsupported timeframe', { ...SERIES, timeframe: '5m' }],
    ['unsupported root', { ...SERIES, root: 'nq' }],
  ])('rejects %s', (_label, series) => {
    expect(() => encodeSeriesAuthority(series as HistoricalSeriesIdentity)).toThrow();
  });

  it.each(['2026-3-02', '2026/03/02', '2026-03-02T00:00:00Z', '2026-02-29', '2026-13-01'])
    ('rejects invalid or impossible UTC day %s', (day) => {
      expect(() => encodeDayAuthority({ series: SERIES, day, state: 'ABSENT' })).toThrow();
    });

  it('rejects non-NFC and unpaired-surrogate strings before UTF-8 encoding', () => {
    expect(() => encodeSeriesAuthority({ ...SERIES, root: 'N\u0303Q' } as HistoricalSeriesIdentity)).toThrow(/NFC/);
    expect(() => encodeSeriesAuthority({ ...SERIES, root: 'N\ud800' } as HistoricalSeriesIdentity)).toThrow(/surrogate/);
  });

  const valid = (bar: HistoricalBar) => ({
    series: SERIES, day: '2026-03-02', state: 'PRESENT' as const, bars: [bar],
  });

  it.each([
    ['timestamp outside day', { ...PRESENT_BAR, t: 1772409540000 }],
    ['timestamp not minute-aligned', { ...PRESENT_BAR, t: PRESENT_BAR.t + 1 }],
    ['unsafe timestamp', { ...PRESENT_BAR, t: Number.MAX_SAFE_INTEGER }],
    ['unsafe volume', { ...PRESENT_BAR, v: Number.MAX_SAFE_INTEGER + 1 }],
    ['negative volume', { ...PRESENT_BAR, v: -1 }],
    ['NaN OHLC', { ...PRESENT_BAR, o: Number.NaN }],
    ['Infinity OHLC', { ...PRESENT_BAR, h: Number.POSITIVE_INFINITY }],
    ['negative Infinity OHLC', { ...PRESENT_BAR, l: Number.NEGATIVE_INFINITY }],
    ['nonpositive OHLC', { ...PRESENT_BAR, c: 0 }],
    ['high below open', { ...PRESENT_BAR, h: 99.5 }],
    ['high below close', { ...PRESENT_BAR, h: 100.25 }],
    ['low above open', { ...PRESENT_BAR, l: 100.25 }],
    ['low above close', { ...PRESENT_BAR, l: 100.75 }],
  ])('rejects %s', (_label, bar) => {
    expect(() => encodeDayAuthority(valid(bar))).toThrow();
  });

  it('rejects missing and malformed bar fields without coercion', () => {
    const missing = { ...PRESENT_BAR } as Partial<HistoricalBar>;
    delete missing.c;
    expect(() => encodeDayAuthority(valid(missing as HistoricalBar))).toThrow();
    expect(() => encodeDayAuthority(valid({ ...PRESENT_BAR, v: '42' as unknown as number }))).toThrow();
  });

  it('rejects duplicate and descending timestamps', () => {
    const previous = { ...PRESENT_BAR, t: PRESENT_BAR.t - 60_000 };
    expect(() => encodeDayAuthority({ ...valid(PRESENT_BAR), bars: [PRESENT_BAR, PRESENT_BAR] })).toThrow(/increasing/);
    expect(() => encodeDayAuthority({ ...valid(PRESENT_BAR), bars: [PRESENT_BAR, previous] })).toThrow(/increasing/);
  });

  it('rejects PRESENT with zero bars and ABSENT with bars', () => {
    expect(() => encodeDayAuthority({ series: SERIES, day: '2026-03-02', state: 'PRESENT', bars: [] })).toThrow();
    expect(() => encodeDayAuthority({
      series: SERIES, day: '2026-03-02', state: 'ABSENT', bars: [PRESENT_BAR],
    } as never)).toThrow();
  });

  it('rejects more than 1440 PRESENT bars', () => {
    const bars = Array.from({ length: 1441 }, (_, index) => ({
      ...PRESENT_BAR, t: Date.UTC(2026, 2, 2) + index * 60_000,
    }));
    expect(() => encodeDayAuthority({ series: SERIES, day: '2026-03-02', state: 'PRESENT', bars })).toThrow();
  });

  const validRange = () => ({
    series: SERIES,
    fromExclusiveUtcMs: 1772495880000,
    throughInclusiveUtcMs: 1772496060000,
    days: [
      { day: '2026-03-02', digest: PRESENT_DIGEST },
      { day: '2026-03-03', digest: ABSENT_DIGEST },
    ],
  });

  it.each([
    ['malformed SHA hex', 'z'.repeat(64)],
    ['uppercase SHA hex', PRESENT_DIGEST.toUpperCase()],
    ['short SHA hex', PRESENT_DIGEST.slice(2)],
  ])('rejects %s', (_label, digest) => {
    const input = validRange(); input.days[0] = { day: '2026-03-02', digest };
    expect(() => encodeRangeAuthority(input)).toThrow();
  });

  it('rejects wrong raw digest byte length', () => {
    const input = validRange(); input.days[0] = { day: '2026-03-02', digest: new Uint8Array(31) } as never;
    expect(() => encodeRangeAuthority(input)).toThrow();
  });

  it('rejects unsafe endpoints and through <= from', () => {
    const equal = validRange(); equal.throughInclusiveUtcMs = equal.fromExclusiveUtcMs;
    expect(() => encodeRangeAuthority(equal)).toThrow();
    const reversed = validRange(); reversed.throughInclusiveUtcMs = reversed.fromExclusiveUtcMs - 1;
    expect(() => encodeRangeAuthority(reversed)).toThrow();
    const unsafe = validRange(); unsafe.throughInclusiveUtcMs = Number.MAX_SAFE_INTEGER + 1;
    expect(() => encodeRangeAuthority(unsafe)).toThrow();
  });

  it('rejects duplicate, unordered, omitted, and extra covered days', () => {
    const duplicate = validRange(); duplicate.days[1] = { ...duplicate.days[0] };
    expect(() => encodeRangeAuthority(duplicate)).toThrow();
    const unordered = validRange(); unordered.days.reverse();
    expect(() => encodeRangeAuthority(unordered)).toThrow();
    const omitted = validRange(); omitted.days.pop();
    expect(() => encodeRangeAuthority(omitted)).toThrow();
    const extra = validRange(); extra.days.push({ day: '2026-03-04', digest: ABSENT_DIGEST });
    expect(() => encodeRangeAuthority(extra)).toThrow();
  });

  it('derives UTC covered days across midnight and DST dates without local-time arithmetic', () => {
    expect(deriveCoveredUtcDays(Date.parse('2026-03-08T23:59:00Z'), Date.parse('2026-03-09T00:01:00Z')))
      .toEqual(['2026-03-08', '2026-03-09']);
    expect(deriveCoveredUtcDays(Date.parse('2026-11-01T23:59:00Z'), Date.parse('2026-11-02T00:01:00Z')))
      .toEqual(['2026-11-01', '2026-11-02']);
  });

  it('permits a valid interval containing no capable minute close', () => {
    expect(deriveCoveredUtcDays(1, 59_999)).toEqual([]);
  });
});
