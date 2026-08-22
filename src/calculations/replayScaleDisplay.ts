import { PriceScaleMode } from 'lightweight-charts';
import type { HistoricalSeriesIdentity } from '@apptypes/marketData.js';

/**
 * calculations/replayScaleDisplay.ts
 *
 * Replay UX Refresh UX-5B — the ONE authority for Replay price-scale DISPLAY.
 *
 * ── WHAT THIS MODULE OWNS ──────────────────────────────────────
 *   the five released scale-display values, written down exactly once
 *   their stored shapes, and the validation of each
 *   the AppSettings -> chart-options resolution, including per-field fallback
 *   the mapping from this application's mode name onto the library's enum
 *
 * It is the exact sibling of `replayAppearance.ts`, built the same way and for
 * the same reason: `useSettings` builds its defaults from `REPLAY_SCALE_DEFAULTS`,
 * the page resolves through `resolveReplayScaleDisplay`, and the Quick Menu reads
 * the same defaults and the same mode list — three consumers, one authority.
 *
 * ── DISPLAY ONLY. THIS IS THE WHOLE POINT ──────────────────────
 * Every value here reaches `priceScale.applyOptions` or `series.applyOptions`
 * and NOTHING else. No bar is transformed, no fill is transformed, no execution
 * price is transformed, and no calculation reads this module. In particular the
 * relative modes are a RENDERING choice: the library's `coordinateToPrice`
 * de-normalises through `fromPercent` / `fromIndexedTo100`, so a clicked
 * coordinate still resolves to an absolute canonical price in every mode, which
 * is what lets Copy Price, the initial-stop pick and Go To This Bar stay
 * untouched by anything in here.
 *
 * ── WHY IT IMPORTS THE LIBRARY AND `replayAppearance` DOES NOT ──
 * That module hand-declares its option shape because the values it carries are
 * plain strings this application already owns. The mode is different: 0/1/2/3
 * are the LIBRARY's numbers, and restating them here as literals would be a
 * second copy of someone else's constant. `PriceScaleMode` is that authority, so
 * it is imported rather than transcribed.
 */

/** The mode names this application stores. Never the library's numbers. */
export type ReplayPriceScaleMode = 'normal' | 'logarithmic' | 'percentage' | 'indexedTo100';

/**
 * The released scale-display values — the behaviour the chart has shipped with,
 * and therefore what an existing user with no saved preference must keep seeing.
 *
 * Every one of these equals the library's own default for the option it maps to
 * (`autoScale`-adjacent options aside), so this object is not a new look: it is
 * the current look, written down so it can be changed.
 */
export const REPLAY_SCALE_DEFAULTS = {
  replayPriceScaleMode:   'normal' as ReplayPriceScaleMode,
  replayInvertScale:      false,
  replayAlignLabels:      true,
  replayLastValueVisible: true,
  replayPriceLineVisible: true,
  /*
   * UX-5B targeted completion — three NEW pieces of chart furniture, and the
   * only defaults here that are `false` rather than "what the chart already
   * did".
   *
   * That asymmetry is deliberate. The five above describe rendering the released
   * chart already performed, so their defaults must reproduce it. These three
   * draw something that has never been on the chart, and a stored settings
   * record written before they existed must not suddenly sprout two reference
   * lines and a symbol title. Reference parity with the product target is opt-in.
   */
  replaySymbolNameLabelVisible: false,
  replayHighLowLinesVisible:    false,
  replayHighLowLabelsVisible:   false,
};

/** The five settings keys, as a type. Flat and top-level — see `useSettings`. */
export type ReplayScaleSettingKey = keyof typeof REPLAY_SCALE_DEFAULTS;

/**
 * The four modes in the order the Quick Menu presents them, with the names it
 * shows. Presentation order is deliberately NOT the enum's order: the menu reads
 * Regular / Percent / Indexed to 100 / Logarithmic, and that sequence is a
 * product decision this list is the single record of.
 */
export const REPLAY_PRICE_SCALE_MODES: ReadonlyArray<{ key: ReplayPriceScaleMode; label: string }> = [
  { key: 'normal',       label: 'Regular' },
  { key: 'percentage',   label: 'Percent' },
  { key: 'indexedTo100', label: 'Indexed to 100' },
  { key: 'logarithmic',  label: 'Logarithmic' },
];

/** Our name -> the library's enum. The only place the two vocabularies meet. */
const MODE_OPTION: Record<ReplayPriceScaleMode, PriceScaleMode> = {
  normal:       PriceScaleMode.Normal,
  logarithmic:  PriceScaleMode.Logarithmic,
  percentage:   PriceScaleMode.Percentage,
  indexedTo100: PriceScaleMode.IndexedTo100,
};

