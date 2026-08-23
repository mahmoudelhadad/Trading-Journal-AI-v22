// @vitest-environment jsdom
/**
 * hooks/useSettings.test.tsx
 *
 * Replay UX Refresh UX-4 — the settings authority's BACKWARD-COMPATIBILITY and
 * PARTIAL-UPDATE contract, asserted for the first time.
 *
 * WHY THIS FILE EXISTS NOW: UX-4 adds six fields to `AppSettings` and depends
 * entirely on two behaviours this hook already had but nothing proved — that
 * hydration fills absent keys from `DEFAULT_SETTINGS`, and that an update patch
 * merges at top level without disturbing its siblings. Both were correct by
 * reading and unasserted by any test. They are the reason the six fields are
 * flat, so they are worth holding still.
 *
 * The storage resolver is stubbed at the CONTEXT seam the hook actually uses, so
 * these tests exercise the real hook — real merge, real patch, real persistence
 * call — against an in-memory record. Nothing here reaches LocalStorage or
 * IndexedDB, and no storage key is named: the key is `services/storage.js`'s
 * business, not this hook's.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSyncMetadata } from '@sync/record.js';
import { REPLAY_CANDLE_DEFAULTS } from '@calculations/replayAppearance.js';
import { REPLAY_SCALE_DEFAULTS } from '@calculations/replayScaleDisplay.js';
import { REPLAY_CANVAS_DEFAULTS } from '@calculations/replayCanvas.js';

const storageMocks = vi.hoisted(() => ({
  loadSettings: vi.fn(async (): Promise<unknown> => null),
  saveSettings: vi.fn(async (_record: unknown): Promise<void> => {}),
}));

vi.mock('@contexts/UserStorageContext.js', () => ({
  useUserStorage: () => ({ database: storageMocks }),
}));
/** The sync engine is a real subsystem; UX-4 asserts nothing about it. */
vi.mock('@sync/syncEngine.js', () => ({ notifyLocalMutation: vi.fn() }));

const { DEFAULT_SETTINGS, useSettings } = await import('./useSettings.js');
type Settings = import('./useSettings.js').AppSettings;
type Return = import('./useSettings.js').UseSettingsReturn;

/** A stored singleton whose `data` holds exactly what the caller passed. */
const storedRecord = (data: Record<string, unknown>) => ({ ...createSyncMetadata(), data });

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function mountHook() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  const seen: Return[] = [];
  function Probe() {
    seen.push(useSettings());
    return null;
  }
  await act(async () => { root.render(<Probe />); });
  // Hydration is asynchronous by design (Phase 6f); let the resolved load land.
  await act(async () => { await Promise.resolve(); });
  const latest = () => seen[seen.length - 1];
  return {
    latest,
    settings: () => latest().settings,
    run: async (action: (state: Return) => void) => { await act(async () => { action(latest()); }); },
  };
}

/** The `data` of the most recent persistence call. */
const lastSaved = (): Record<string, unknown> => {
  const calls = storageMocks.saveSettings.mock.calls;
  return (calls[calls.length - 1][0] as { data: Record<string, unknown> }).data;
};

beforeEach(() => {
  vi.clearAllMocks();
  storageMocks.loadSettings.mockResolvedValue(null);
  storageMocks.saveSettings.mockResolvedValue(undefined);
});

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
  }
  document.body.innerHTML = '';
});

describe('useSettings — UX-4 schema defaults', () => {
  it('carries the released Replay candle colours in DEFAULT_SETTINGS', () => {
    expect(DEFAULT_SETTINGS).toMatchObject(REPLAY_CANDLE_DEFAULTS);
  });

  it('keeps the released non-Replay defaults untouched', () => {
    expect(DEFAULT_SETTINGS.currency).toBe('$');
    expect(DEFAULT_SETTINGS.riskPercent).toBe(1);
  });

  it('hydrates a brand-new user with every Replay colour', async () => {
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(REPLAY_CANDLE_DEFAULTS);
  });
});

