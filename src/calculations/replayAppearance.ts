/**
 * calculations/replayAppearance.ts
 *
 * Replay UX Refresh UX-4 — the ONE authority for Replay candle appearance.
 *
 * ── WHAT THIS MODULE OWNS ──────────────────────────────────────
 *   the six RELEASED candle colours, written down exactly once
 *   the stored-value shape (`#RRGGBB`) and its validation
 *   the AppSettings -> candlestick-options resolution, including per-field fallback
 *
 * It exists so that no production file restates a released colour literal and no
 * component invents a second idea of what a valid stored colour is. `useSettings`
 * builds its defaults from `REPLAY_CANDLE_DEFAULTS`, the page resolves through
 * `resolveReplayCandleAppearance`, and the Quick Settings surface reads the same
 * defaults for its Reset — three consumers, one authority.
 *
 * ── WHAT THIS MODULE IS NOT ────────────────────────────────────
 * Not an appearance framework. It knows about SIX CANDLE COLOURS and nothing
 * else: not the background, not the grid, not the chart text, not the crosshair,
 * not the AVG/STOP price lines and not the execution markers. Those remain the
 * `PALETTE` constants inside `ReplayChart`, which UX-4 deliberately does not make
 * configurable — `PALETTE.long` / `PALETTE.short` each serve the candles AND the
 * trading semantics, so making them settings would recolour markers and the STOP
 * line as a side effect of recolouring a candle.
 *
 * It is also not a validator for AppSettings at large. `useSettings` performs no
 * value validation by design, and UX-4 does not widen that: validation lives here,
 * at the CONSUMPTION boundary, and covers exactly these six fields.
 */

/**
 * The released Replay candlestick colours — the values the chart has shipped
 * with, and therefore the values an existing user with no saved appearance must
 * keep seeing. They are the app palette's `green` / `red` restated in the
 * candle's own vocabulary, which is what `ReplayChart.PALETTE` already did.
 *
 * Border defaults deliberately EQUAL the body defaults. See
 * `ReplayCandleAppearance.borderVisible` for why that is what preserves the
 * released look.
 */
export const REPLAY_CANDLE_DEFAULTS = {
  replayUpColor:         '#22C55E',
  replayDownColor:       '#EF4444',
  replayBorderUpColor:   '#22C55E',
  replayBorderDownColor: '#EF4444',
  replayWickUpColor:     '#22C55E',
  replayWickDownColor:   '#EF4444',
} as const;

/** The six settings keys, as a type. Flat and top-level — see `useSettings`. */
export type ReplayCandleColorKey = keyof typeof REPLAY_CANDLE_DEFAULTS;

/**
 * The six keys as a VALUE, in the order the Quick Settings surface presents
 * them: bullish body / border / wick, then bearish body / border / wick.
 * Derived from the defaults object so a key can never exist in one and not the
 * other.
 */
export const REPLAY_CANDLE_COLOR_KEYS: readonly ReplayCandleColorKey[] = [
  'replayUpColor', 'replayBorderUpColor', 'replayWickUpColor',
  'replayDownColor', 'replayBorderDownColor', 'replayWickDownColor',
];

/**
 * Exactly the Lightweight Charts candlestick options UX-4 controls, and nothing
 * else. This object is spread into `addSeries` at mount and into
 * `series.applyOptions` on every later change, so the two paths cannot drift.
 *
 * ── WHY `borderVisible` IS HERE, AND IS NOT A SETTING ──────────
 * The released chart set `borderVisible: false`, which made the two border
 * colours unreachable — a border control that cannot draw a border is not a
 * control. UX-4 turns borders on so the setting means something.
 *
 * That is safe for the released look because the library's renderer draws the
 * border as an INNER ring of the body rect and insets the body by the same
 * width: with `borderUpColor === upColor` the union of painted pixels and their
 * colour is what `borderVisible: false` painted. So a user with default settings
 * sees the same candles, and a user who changes a border colour now sees it.
 *
 * `wickVisible` is absent on purpose: the library defaults it to `true` and the
 * released chart never set it, so leaving it out preserves released behaviour
 * exactly. UX-4 exposes six COLOURS, not visibility switches.
 */
export interface ReplayCandleAppearance {
  upColor: string;
  downColor: string;
  borderUpColor: string;
  borderDownColor: string;
  wickUpColor: string;
  wickDownColor: string;
  borderVisible: true;
}

/**
 * The stored colour shape: a six-digit hex CSS string.
 *
 * Case-INSENSITIVE by design. The native `<input type="color">` emits lowercase
 * (`#22c55e`), the released defaults are written uppercase, and Lightweight
 * Charts accepts either, so a stored value is never re-cased merely to look
 * uniform — normalising would rewrite a user's record for no behavioural gain.
 *
 * No alpha: the native control cannot round-trip it and no current requirement
 * needs it.
 */
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** True only for a value this module would hand to the chart unchanged. */
export function isReplayCandleColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value);
}

/**
 * One field's resolution: the stored value when it is a valid colour, and THAT
 * FIELD'S released default otherwise.
 *
 * Per-field is the whole point. A record whose bullish wick was corrupted must
 * still honour the five colours the user legitimately chose, so one malformed
 * value can never cascade into a full reset.
 */
export function resolveReplayCandleColor(key: ReplayCandleColorKey, value: unknown): string {
  return isReplayCandleColor(value) ? value : REPLAY_CANDLE_DEFAULTS[key];
}

/**
 * AppSettings (or any partial record shaped like it) -> the chart's options.
 *
 * The input is deliberately typed as UNKNOWN VALUES: what reaches here came out
 * of storage, where nothing was validated, so pretending the fields are already
 * `string` would be a type assertion standing in for a check. Missing fields are
 * the ordinary "old saved settings" case and resolve to defaults, exactly as an
 * out-of-shape value does.
 */
export function resolveReplayCandleAppearance(
  source: Partial<Record<ReplayCandleColorKey, unknown>>,
): ReplayCandleAppearance {
  return {
    upColor:         resolveReplayCandleColor('replayUpColor', source.replayUpColor),
    downColor:       resolveReplayCandleColor('replayDownColor', source.replayDownColor),
    borderUpColor:   resolveReplayCandleColor('replayBorderUpColor', source.replayBorderUpColor),
    borderDownColor: resolveReplayCandleColor('replayBorderDownColor', source.replayBorderDownColor),
    wickUpColor:     resolveReplayCandleColor('replayWickUpColor', source.replayWickUpColor),
    wickDownColor:   resolveReplayCandleColor('replayWickDownColor', source.replayWickDownColor),
    borderVisible:   true,
  };
}