/**
 * THE SERIES TITLE, derived from the Replay series identity.
 *
 * `NQ 03-16` — the contract as a trader writes it, and the same shape the
 * import panel and the trading panel already display. Those two build it inline
 * and this is the first time it became a value the CHART renders, so it is
 * written down once here rather than restated a third time.
 *
 * It carries no internal id, no provider, no storage key and no timeframe: a
 * symbol label answers "what am I looking at", and `seriesKeyOf` already exists
 * for the questions storage asks.
 */
export function formatReplaySeriesTitle(series: HistoricalSeriesIdentity): string {
  const month = String(series.expiryMonth).padStart(2, '0');
  const year = String(series.expiryYear).slice(-2);
  return `${series.root} ${month}-${year}`;
}

/**
 * Exactly the options UX-5B controls, split by the API that applies them, and
 * nothing else.
 *
 * The split is not cosmetic: the price-scale half goes to
 * `chart.priceScale('right').applyOptions` and the series half to
 * `series.applyOptions`, and the series half's keys are DISJOINT from the six
 * candle-colour keys `ReplayCandleAppearance` carries. Two effects, two option
 * sets, no key owned by both — which is what lets the candle authority and this
 * one coexist on the same series without either overwriting the other.
 */
export interface ReplayScaleDisplay {
  priceScale: {
    mode: PriceScaleMode;
    invertScale: boolean;
    alignLabels: boolean;
  };
  series: {
    lastValueVisible: boolean;
    priceLineVisible: boolean;
  };
  /**
   * The third group: values that reach neither the price scale nor a series
   * option, but the chart's own REFERENCE PRIMITIVES — the high/low price lines
   * — plus the one series option whose value the chart cannot derive from
   * settings alone.
   *
   * `symbolNameVisible` is a preference, not a title: only the page knows which
   * series is loaded, so it resolves the preference into the actual string. This
   * module refuses to guess a symbol from a boolean.
   */
  reference: {
    symbolNameVisible: boolean;
    highLowLinesVisible: boolean;
    highLowLabelsVisible: boolean;
  };
}

/** True only for a mode name this module would hand to the chart. */
export function isReplayPriceScaleMode(value: unknown): value is ReplayPriceScaleMode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MODE_OPTION, value);
}

/**
 * One boolean field's resolution: the stored value when it really is a boolean,
 * and THAT FIELD'S released default otherwise.
 *
 * Per-field is the whole point, exactly as it is for the candle colours. A
 * record whose `replayInvertScale` was corrupted must still honour the four
 * preferences the user legitimately set, so one malformed value can never
 * cascade into a full reset.
 */
function resolveBoolean(key: Exclude<ReplayScaleSettingKey, 'replayPriceScaleMode'>, value: unknown): boolean {
  return typeof value === 'boolean' ? value : REPLAY_SCALE_DEFAULTS[key];
}

/** The stored mode when it is one this module knows, and the default otherwise. */
export function resolveReplayPriceScaleMode(value: unknown): ReplayPriceScaleMode {
  return isReplayPriceScaleMode(value) ? value : REPLAY_SCALE_DEFAULTS.replayPriceScaleMode;
}

/**
 * AppSettings (or any partial record shaped like it) -> the chart's options.
 *
 * The input is deliberately typed as UNKNOWN VALUES for the same reason the
 * candle resolver's is: what reaches here came out of storage, where nothing was
 * validated, so pretending the fields are already booleans would be a type
 * assertion standing in for a check. Missing fields are the ordinary "old saved
 * settings" case and resolve to defaults, exactly as an out-of-shape value does.
 */
export function resolveReplayScaleDisplay(
  source: Partial<Record<ReplayScaleSettingKey, unknown>>,
): ReplayScaleDisplay {
  return {
    priceScale: {
      mode:        MODE_OPTION[resolveReplayPriceScaleMode(source.replayPriceScaleMode)],
      invertScale: resolveBoolean('replayInvertScale', source.replayInvertScale),
      alignLabels: resolveBoolean('replayAlignLabels', source.replayAlignLabels),
    },
    series: {
      lastValueVisible: resolveBoolean('replayLastValueVisible', source.replayLastValueVisible),
      priceLineVisible: resolveBoolean('replayPriceLineVisible', source.replayPriceLineVisible),
    },
    reference: {
      symbolNameVisible:    resolveBoolean('replaySymbolNameLabelVisible', source.replaySymbolNameLabelVisible),
      highLowLinesVisible:  resolveBoolean('replayHighLowLinesVisible', source.replayHighLowLinesVisible),
      highLowLabelsVisible: resolveBoolean('replayHighLowLabelsVisible', source.replayHighLowLabelsVisible),
    },
  };
}