describe('useSettings — old saved records (UX-4 backward compatibility)', () => {
  /*
   * (A) THE MIGRATION-FREE GUARANTEE. A record written before UX-4 existed
   * contains only the two released fields. It must gain the six colours without
   * any migration, rewrite or key change — purely through the hydrate merge.
   */
  it('gives a pre-UX-4 record all six colour defaults', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ currency: '€', riskPercent: 2.5 }));
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(REPLAY_CANDLE_DEFAULTS);
  });

  it('preserves that record\'s own values while defaulting the new ones', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ currency: '€', riskPercent: 2.5 }));
    const hook = await mountHook();
    expect(hook.settings().currency).toBe('€');
    expect(hook.settings().riskPercent).toBe(2.5);
  });

  /* (D) A saved colour is the user's decision and outranks the default. */
  it('lets a saved Replay colour override its default', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({
      currency: '$', riskPercent: 1, replayUpColor: '#00FF00',
    }));
    const hook = await mountHook();
    expect(hook.settings().replayUpColor).toBe('#00FF00');
  });

  it('defaults the five siblings of a single saved colour', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayUpColor: '#00FF00' }));
    const hook = await mountHook();
    expect(hook.settings().replayDownColor).toBe(REPLAY_CANDLE_DEFAULTS.replayDownColor);
    expect(hook.settings().replayWickUpColor).toBe(REPLAY_CANDLE_DEFAULTS.replayWickUpColor);
  });

  /*
   * The hook stores what it is given. Validation is NOT its job and UX-4 does
   * not widen it — `@calculations/replayAppearance.js` owns the fallback, and
   * its own suite proves it. This asserts the division of labour explicitly, so
   * a future reader does not "fix" the hook by adding validation here.
   */
  it('hydrates a malformed stored colour verbatim, leaving fallback to the resolver', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayUpColor: 'not-a-colour' }));
    const hook = await mountHook();
    expect(hook.settings().replayUpColor).toBe('not-a-colour');
  });
});

describe('useSettings — one-key colour updates', () => {
  /* (B) The edit reaches persistence through the existing authority. */
  it('persists a colour patch through saveSettings', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayUpColor: '#00FF00' }));
    expect(lastSaved().replayUpColor).toBe('#00FF00');
  });

  it('exposes the new colour to consumers immediately', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayUpColor: '#00FF00' }));
    expect(hook.settings().replayUpColor).toBe('#00FF00');
  });

  /* (C) The whole reason the six fields are FLAT. */
  it('leaves unrelated settings untouched', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ currency: '€', riskPercent: 2.5 }));
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayUpColor: '#00FF00' }));
    expect(hook.settings().currency).toBe('€');
    expect(hook.settings().riskPercent).toBe(2.5);
  });

  it('leaves the other five colours untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayUpColor: '#00FF00' }));
    expect(hook.settings()).toMatchObject({
      replayDownColor: REPLAY_CANDLE_DEFAULTS.replayDownColor,
      replayBorderUpColor: REPLAY_CANDLE_DEFAULTS.replayBorderUpColor,
      replayBorderDownColor: REPLAY_CANDLE_DEFAULTS.replayBorderDownColor,
      replayWickUpColor: REPLAY_CANDLE_DEFAULTS.replayWickUpColor,
      replayWickDownColor: REPLAY_CANDLE_DEFAULTS.replayWickDownColor,
    });
  });

  it('accumulates successive single-key edits instead of replacing them', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayUpColor: '#111111' }));
    await hook.run((state) => state.updateSettings({ replayWickDownColor: '#222222' }));
    expect(hook.settings().replayUpColor).toBe('#111111');
    expect(hook.settings().replayWickDownColor).toBe('#222222');
  });

  it('persists a colour edit alongside the settings it did not touch', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ currency: '€', riskPercent: 2.5 }));
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayBorderDownColor: '#00FF00' }));
    expect(lastSaved()).toMatchObject({
      currency: '€', riskPercent: 2.5, replayBorderDownColor: '#00FF00',
    });
  });

  /*
   * A RELOAD, expressed the only way it can be at this level: what one session
   * persisted is what the next session's hydrate is handed.
   */
  it('restores a persisted colour on the next mount', async () => {
    const first = await mountHook();
    await first.run((state) => state.updateSettings({ replayUpColor: '#00FF00' }));
    const persisted = storageMocks.saveSettings.mock.calls[storageMocks.saveSettings.mock.calls.length - 1][0];
    storageMocks.loadSettings.mockResolvedValue(persisted);
    const second = await mountHook();
    expect(second.settings().replayUpColor).toBe('#00FF00');
  });
});

