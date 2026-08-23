import { ColorType } from 'lightweight-charts';
import { describe, expect, it } from 'vitest';
import {
  isReplayCanvasColor, REPLAY_CANVAS_DEFAULTS, resolveReplayCanvas,
  resolveReplayCanvasColor, resolveReplayCanvasVisible,
  type ReplayCanvasColorKey, type ReplayCanvasSettingKey, type ReplayCanvasVisibleKey,
} from './replayCanvas.js';

/**
 * calculations/replayCanvas.test.ts
 *
 * Replay UX Refresh UX-5C-a — the canvas authority, in isolation.
 *
 * WHAT THIS PROVES: that the released look survives an empty, a partial and a
 * corrupt record; that every field falls back INDEPENDENTLY, so one bad value
 * can never discard five good ones; and that the output carries exactly the six
 * authorized options and no seventh.
 *
 * WHAT IT DELIBERATELY DOES NOT PROVE: that the chart applies them — that is a
 * composition fact and belongs to `ReplayChart.test.tsx`.
 */

const COLOR_KEYS: readonly ReplayCanvasColorKey[] = [
  'replayCanvasBackground', 'replayCanvasTextColor',
  'replayCanvasVertGridColor', 'replayCanvasHorzGridColor',
];

const VISIBLE_KEYS: readonly ReplayCanvasVisibleKey[] = [
  'replayCanvasVertGridVisible', 'replayCanvasHorzGridVisible',
];

/** Values a corrupted or hand-edited record could realistically hold. */
const MALFORMED: readonly unknown[] = [
  undefined, null, '', 'red', '#FFF', '#12345', '#1234567', 'rgb(0,0,0)', 0, 1, true, {}, [], NaN,
];

describe('replayCanvas — the released defaults', () => {
  it('is the exact set of six authorized fields', () => {
    expect(Object.keys(REPLAY_CANVAS_DEFAULTS).sort()).toEqual([
      'replayCanvasBackground', 'replayCanvasHorzGridColor', 'replayCanvasHorzGridVisible',
      'replayCanvasTextColor', 'replayCanvasVertGridColor', 'replayCanvasVertGridVisible',
    ]);
  });

  /* THE RELEASED LOOK, written down. These four literals are what `PALETTE`
     held before UX-5C-a moved them here; if any of them changes, an existing
     user's chart changes without them touching a setting. */
  it('reproduces the released chart surface', () => {
    expect(REPLAY_CANVAS_DEFAULTS).toEqual({
      replayCanvasBackground:      '#0D1421',
      replayCanvasTextColor:       '#C8D6E8',
      replayCanvasVertGridColor:   '#1A2535',
      replayCanvasVertGridVisible: true,
      replayCanvasHorzGridColor:   '#1A2535',
      replayCanvasHorzGridVisible: true,
    });
  });
});

describe('replayCanvas — the colour shape', () => {
  it.each(['#0D1421', '#0d1421', '#FFFFFF', '#000000', '#AbCdEf'])('accepts %s', (value) => {
    expect(isReplayCanvasColor(value)).toBe(true);
  });

  it.each(MALFORMED)('rejects %o', (value) => {
    expect(isReplayCanvasColor(value)).toBe(false);
  });
});

describe('replayCanvas — per-field colour fallback', () => {
  it.each(COLOR_KEYS)('%s honours a valid stored colour', (key) => {
    expect(resolveReplayCanvasColor(key, '#123456')).toBe('#123456');
  });

  it.each(COLOR_KEYS)('%s falls back to ITS OWN default', (key) => {
    for (const bad of MALFORMED) {
      expect(resolveReplayCanvasColor(key, bad)).toBe(REPLAY_CANVAS_DEFAULTS[key]);
    }
  });
});

