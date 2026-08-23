import { describe, expect, it } from 'vitest';
import {
  REPLAY_STATUS_DEFAULTS, REPLAY_STATUS_UNAVAILABLE,
  resolveReplayStatusOhlc, resolveReplayStatusOhlcVisible,
} from './replayStatusLine.js';
import { getFuturesInstrument } from '@constants/futuresInstruments.js';
import type { HistoricalBar } from '@apptypes/marketData.js';

const NQ_TICK = getFuturesInstrument('NQ').tickSize;
const T0 = Date.parse('2016-03-01T00:00:00Z');
const MINUTE = 60_000;

const bar = (t: number, o: number, h: number, l: number, c: number, v = 7): HistoricalBar =>
  ({ t, o, h, l, c, v });

describe('REPLAY_STATUS_DEFAULTS', () => {
  /*
   * The default is `true` as a PRODUCT decision: UX-5C-b ships the status line
   * visible. It is asserted here because it is the one value three consumers
   * share — `DEFAULT_SETTINGS`, the resolver's fallback and the category's Reset.
   */
  it('ships the OHLC group visible', () => {
    expect(REPLAY_STATUS_DEFAULTS.replayStatusOhlcVisible).toBe(true);
  });

  it('holds exactly one key, because UX-5C-b implements exactly one control', () => {
    expect(Object.keys(REPLAY_STATUS_DEFAULTS)).toEqual(['replayStatusOhlcVisible']);
  });
});

describe('resolveReplayStatusOhlcVisible', () => {
  it('passes a real stored boolean through', () => {
    expect(resolveReplayStatusOhlcVisible(true)).toBe(true);
    expect(resolveReplayStatusOhlcVisible(false)).toBe(false);
  });

  /* The "settings written before UX-5C-b" case, and the malformed case, are one
     code path: neither is a boolean, so both resolve to the released default. */
  it('falls back to the default for a missing or malformed value', () => {
    for (const value of [undefined, null, 'true', 'false', 0, 1, {}, []]) {
      expect(resolveReplayStatusOhlcVisible(value), String(value)).toBe(true);
    }
  });
});

describe('resolveReplayStatusOhlc', () => {
  it('describes the LAST displayed bar, not the first', () => {
    const bars = [
      bar(T0, 4100, 4101, 4099, 4100.5),
      bar(T0 + MINUTE, 4194.25, 4196, 4193.75, 4195.5),
    ];
    expect(resolveReplayStatusOhlc(bars, NQ_TICK))
      .toEqual({ o: '4194.25', h: '4196.00', l: '4193.75', c: '4195.50' });
  });

  it('maps each value to its own field', () => {
    const ohlc = resolveReplayStatusOhlc([bar(T0, 1000.25, 1003.5, 999.75, 1001)], NQ_TICK);
    expect(ohlc.o).toBe('1000.25');
    expect(ohlc.h).toBe('1003.50');
    expect(ohlc.l).toBe('999.75');
    expect(ohlc.c).toBe('1001.00');
  });

  /* An empty array is the honest "no bar to describe" state — never a zero,
     which would be a price rather than the absence of one. */
  it('returns em dashes when there is no revealed bar', () => {
    expect(resolveReplayStatusOhlc([], NQ_TICK)).toEqual({
      o: REPLAY_STATUS_UNAVAILABLE, h: REPLAY_STATUS_UNAVAILABLE,
      l: REPLAY_STATUS_UNAVAILABLE, c: REPLAY_STATUS_UNAVAILABLE,
    });
    expect(REPLAY_STATUS_UNAVAILABLE).toBe('—');
  });

  /*
   * NO SECOND BAR AUTHORITY. The function is pure over its argument: it reads no
   * runtime, no buffer and no storage, so it cannot reach an unrevealed bar. The
   * strongest available statement of that is that a frozen input array is
   * returned from unchanged and nothing outside it can influence the result.
   */
  it('reads only the supplied array and never mutates it', () => {
    const bars = Object.freeze([Object.freeze(bar(T0, 10, 12, 9, 11))]) as readonly HistoricalBar[];
    expect(() => resolveReplayStatusOhlc(bars, NQ_TICK)).not.toThrow();
    expect(bars).toHaveLength(1);
    expect(bars[0]).toEqual(bar(T0, 10, 12, 9, 11));
  });

  /*
   * A PARTIAL higher-timeframe bucket. `deriveReplayBars` folds only the
   * canonical minutes already revealed, so the newest bucket is routinely
   * incomplete — its high and low move as it fills. Those values pass through
   * exactly as supplied; nothing here completes, pads or waits for a bucket.
   */
  it('passes a partial higher-timeframe bucket through unchanged', () => {
    const partial = bar(T0, 4194.25, 4195, 4194, 4194.75);
    expect(resolveReplayStatusOhlc([partial], NQ_TICK))
      .toEqual({ o: '4194.25', h: '4195.00', l: '4194.00', c: '4194.75' });
  });

  /*
   * OFF-TICK VALUES ARE WRITTEN, NEVER SNAPPED. 4193.625 sits between quarter
   * ticks; it must read as 4193.63 and never as the 4193.75 that snapping to the
   * lattice would produce — `roundPriceToTick` answers a different question and
   * is not called here.
   */
  it('writes an off-tick value to the instrument decimals without snapping it', () => {
    const ohlc = resolveReplayStatusOhlc([bar(T0, 4193.625, 4230.2, 4193.5, 4230.457775189284)], NQ_TICK);
    expect(ohlc.o).toBe('4193.63');
    expect(ohlc.h).toBe('4230.20');
    expect(ohlc.l).toBe('4193.50');
    expect(ohlc.c).toBe('4230.46');
  });

  it('uses the instrument tick to decide decimals rather than a fixed precision', () => {
    const one = [bar(T0, 100, 101, 99, 100.5)];
    expect(resolveReplayStatusOhlc(one, 1).o).toBe('100');
    expect(resolveReplayStatusOhlc(one, 0.5).o).toBe('100.0');
    expect(resolveReplayStatusOhlc(one, NQ_TICK).o).toBe('100.00');
  });

  /* Both released roots share a tick size, so both write two decimals. */
  it('resolves the same decimals for either released root', () => {
    const bars = [bar(T0, 4194.5, 4195, 4194, 4194.75)];
    const nq = resolveReplayStatusOhlc(bars, getFuturesInstrument('NQ').tickSize);
    const es = resolveReplayStatusOhlc(bars, getFuturesInstrument('ES').tickSize);
    expect(nq).toEqual(es);
    expect(nq.o).toBe('4194.50');
  });
});