describe('useSettings — global reset compatibility', () => {
  /*
   * The existing General Settings "Reset to Defaults" assigns DEFAULT_SETTINGS
   * wholesale. Because the six colours are now part of that object, it resets
   * them too — automatically, with no change to `GeneralSettings`.
   */
  it('returns the Replay colours to their defaults', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayUpColor: '#00FF00' }));
    await hook.run((state) => state.resetSettings());
    expect(hook.settings()).toMatchObject(REPLAY_CANDLE_DEFAULTS);
  });

  it('still resets the released fields as well', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ currency: '€' } as Partial<Settings>));
    await hook.run((state) => state.resetSettings());
    expect(hook.settings().currency).toBe('$');
  });
});

/**
 * Replay UX Refresh UX-5B — the five scale-display fields.
 *
 * Exactly the UX-4 contract, extended: additive keys, no migration, no key
 * rename, no validation in the hook. What these prove is that a record written
 * before UX-5B existed gains the new preferences purely through the hydrate
 * merge, and that one write still cannot disturb a sibling.
 */
describe('useSettings — UX-5B scale display defaults', () => {
  it('carries the released scale display in DEFAULT_SETTINGS', () => {
    expect(DEFAULT_SETTINGS).toMatchObject(REPLAY_SCALE_DEFAULTS);
  });

  it('keeps the released candle colours alongside them', () => {
    expect(DEFAULT_SETTINGS).toMatchObject(REPLAY_CANDLE_DEFAULTS);
  });

  it('hydrates a brand-new user with every scale-display field', async () => {
    storageMocks.loadSettings.mockResolvedValue(null);
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(REPLAY_SCALE_DEFAULTS);
  });
});

describe('useSettings — old saved records (UX-5B backward compatibility)', () => {
  /* A pre-UX-5B record holds the two released fields and the six colours. */
  it('gives a pre-UX-5B record every scale-display default', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({
      currency: '€', riskPercent: 2.5, ...REPLAY_CANDLE_DEFAULTS,
    }));
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(REPLAY_SCALE_DEFAULTS);
  });

  it('preserves that record\'s own values while defaulting the new ones', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({
      currency: '€', riskPercent: 2.5, replayUpColor: '#00FF00',
    }));
    const hook = await mountHook();
    expect(hook.settings().currency).toBe('€');
    expect(hook.settings().replayUpColor).toBe('#00FF00');
    expect(hook.settings().replayPriceScaleMode).toBe('normal');
  });

  it('lets a saved scale mode override its default', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayPriceScaleMode: 'logarithmic' }));
    const hook = await mountHook();
    expect(hook.settings().replayPriceScaleMode).toBe('logarithmic');
  });

  it('defaults the siblings of a single saved scale field', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayInvertScale: true }));
    const hook = await mountHook();
    expect(hook.settings().replayInvertScale).toBe(true);
    expect(hook.settings().replayAlignLabels).toBe(true);
    expect(hook.settings().replayPriceLineVisible).toBe(true);
    expect(hook.settings().replayPriceScaleMode).toBe('normal');
  });

  /* Validation is the resolver's job, not the hook's — see the UX-4 note above. */
  it('hydrates a malformed stored mode verbatim, leaving fallback to the resolver', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayPriceScaleMode: 'sideways' }));
    const hook = await mountHook();
    expect(hook.settings().replayPriceScaleMode).toBe('sideways');
  });
});

describe('useSettings — one-key scale-display updates', () => {
  it('exposes a new scale mode to consumers immediately', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayPriceScaleMode: 'percentage' }));
    expect(hook.settings().replayPriceScaleMode).toBe('percentage');
  });

  it('leaves the candle colours untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayInvertScale: true }));
    expect(hook.settings()).toMatchObject(REPLAY_CANDLE_DEFAULTS);
  });

  it('leaves the other scale fields untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayAlignLabels: false }));
    expect(hook.settings().replayAlignLabels).toBe(false);
    expect(hook.settings().replayInvertScale).toBe(false);
    expect(hook.settings().replayLastValueVisible).toBe(true);
  });

  it('leaves currency and default risk % untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayLastValueVisible: false }));
    expect(hook.settings().currency).toBe(DEFAULT_SETTINGS.currency);
    expect(hook.settings().riskPercent).toBe(DEFAULT_SETTINGS.riskPercent);
  });

  it('returns the scale display to its defaults on a global reset', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayPriceScaleMode: 'logarithmic', replayInvertScale: true }));
    await hook.run((state) => state.resetSettings());
    expect(hook.settings()).toMatchObject(REPLAY_SCALE_DEFAULTS);
  });
});

