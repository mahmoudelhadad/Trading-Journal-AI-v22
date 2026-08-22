// @vitest-environment jsdom
/**
 * calculations/replayScaleDisplay.test.ts
 *
 * Replay UX Refresh UX-5B — the scale-display authority.
 *
 * WHAT THIS PROVES: that the released defaults are what an empty record
 * resolves to, that every stored mode name maps to the library's own enum
 * member, and that ONE malformed field falls back ALONE — the property that
 * stops a single corrupt value in storage from silently resetting four
 * preferences the user legitimately chose.
 *
 * jsdom rather than node only because this module imports `PriceScaleMode` from
 * `lightweight-charts`, which is a browser library. Nothing here touches the DOM.
 */
import { PriceScaleMode } from 'lightweight-charts';
import { describe, expect, it } from 'vitest';
import {
  formatReplaySeriesTitle, REPLAY_PRICE_SCALE_MODES, REPLAY_SCALE_DEFAULTS, isReplayPriceScaleMode,
  resolveReplayPriceScaleMode, resolveReplayScaleDisplay,
} from './replayScaleDisplay.js';

/** The released rendering, spelled out once so a default change must be deliberate. */
const RELEASED = {
  priceScale: { mode: PriceScaleMode.Normal, invertScale: false, alignLabels: true },
  series: { lastValueVisible: true, priceLineVisible: true },
  // The three UX-5B targeted-completion fields are OPT-IN: they draw furniture
  // the released chart never had, so an untouched record must resolve them off.
  reference: { symbolNameVisible: false, highLowLinesVisible: false, highLowLabelsVisible: false },
};

describe('replayScaleDisplay — released defaults', () => {
  it('resolves an empty record to the released display', () => {
    expect(resolveReplayScaleDisplay({})).toEqual(RELEASED);
  });

  it('resolves the defaults object to the same thing', () => {
    expect(resolveReplayScaleDisplay(REPLAY_SCALE_DEFAULTS)).toEqual(RELEASED);
  });

  it('carries exactly the eight UX-5B keys', () => {
    expect(Object.keys(REPLAY_SCALE_DEFAULTS).sort()).toEqual([
      'replayAlignLabels', 'replayHighLowLabelsVisible', 'replayHighLowLinesVisible',
      'replayInvertScale', 'replayLastValueVisible', 'replayPriceLineVisible',
      'replayPriceScaleMode', 'replaySymbolNameLabelVisible',
    ]);
  });

  /* The released five reproduce the old chart; the new three add nothing to it. */
  it('defaults the three new furniture fields off', () => {
    expect(REPLAY_SCALE_DEFAULTS.replaySymbolNameLabelVisible).toBe(false);
    expect(REPLAY_SCALE_DEFAULTS.replayHighLowLinesVisible).toBe(false);
    expect(REPLAY_SCALE_DEFAULTS.replayHighLowLabelsVisible).toBe(false);
  });
});

describe('replayScaleDisplay — the four modes', () => {
  it('presents them in the frozen Quick Menu order', () => {
    expect(REPLAY_PRICE_SCALE_MODES.map((entry) => entry.key))
      .toEqual(['normal', 'percentage', 'indexedTo100', 'logarithmic']);
  });

  it('names them the way the menu shows them', () => {
    expect(REPLAY_PRICE_SCALE_MODES.map((entry) => entry.label))
      .toEqual(['Regular', 'Percent', 'Indexed to 100', 'Logarithmic']);
  });

  it.each([
    ['normal', PriceScaleMode.Normal],
    ['logarithmic', PriceScaleMode.Logarithmic],
    ['percentage', PriceScaleMode.Percentage],
    ['indexedTo100', PriceScaleMode.IndexedTo100],
  ] as const)('maps %s onto the library enum', (stored, expected) => {
    expect(resolveReplayScaleDisplay({ replayPriceScaleMode: stored }).priceScale.mode).toBe(expected);
  });

  it('accepts every presented mode as a stored value', () => {
    for (const entry of REPLAY_PRICE_SCALE_MODES) {
      expect(isReplayPriceScaleMode(entry.key)).toBe(true);
    }
  });

  it.each([undefined, null, '', 'log', 'Normal', 0, 2, {}, [], true])(
    'rejects %p as a mode', (value) => {
      expect(isReplayPriceScaleMode(value)).toBe(false);
      expect(resolveReplayPriceScaleMode(value)).toBe('normal');
    });

  /* A prototype key is a string that `in` would accept and a stored value never is. */
  it('rejects an inherited object key masquerading as a mode', () => {
    expect(isReplayPriceScaleMode('toString')).toBe(false);
    expect(isReplayPriceScaleMode('constructor')).toBe(false);
  });
});

describe('replayScaleDisplay — stored values', () => {
  it('honours every non-default choice at once', () => {
    expect(resolveReplayScaleDisplay({
      replayPriceScaleMode: 'logarithmic',
      replayInvertScale: true,
      replayAlignLabels: false,
      replayLastValueVisible: false,
      replayPriceLineVisible: false,
      replaySymbolNameLabelVisible: true,
      replayHighLowLinesVisible: true,
      replayHighLowLabelsVisible: true,
    })).toEqual({
      priceScale: { mode: PriceScaleMode.Logarithmic, invertScale: true, alignLabels: false },
      series: { lastValueVisible: false, priceLineVisible: false },
      reference: { symbolNameVisible: true, highLowLinesVisible: true, highLowLabelsVisible: true },
    });
  });

  it('splits the result by the API that applies each half', () => {
    const resolved = resolveReplayScaleDisplay({});
    expect(Object.keys(resolved.priceScale).sort()).toEqual(['alignLabels', 'invertScale', 'mode']);
    expect(Object.keys(resolved.series).sort()).toEqual(['lastValueVisible', 'priceLineVisible']);
    expect(Object.keys(resolved.reference).sort())
      .toEqual(['highLowLabelsVisible', 'highLowLinesVisible', 'symbolNameVisible']);
  });

  /*
   * THE DISJOINTNESS THAT LETS TWO EFFECTS SHARE ONE SERIES. The candle
   * appearance authority owns the six colour keys plus `borderVisible`; this one
   * owns two visibility keys. Neither may ever carry the other's, or whichever
   * `applyOptions` ran last would erase the other's decision.
   */
  it('shares no series key with the candle appearance authority', () => {
    const candleKeys = ['upColor', 'downColor', 'borderUpColor', 'borderDownColor',
      'wickUpColor', 'wickDownColor', 'borderVisible'];
    const displayKeys = Object.keys(resolveReplayScaleDisplay({}).series);
    expect(displayKeys.filter((key) => candleKeys.includes(key))).toEqual([]);
  });
});

