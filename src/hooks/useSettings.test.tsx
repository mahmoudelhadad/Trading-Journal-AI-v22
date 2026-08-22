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