/**
 * Replay UX Refresh UX-5B targeted completion — the three OPT-IN fields.
 *
 * Unlike the five before them these default to `false`, because they draw
 * furniture the released chart never had. A record written before they existed
 * must gain them switched off, never switched on.
 */
describe('useSettings — UX-5B targeted completion defaults', () => {
  const OPT_IN = {
    replaySymbolNameLabelVisible: false,
    replayHighLowLinesVisible: false,
    replayHighLowLabelsVisible: false,
  };

  it('carries all three in DEFAULT_SETTINGS, switched off', () => {
    expect(DEFAULT_SETTINGS).toMatchObject(OPT_IN);
  });

  it('hydrates a brand-new user with them off', async () => {
    storageMocks.loadSettings.mockResolvedValue(null);
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(OPT_IN);
  });

  it('gives a pre-completion record all three defaults', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({
      currency: '€', riskPercent: 2, replayPriceScaleMode: 'logarithmic',
    }));
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(OPT_IN);
    expect(hook.settings().replayPriceScaleMode).toBe('logarithmic');
  });

  it('lets a saved value override its default', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayHighLowLinesVisible: true }));
    const hook = await mountHook();
    expect(hook.settings().replayHighLowLinesVisible).toBe(true);
    expect(hook.settings().replayHighLowLabelsVisible).toBe(false);
    expect(hook.settings().replaySymbolNameLabelVisible).toBe(false);
  });

  it('hydrates a malformed value verbatim, leaving fallback to the resolver', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayHighLowLinesVisible: 'yes' }));
    const hook = await mountHook();
    expect(hook.settings().replayHighLowLinesVisible).toBe('yes');
  });
});

describe('useSettings — UX-5B targeted completion updates', () => {
  it('exposes each new value to consumers immediately', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replaySymbolNameLabelVisible: true }));
    expect(hook.settings().replaySymbolNameLabelVisible).toBe(true);
  });

  it('keeps the lines and labels toggles independent', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayHighLowLinesVisible: true }));
    expect(hook.settings().replayHighLowLinesVisible).toBe(true);
    expect(hook.settings().replayHighLowLabelsVisible).toBe(false);
  });

  it('leaves the five released scale fields untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayHighLowLabelsVisible: true }));
    expect(hook.settings().replayPriceScaleMode).toBe('normal');
    expect(hook.settings().replayLastValueVisible).toBe(true);
    expect(hook.settings().replayPriceLineVisible).toBe(true);
  });

  it('leaves the candle colours untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replaySymbolNameLabelVisible: true }));
    expect(hook.settings()).toMatchObject(REPLAY_CANDLE_DEFAULTS);
  });

  it('returns all three to false on a global reset', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({
      replaySymbolNameLabelVisible: true,
      replayHighLowLinesVisible: true,
      replayHighLowLabelsVisible: true,
    }));
    await hook.run((state) => state.resetSettings());
    expect(hook.settings()).toMatchObject({
      replaySymbolNameLabelVisible: false,
      replayHighLowLinesVisible: false,
      replayHighLowLabelsVisible: false,
    });
  });
});

/**
 * Replay UX Refresh UX-5C-a — the six CANVAS fields.
 *
 * Every default here reproduces what the released chart already drew, so unlike
 * the three opt-in fields above, a pre-UX-5C-a record must gain them and look
 * IDENTICAL. That is the whole backward-compatibility claim of this phase, and
 * this block is where it is proven at the storage boundary.
 */
describe('useSettings — UX-5C-a canvas defaults', () => {
  it('carries the released canvas in DEFAULT_SETTINGS', () => {
    expect(DEFAULT_SETTINGS).toMatchObject(REPLAY_CANVAS_DEFAULTS);
  });

  it('keeps the candle colours and the scale display alongside them', () => {
    expect(DEFAULT_SETTINGS).toMatchObject(REPLAY_CANDLE_DEFAULTS);
    expect(DEFAULT_SETTINGS).toMatchObject(REPLAY_SCALE_DEFAULTS);
  });

  it('hydrates a brand-new user with every canvas field', async () => {
    storageMocks.loadSettings.mockResolvedValue(null);
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(REPLAY_CANVAS_DEFAULTS);
  });
});