describe('replayCanvas — per-field visibility fallback', () => {
  it.each(VISIBLE_KEYS)('%s honours a real boolean, including false', (key) => {
    expect(resolveReplayCanvasVisible(key, false)).toBe(false);
    expect(resolveReplayCanvasVisible(key, true)).toBe(true);
  });

  /* `'false'`, `0` and `1` are the values a naive persistence bug produces, and
     none of them is a boolean. Coercing them would silently hide a grid. */
  it.each(VISIBLE_KEYS)('%s falls back to ITS OWN default for anything else', (key) => {
    for (const bad of [undefined, null, 'true', 'false', 0, 1, '', {}, []]) {
      expect(resolveReplayCanvasVisible(key, bad)).toBe(REPLAY_CANVAS_DEFAULTS[key]);
    }
  });
});

describe('replayCanvas — resolveReplayCanvas', () => {
  /* THE BACKWARD-COMPATIBILITY CASE. A settings record written before UX-5C-a
     has none of these keys, and must render the released chart. */
  it('resolves an empty record to the released surface', () => {
    expect(resolveReplayCanvas({})).toEqual({
      layout: {
        background: { type: ColorType.Solid, color: '#0D1421' },
        textColor: '#C8D6E8',
      },
      grid: {
        vertLines: { color: '#1A2535', visible: true },
        horzLines: { color: '#1A2535', visible: true },
      },
    });
  });

  it('carries every stored value through to the right option', () => {
    expect(resolveReplayCanvas({
      replayCanvasBackground:      '#111111',
      replayCanvasTextColor:       '#222222',
      replayCanvasVertGridColor:   '#333333',
      replayCanvasVertGridVisible: false,
      replayCanvasHorzGridColor:   '#444444',
      replayCanvasHorzGridVisible: false,
    })).toEqual({
      layout: {
        background: { type: ColorType.Solid, color: '#111111' },
        textColor: '#222222',
      },
      grid: {
        vertLines: { color: '#333333', visible: false },
        horzLines: { color: '#444444', visible: false },
      },
    });
  });

  /* THE WHOLE POINT OF PER-FIELD FALLBACK: one corrupt value must not cascade. */
  it.each<ReplayCanvasSettingKey>([
    'replayCanvasBackground', 'replayCanvasTextColor',
    'replayCanvasVertGridColor', 'replayCanvasVertGridVisible',
    'replayCanvasHorzGridColor', 'replayCanvasHorzGridVisible',
  ])('keeps every other field when %s is corrupt', (key) => {
    const stored: Record<ReplayCanvasSettingKey, unknown> = {
      replayCanvasBackground:      '#111111',
      replayCanvasTextColor:       '#222222',
      replayCanvasVertGridColor:   '#333333',
      replayCanvasVertGridVisible: false,
      replayCanvasHorzGridColor:   '#444444',
      replayCanvasHorzGridVisible: false,
    };
    const resolved = resolveReplayCanvas({ ...stored, [key]: ' nonsense' });
    const expected = resolveReplayCanvas({ ...stored, [key]: REPLAY_CANVAS_DEFAULTS[key] });
    expect(resolved).toEqual(expected);
  });

  /* The option key set is the contract with the chart: exactly `layout` and
     `grid`, so it can never collide with a series or price-scale option. */
  it('produces exactly the layout and grid option groups', () => {
    const resolved = resolveReplayCanvas({});
    expect(Object.keys(resolved).sort()).toEqual(['grid', 'layout']);
    expect(Object.keys(resolved.layout).sort()).toEqual(['background', 'textColor']);
    expect(Object.keys(resolved.grid).sort()).toEqual(['horzLines', 'vertLines']);
    expect(Object.keys(resolved.grid.vertLines).sort()).toEqual(['color', 'visible']);
  });

  it('is deterministic', () => {
    const source = { replayCanvasBackground: '#123456', replayCanvasHorzGridVisible: false };
    expect(resolveReplayCanvas(source)).toEqual(resolveReplayCanvas(source));
  });

  /* It reads settings; it does not own them. A resolver that mutated its input
     would corrupt the singleton the whole app renders from. */
  it('does not mutate its input', () => {
    const source = { replayCanvasBackground: '#123456' };
    resolveReplayCanvas(source);
    expect(source).toEqual({ replayCanvasBackground: '#123456' });
  });
});
