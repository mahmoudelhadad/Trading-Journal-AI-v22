import { ColorType } from 'lightweight-charts';

/**
 * calculations/replayCanvas.ts
 *
 * Replay UX Refresh UX-5C-a — the ONE authority for Replay CANVAS appearance.
 *
 * ── WHAT THIS MODULE OWNS ──────────────────────────────────────
 *   the four released canvas colours and two visibility flags, written down once
 *   their stored shapes, and the validation of each
 *   the AppSettings -> chart-options resolution, including per-field fallback
 *
 * It is the third sibling of `replayAppearance.ts` and `replayScaleDisplay.ts`,
 * built the same way and for the same reason: `useSettings` builds its defaults
 * from `REPLAY_CANVAS_DEFAULTS`, the page resolves through `resolveReplayCanvas`,
 * and the Full Settings Canvas category reads the same defaults for its Reset —
 * three consumers, one authority.
 *
 * ── THE PLOT SURFACE, AND NOTHING SEMANTIC ─────────────────────
 * Every value here reaches `chart.applyOptions` under `layout` or `grid` and
 * NOTHING else. It cannot recolour a candle, an execution marker, AVG, STOP or
 * the visible-range H/L reference lines: those read `ReplayChart.PALETTE`, which
 * this module neither imports nor is imported by. That isolation is the whole
 * point of the split — `PALETTE.long` / `PALETTE.short` / `PALETTE.neutral` /
 * `PALETTE.reference` each carry TRADING meaning, and a background colour must
 * never be able to change what a marker means.
 *
 * ── WHY IT IMPORTS THE LIBRARY ─────────────────────────────────
 * Same reason `replayScaleDisplay.ts` does. `layout.background` is a tagged
 * union and `ColorType.Solid` is the LIBRARY's tag; restating it as a literal
 * here would be a second copy of someone else's constant.
 *
 * ── WHAT THIS MODULE IS NOT ────────────────────────────────────
 * Not a theming framework, and not a contrast manager. It knows about FOUR
 * COLOURS and TWO BOOLEANS. It does not validate legibility, does not derive one
 * colour from another, and does not know that the Select Bar scissors cursor is
 * drawn in a fixed stroke a pale background will read poorly against — that is
 * an accepted limitation of this checkpoint, stated at the cursor itself.
 */

/**
 * The released Replay canvas values — what the chart has shipped with, and
 * therefore what an existing user with no saved preference must keep seeing.
 *
 * THIS IS THE SINGLE AUTHORITY FOR THESE FOUR COLOURS. They previously lived as
 * `PALETTE.background` and `PALETTE.grid` inside `ReplayChart`, and as the
 * `layout.textColor` argument spelled from `PALETTE.neutral`; UX-5C-a MOVES them
 * here rather than copying them, so no released canvas colour is written down in
 * two places.
 *
 * `replayCanvasTextColor` deliberately equals `PALETTE.neutral`'s value without
 * being derived from it. The two coincide today but are different concepts — one
 * is the axis/label foreground the user may now change, the other is the neutral
 * exit/basis tone that must NOT change — and deriving either from the other
 * would mean a later edit to one silently repainting the other.
 */
export const REPLAY_CANVAS_DEFAULTS = {
  replayCanvasBackground:      '#0D1421',
  replayCanvasTextColor:       '#C8D6E8',
  replayCanvasVertGridColor:   '#1A2535',
  replayCanvasVertGridVisible: true,
  replayCanvasHorzGridColor:   '#1A2535',
  replayCanvasHorzGridVisible: true,
};

/** The six settings keys, as a type. Flat and top-level — see `useSettings`. */
export type ReplayCanvasSettingKey = keyof typeof REPLAY_CANVAS_DEFAULTS;

/** The four colour keys, narrowed — the resolver and the UI both need exactly these. */
export type ReplayCanvasColorKey =
  | 'replayCanvasBackground'
  | 'replayCanvasTextColor'
  | 'replayCanvasVertGridColor'
  | 'replayCanvasHorzGridColor';

