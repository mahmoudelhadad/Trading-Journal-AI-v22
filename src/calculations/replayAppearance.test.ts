/**
 * calculations/replayAppearance.test.ts
 *
 * Replay UX Refresh UX-4 — the candle appearance authority.
 *
 * These are pure-function tests over the one module that decides what a stored
 * colour means. They exist because `useSettings` deliberately validates nothing:
 * every guarantee about a malformed, missing or differently-cased persisted
 * value is made HERE, at the consumption boundary, and nowhere else.
 */
import { describe, expect, it } from 'vitest';
import {
  REPLAY_CANDLE_COLOR_KEYS, REPLAY_CANDLE_DEFAULTS,
  isReplayCandleColor, resolveReplayCandleAppearance, resolveReplayCandleColor,
} from './replayAppearance.js';

/** The released values, restated ONCE here so a silent drift fails a test. */
const GREEN = '#22C55E';
const RED = '#EF4444';

describe('replayAppearance — released defaults', () => {
  it('carries the six released Replay candle colours', () => {
    expect(REPLAY_CANDLE_DEFAULTS).toEqual({
      replayUpColor: GREEN,
      replayDownColor: RED,
      replayBorderUpColor: GREEN,
      replayBorderDownColor: RED,
      replayWickUpColor: GREEN,
      replayWickDownColor: RED,
    });
  });

  it('resolves an empty record to exactly the released appearance', () => {
    expect(resolveReplayCandleAppearance({})).toEqual({
      upColor: GREEN, downColor: RED,
      borderUpColor: GREEN, borderDownColor: RED,
      wickUpColor: GREEN, wickDownColor: RED,
      borderVisible: true,
    });
  });

  /*
   * The parity guarantee, stated as an invariant rather than as six literals:
   * a border default that ever diverged from its body default would change what
   * an existing user sees the moment UX-4 turned borders on.
   */
  it('defaults every border colour to its own body colour', () => {
    const released = resolveReplayCandleAppearance({});
    expect(released.borderUpColor).toBe(released.upColor);
    expect(released.borderDownColor).toBe(released.downColor);
  });

  it('enables borders, which is what makes the border colours reachable', () => {
    expect(resolveReplayCandleAppearance({}).borderVisible).toBe(true);
  });

  it('exposes the six keys as a value that matches the defaults object', () => {
    expect([...REPLAY_CANDLE_COLOR_KEYS].sort())
      .toEqual(Object.keys(REPLAY_CANDLE_DEFAULTS).sort());
  });
});

describe('replayAppearance — stored value validation', () => {
  it('accepts a six-digit hex colour', () => {
    expect(isReplayCandleColor('#123ABC')).toBe(true);
  });

  it('accepts lowercase, which is what the native colour input emits', () => {
    expect(isReplayCandleColor('#22c55e')).toBe(true);
  });

  it.each([
    ['missing hash', '22C55E'],
    ['three-digit shorthand', '#FFF'],
    ['eight-digit alpha', '#22C55EFF'],
    ['a named colour', 'green'],
    ['an rgb() function', 'rgb(34, 197, 94)'],
    ['a non-hex character', '#22C55G'],
    ['an empty string', ''],
  ])('rejects %s', (_label, value) => {
    expect(isReplayCandleColor(value)).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 0x22c55e],
    ['an object', { hex: '#22C55E' }],
  ])('rejects %s, which is what unvalidated storage can hand back', (_label, value) => {
    expect(isReplayCandleColor(value)).toBe(false);
  });
});

describe('replayAppearance — per-field fallback', () => {
  it('keeps a valid stored value unchanged', () => {
    expect(resolveReplayCandleColor('replayUpColor', '#0F0F0F')).toBe('#0F0F0F');
  });

  it('preserves the case a user actually stored', () => {
    expect(resolveReplayCandleColor('replayUpColor', '#22c55e')).toBe('#22c55e');
  });

  it('falls back to THAT FIELD default, never to a shared one', () => {
    expect(resolveReplayCandleColor('replayUpColor', 'nonsense')).toBe(GREEN);
    expect(resolveReplayCandleColor('replayDownColor', 'nonsense')).toBe(RED);
  });

  /*
   * The reason fallback is per-field. A single corrupted value must not throw
   * away the five colours the user legitimately chose.
   */
  it('does not let one malformed field erase its valid siblings', () => {
    const resolved = resolveReplayCandleAppearance({
      replayUpColor: '#111111',
      replayBorderUpColor: '#222222',
      replayWickUpColor: 'not-a-colour',
      replayDownColor: '#333333',
      replayBorderDownColor: '#444444',
      replayWickDownColor: '#555555',
    });
    expect(resolved).toEqual({
      upColor: '#111111', borderUpColor: '#222222',
      wickUpColor: GREEN,                       // the only field that fell back
      downColor: '#333333', borderDownColor: '#444444', wickDownColor: '#555555',
      borderVisible: true,
    });
  });

  it('treats a missing field exactly like a malformed one', () => {
    expect(resolveReplayCandleAppearance({ replayUpColor: '#111111' })).toEqual({
      upColor: '#111111', downColor: RED,
      borderUpColor: GREEN, borderDownColor: RED,
      wickUpColor: GREEN, wickDownColor: RED,
      borderVisible: true,
    });
  });
});

describe('replayAppearance — settings key to chart option mapping', () => {
  /*
   * Six DISTINCT values, so a transposition (up/down, border/wick) cannot pass.
   * Equal values would make this assertion vacuous.
   */
  it('maps each settings key onto its own candlestick option', () => {
    expect(resolveReplayCandleAppearance({
      replayUpColor: '#010101',
      replayDownColor: '#020202',
      replayBorderUpColor: '#030303',
      replayBorderDownColor: '#040404',
      replayWickUpColor: '#050505',
      replayWickDownColor: '#060606',
    })).toEqual({
      upColor: '#010101',
      downColor: '#020202',
      borderUpColor: '#030303',
      borderDownColor: '#040404',
      wickUpColor: '#050505',
      wickDownColor: '#060606',
      borderVisible: true,
    });
  });

  /*
   * The scope freeze, asserted rather than described: UX-4 configures the candle
   * options and nothing else. A background, grid, marker or price-line key
   * arriving here later would break this.
   */
  it('emits only the six colours plus borderVisible', () => {
    expect(Object.keys(resolveReplayCandleAppearance({})).sort()).toEqual([
      'borderDownColor', 'borderUpColor', 'borderVisible',
      'downColor', 'upColor', 'wickDownColor', 'wickUpColor',
    ]);
  });

  /*
   * `wickVisible` is deliberately ABSENT. The library defaults it to true and
   * the released chart never set it, so omitting it preserves released
   * behaviour; naming it here would make a visibility switch look configurable.
   */
  it('does not emit wickVisible', () => {
    expect('wickVisible' in resolveReplayCandleAppearance({})).toBe(false);
  });

  it('ignores unrelated settings fields entirely', () => {
    const withNoise = { currency: '€', riskPercent: 3 } as Record<string, unknown>;
    expect(resolveReplayCandleAppearance(withNoise)).toEqual(resolveReplayCandleAppearance({}));
  });
});