/**
 * PER-FIELD FALLBACK. Each case corrupts exactly one field and asserts that the
 * other four survive untouched — the property a whole-object fallback would
 * quietly destroy.
 */
describe('replayScaleDisplay — malformed values fall back alone', () => {
  const CHOSEN = {
    replayPriceScaleMode: 'percentage' as const,
    replayInvertScale: true,
    replayAlignLabels: false,
    replayLastValueVisible: false,
    replayPriceLineVisible: false,
    replaySymbolNameLabelVisible: true,
    replayHighLowLinesVisible: true,
    replayHighLowLabelsVisible: true,
  };

  it('falls back on a bad mode and keeps the four booleans', () => {
    const resolved = resolveReplayScaleDisplay({ ...CHOSEN, replayPriceScaleMode: 'sideways' });
    expect(resolved.priceScale.mode).toBe(PriceScaleMode.Normal);
    expect(resolved.priceScale.invertScale).toBe(true);
    expect(resolved.priceScale.alignLabels).toBe(false);
    expect(resolved.series).toEqual({ lastValueVisible: false, priceLineVisible: false });
  });

  it.each([
    'replayInvertScale', 'replayAlignLabels', 'replayLastValueVisible', 'replayPriceLineVisible',
    'replaySymbolNameLabelVisible', 'replayHighLowLinesVisible', 'replayHighLowLabelsVisible',
  ] as const)('falls back on a malformed %s alone', (key) => {
    const resolved = resolveReplayScaleDisplay({ ...CHOSEN, [key]: 'true' });
    expect(resolved.priceScale.mode).toBe(PriceScaleMode.Percentage);
    const flat = { ...resolved.priceScale, ...resolved.series, ...resolved.reference };
    const OPTION_OF = {
      replayInvertScale: 'invertScale', replayAlignLabels: 'alignLabels',
      replayLastValueVisible: 'lastValueVisible', replayPriceLineVisible: 'priceLineVisible',
      replaySymbolNameLabelVisible: 'symbolNameVisible',
      replayHighLowLinesVisible: 'highLowLinesVisible',
      replayHighLowLabelsVisible: 'highLowLabelsVisible',
    } as const;
    // The corrupted one is its own released default...
    expect(flat[OPTION_OF[key]]).toBe(REPLAY_SCALE_DEFAULTS[key]);
    // ...and every sibling still carries the user's choice.
    for (const other of Object.keys(OPTION_OF) as Array<keyof typeof OPTION_OF>) {
      if (other !== key) expect(flat[OPTION_OF[other]]).toBe(CHOSEN[other]);
    }
  });

  it.each([undefined, null, 0, 1, '', 'false', {}, []])(
    'treats %p as a missing boolean', (value) => {
      expect(resolveReplayScaleDisplay({ replayInvertScale: value }).priceScale.invertScale).toBe(false);
      expect(resolveReplayScaleDisplay({ replayAlignLabels: value }).priceScale.alignLabels).toBe(true);
    });

  /* The ordinary "old saved settings" case: nothing stored, everything released. */
  it('resolves a pre-UX-5B record to the released display', () => {
    expect(resolveReplayScaleDisplay({ replayUpColor: '#123456' } as never)).toEqual(RELEASED);
  });
});

/**
 * UX-5B targeted completion — the SERIES TITLE.
 *
 * `NQ 03-16`: the contract as a trader writes it, and nothing a trader does not
 * write — no internal id, no provider, no storage key, no timeframe.
 */
describe('replayScaleDisplay — formatReplaySeriesTitle', () => {
  const series = (over: Partial<Parameters<typeof formatReplaySeriesTitle>[0]> = {}) =>
    ({ root: 'NQ', expiryYear: 2016, expiryMonth: 3, timeframe: '1m', ...over }) as const;

  it('formats the contract the way the trading panel already writes it', () => {
    expect(formatReplaySeriesTitle(series())).toBe('NQ 03-16');
  });

  it('pads a single-digit month', () => {
    expect(formatReplaySeriesTitle(series({ expiryMonth: 9 }))).toBe('NQ 09-16');
  });

  it('keeps a two-digit month intact', () => {
    expect(formatReplaySeriesTitle(series({ expiryMonth: 12 }))).toBe('NQ 12-16');
  });

  it('uses the two-digit year', () => {
    expect(formatReplaySeriesTitle(series({ expiryYear: 2025 }))).toBe('NQ 03-25');
  });

  it('follows the root', () => {
    expect(formatReplaySeriesTitle(series({ root: 'ES' }))).toBe('ES 03-16');
  });

  it('carries no timeframe, id or provider', () => {
    const title = formatReplaySeriesTitle(series());
    expect(title).not.toContain('1m');
    expect(title).not.toContain('|');
  });
});