describe('useSettings — old saved records (UX-5C-a backward compatibility)', () => {
  /* THE PIXEL-EQUIVALENCE CASE. A record holding everything UX-5B knew about
     and none of the canvas keys must hydrate to the released surface. */
  it('gives a pre-UX-5C-a record every canvas default', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({
      currency: '€', riskPercent: 2.5, ...REPLAY_CANDLE_DEFAULTS, ...REPLAY_SCALE_DEFAULTS,
    }));
    const hook = await mountHook();
    expect(hook.settings()).toMatchObject(REPLAY_CANVAS_DEFAULTS);
  });

  it('preserves that record\'s own values while defaulting the new ones', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({
      currency: '€', replayUpColor: '#00FF00', replayPriceScaleMode: 'logarithmic',
    }));
    const hook = await mountHook();
    expect(hook.settings().currency).toBe('€');
    expect(hook.settings().replayUpColor).toBe('#00FF00');
    expect(hook.settings().replayPriceScaleMode).toBe('logarithmic');
    expect(hook.settings().replayCanvasBackground).toBe(REPLAY_CANVAS_DEFAULTS.replayCanvasBackground);
  });

  it('lets a saved canvas colour override its default', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayCanvasBackground: '#101010' }));
    const hook = await mountHook();
    expect(hook.settings().replayCanvasBackground).toBe('#101010');
  });

  it('defaults the siblings of a single saved canvas field', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayCanvasVertGridVisible: false }));
    const hook = await mountHook();
    expect(hook.settings().replayCanvasVertGridVisible).toBe(false);
    expect(hook.settings().replayCanvasHorzGridVisible).toBe(true);
    expect(hook.settings().replayCanvasTextColor).toBe(REPLAY_CANVAS_DEFAULTS.replayCanvasTextColor);
  });

  /* Validation is the resolver's job, not the hook's — see the UX-4 note above. */
  it('hydrates a malformed stored canvas colour verbatim, leaving fallback to the resolver', async () => {
    storageMocks.loadSettings.mockResolvedValue(storedRecord({ replayCanvasBackground: 'teal' }));
    const hook = await mountHook();
    expect(hook.settings().replayCanvasBackground).toBe('teal');
  });
});

describe('useSettings — one-key canvas updates', () => {
  it('exposes a new canvas colour to consumers immediately', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayCanvasBackground: '#101010' }));
    expect(hook.settings().replayCanvasBackground).toBe('#101010');
  });

  it('keeps the two grid visibilities independent', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayCanvasVertGridVisible: false }));
    expect(hook.settings().replayCanvasVertGridVisible).toBe(false);
    expect(hook.settings().replayCanvasHorzGridVisible).toBe(true);
  });

  it('leaves the candle colours and the scale display untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayCanvasTextColor: '#101010' }));
    expect(hook.settings()).toMatchObject(REPLAY_CANDLE_DEFAULTS);
    expect(hook.settings()).toMatchObject(REPLAY_SCALE_DEFAULTS);
  });

  it('leaves currency and default risk % untouched', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayCanvasHorzGridColor: '#101010' }));
    expect(hook.settings().currency).toBe(DEFAULT_SETTINGS.currency);
    expect(hook.settings().riskPercent).toBe(DEFAULT_SETTINGS.riskPercent);
  });

  /* The Canvas category's Reset, at the hook: six keys in, six keys changed. */
  it('restores exactly the canvas defaults from a section-reset patch', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({
      replayCanvasBackground: '#101010', replayCanvasVertGridVisible: false,
      replayUpColor: '#00FF00', replayPriceScaleMode: 'logarithmic',
    }));
    await hook.run((state) => state.updateSettings({ ...REPLAY_CANVAS_DEFAULTS }));
    expect(hook.settings()).toMatchObject(REPLAY_CANVAS_DEFAULTS);
    // The unrelated values the user set survive their own category's reset.
    expect(hook.settings().replayUpColor).toBe('#00FF00');
    expect(hook.settings().replayPriceScaleMode).toBe('logarithmic');
  });

  it('returns the canvas to its defaults on a global reset', async () => {
    const hook = await mountHook();
    await hook.run((state) => state.updateSettings({ replayCanvasBackground: '#101010' }));
    await hook.run((state) => state.resetSettings());
    expect(hook.settings()).toMatchObject(REPLAY_CANVAS_DEFAULTS);
  });
});