/** The two visibility keys, narrowed for the same reason. */
export type ReplayCanvasVisibleKey =
  | 'replayCanvasVertGridVisible'
  | 'replayCanvasHorzGridVisible';

/**
 * The stored colour shape: a six-digit hex CSS string, case-insensitive, no
 * alpha — the same shape the candle colours use, for the same reasons (the
 * native `<input type="color">` emits exactly this and can round-trip nothing
 * else).
 *
 * STATED HERE rather than imported from `replayAppearance.ts`. That module's
 * predicate is named for candles and is free to change for candle reasons; a
 * third module reaching into it would couple two independent authorities so that
 * widening one silently widens the other. Extracting a shared colour-shape
 * module instead would be an abstraction framework built for one regular
 * expression. Two peers stating one trivial shape is the smaller cost, and the
 * released COLOUR VALUES — the thing that must not be duplicated — are still
 * written down exactly once each.
 */
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** True only for a value this module would hand to the chart unchanged. */
export function isReplayCanvasColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value);
}

/**
 * One colour field's resolution: the stored value when it really is a colour,
 * and THAT FIELD'S released default otherwise.
 *
 * Per-field is the whole point, exactly as it is for the candle colours and the
 * scale display. A record whose grid colour was corrupted must still honour the
 * background the user legitimately chose, so one malformed value can never
 * cascade into a full reset.
 */
export function resolveReplayCanvasColor(key: ReplayCanvasColorKey, value: unknown): string {
  return isReplayCanvasColor(value) ? value : REPLAY_CANVAS_DEFAULTS[key];
}

/** One visibility field's resolution. Only a real boolean is honoured. */
export function resolveReplayCanvasVisible(key: ReplayCanvasVisibleKey, value: unknown): boolean {
  return typeof value === 'boolean' ? value : REPLAY_CANVAS_DEFAULTS[key];
}

/**
 * Exactly the Lightweight Charts CHART options UX-5C-a controls, and nothing
 * else. Both halves are applied with one `chart.applyOptions` call, and their
 * keys — `layout` and `grid` — are DISJOINT from every other option set this
 * chart applies: the candle colours and `title` / `lastValueVisible` /
 * `priceLineVisible` are SERIES options, and the UX-5B mode / inversion / label
 * alignment are PRICE-SCALE options. Three option sets, three APIs, no key owned
 * by two of them.
 */
export interface ReplayCanvas {
  layout: {
    background: { type: ColorType.Solid; color: string };
    textColor: string;
  };
  grid: {
    vertLines: { color: string; visible: boolean };
    horzLines: { color: string; visible: boolean };
  };
}

/**
 * AppSettings (or any partial record shaped like it) -> the chart's options.
 *
 * The input is deliberately typed as UNKNOWN VALUES for the same reason its two
 * siblings' are: what reaches here came out of storage, where nothing was
 * validated, so pretending the fields are already `string` or `boolean` would be
 * a type assertion standing in for a check. Missing fields are the ordinary "old
 * saved settings" case and resolve to defaults, exactly as an out-of-shape value
 * does — which is what makes a pre-UX-5C-a record render the released chart.
 */
export function resolveReplayCanvas(
  source: Partial<Record<ReplayCanvasSettingKey, unknown>>,
): ReplayCanvas {
  return {
    layout: {
      background: {
        type:  ColorType.Solid,
        color: resolveReplayCanvasColor('replayCanvasBackground', source.replayCanvasBackground),
      },
      textColor: resolveReplayCanvasColor('replayCanvasTextColor', source.replayCanvasTextColor),
    },
    grid: {
      vertLines: {
        color:   resolveReplayCanvasColor('replayCanvasVertGridColor', source.replayCanvasVertGridColor),
        visible: resolveReplayCanvasVisible('replayCanvasVertGridVisible', source.replayCanvasVertGridVisible),
      },
      horzLines: {
        color:   resolveReplayCanvasColor('replayCanvasHorzGridColor', source.replayCanvasHorzGridColor),
        visible: resolveReplayCanvasVisible('replayCanvasHorzGridVisible', source.replayCanvasHorzGridVisible),
      },
    },
  };
}
