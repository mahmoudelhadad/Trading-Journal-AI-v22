// @vitest-environment jsdom
/**
 * components/replay/ReplayChartSettingsModal.test.tsx
 *
 * Replay UX Refresh UX-5A / UX-5C-a — the Full Chart Settings dialog, in isolation.
 *
 * WHAT THIS PROVES: the dialog's own contract — that it is a real dialog with a
 * real accessible name, that it presents exactly the THREE implemented categories
 * and no placeholder for an unimplemented one, that each control names and edits
 * the correct existing field, that each Reset is scoped to its own category's
 * fields, that all three dismissals work, and that Tab cannot leave it.
 *
 * WHAT IT DELIBERATELY DOES NOT PROVE: how any of it looks, that the surface is
 * reachable from the gear, or what happens to Focus — those are composition
 * facts and belong to `pages/Replay.test.tsx`. It also does not test
 * `<input type="color">`'s internals, for the reason stated in
 * `ReplaySettings.test.tsx`: that control is the platform's.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplayChartSettingsModal } from './ReplayChartSettingsModal.js';
import { REPLAY_CANDLE_DEFAULTS, type ReplayCandleColorKey } from '@calculations/replayAppearance.js';
import {
  REPLAY_CANVAS_DEFAULTS, type ReplayCanvasColorKey, type ReplayCanvasSettingKey,
  type ReplayCanvasVisibleKey,
} from '@calculations/replayCanvas.js';
import {
  REPLAY_STATUS_DEFAULTS, type ReplayStatusSettingKey,
} from '@calculations/replayStatusLine.js';
import type { AppSettings } from '@hooks/useSettings.js';

const roots: Array<{ root: Root; container: HTMLElement }> = [];

/**
 * Twelve distinct stored values, none of them a default — see ReplaySettings.test.
 * Both grids are stored HIDDEN precisely because both default to visible, so a
 * checkbox that ignored its stored value would read `true` and pass anyway.
 */
const STORED: Pick<AppSettings, ReplayCandleColorKey | ReplayCanvasSettingKey | ReplayStatusSettingKey> = {
  replayUpColor:         '#010101',
  replayBorderUpColor:   '#020202',
  replayWickUpColor:     '#030303',
  replayDownColor:       '#040404',
  replayBorderDownColor: '#050505',
  replayWickDownColor:   '#060606',
  replayCanvasBackground:      '#070707',
  replayCanvasTextColor:       '#080808',
  replayCanvasVertGridColor:   '#090909',
  replayCanvasVertGridVisible: false,
  replayCanvasHorzGridColor:   '#0a0a0a',
  replayCanvasHorzGridVisible: false,
  // UX-5C-b — deliberately the NON-default value, like its Canvas siblings
  // above, so a control rendering the default would fail rather than pass.
  replayStatusOhlcVisible: false,
};

/** Label -> the settings key it must own, for the two Canvas surface colours. */
const CANVAS_SURFACE_CONTRACT: ReadonlyArray<[string, ReplayCanvasColorKey]> = [
  ['Background', 'replayCanvasBackground'],
  ['Text',       'replayCanvasTextColor'],
];

/** Label -> the colour and visibility keys the row must own, for the two grids. */
const CANVAS_GRID_CONTRACT: ReadonlyArray<[string, ReplayCanvasColorKey, ReplayCanvasVisibleKey]> = [
  ['Vertical',   'replayCanvasVertGridColor', 'replayCanvasVertGridVisible'],
  ['Horizontal', 'replayCanvasHorzGridColor', 'replayCanvasHorzGridVisible'],
];

/** Label -> the settings key it must own. The frozen UX-4 order and names. */
const CONTROL_CONTRACT: ReadonlyArray<[string, ReplayCandleColorKey]> = [
  ['Bullish body',   'replayUpColor'],
  ['Bullish border', 'replayBorderUpColor'],
  ['Bullish wick',   'replayWickUpColor'],
  ['Bearish body',   'replayDownColor'],
  ['Bearish border', 'replayBorderDownColor'],
  ['Bearish wick',   'replayWickDownColor'],
];

async function render(overrides: Partial<React.ComponentProps<typeof ReplayChartSettingsModal>> = {}) {
  const onClose = vi.fn();
  const onUpdateSettings = vi.fn();
  const props = { open: true, onClose, settings: STORED, onUpdateSettings, ...overrides };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplayChartSettingsModal {...props} />); });
  return {
    container, onClose, onUpdateSettings,
    rerender: async (next: Partial<React.ComponentProps<typeof ReplayChartSettingsModal>> = {}) => {
      await act(async () => { root.render(<ReplayChartSettingsModal {...{ ...props, ...next }} />); });
    },
  };
}

const dialog = (c: HTMLElement) =>
  c.querySelector<HTMLElement>('[data-replay-chart-settings-dialog]');
const backdrop = (c: HTMLElement) => dialog(c)!.parentElement!;
const tabs = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>('[role="tab"]'));
const swatches = (c: HTMLElement) =>
  Array.from(c.querySelectorAll<HTMLInputElement>('input[type="color"]'));
const byText = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
const closeButton = (c: HTMLElement) =>
  c.querySelector<HTMLButtonElement>('button[aria-label="Close chart settings"]')!;
const resetButton = (c: HTMLElement) => byText(c, 'Reset this section');
const labelTextFor = (c: HTMLElement, input: HTMLInputElement) =>
  c.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`)?.textContent?.trim();
/** The dialog's accessible name, resolved the way a screen reader resolves it. */
const accessibleName = (c: HTMLElement) => {
  const id = dialog(c)!.getAttribute('aria-labelledby')!;
  return c.querySelector(`#${id}`)?.textContent?.trim();
};

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
}
async function pressKey(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, ...init }));
  });
}
async function setColor(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
  }
  document.body.innerHTML = '';
});

describe('ReplayChartSettingsModal — presence', () => {
  it('renders nothing while closed', async () => {
    const { container } = await render({ open: false });
    expect(container.innerHTML).toBe('');
  });

  it('renders exactly one dialog while open', async () => {
    const { container } = await render();
    expect(container.querySelectorAll('[data-replay-chart-settings-dialog]')).toHaveLength(1);
  });

  it('listens for nothing while closed', async () => {
    const { onClose } = await render({ open: false });
    await pressKey('Escape');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('ReplayChartSettingsModal — dialog semantics', () => {
  it('is a dialog', async () => {
    const { container } = await render();
    expect(dialog(container)!.getAttribute('role')).toBe('dialog');
  });

  it('is modal', async () => {
    const { container } = await render();
    expect(dialog(container)!.getAttribute('aria-modal')).toBe('true');
  });

  it('is named "Chart settings" by its own visible title', async () => {
    const { container } = await render();
    expect(accessibleName(container)).toBe('Chart settings');
  });
});

/**
 * THE NO-PLACEHOLDER CONTRACT.
 *
 * UX-5A implemented one category, UX-5C-a the second and UX-5C-b the third. A
 * disabled or empty tab for a later phase would be a control that cannot act — a
 * promise rendered as a feature — so the navigation carries exactly what exists
 * today and grows when a phase ships. Canvas left the deferred list by being
 * BUILT, and Status line has now left it the same way.
 */
describe('ReplayChartSettingsModal — categories', () => {
  it('presents exactly three categories', async () => {
    const { container } = await render();
    expect(tabs(container)).toHaveLength(3);
  });

  it('names them Symbol, Canvas and Status line, in that order', async () => {
    const { container } = await render();
    expect(tabs(container).map((tab) => tab.textContent?.trim()))
      .toEqual(['Symbol', 'Canvas', 'Status line']);
  });

  it('selects Symbol on open, exactly as before', async () => {
    const { container } = await render();
    expect(tabs(container)[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs(container)[1].getAttribute('aria-selected')).toBe('false');
  });

  it('gives Symbol a panel it actually controls', async () => {
    const { container } = await render();
    const controls = tabs(container)[0].getAttribute('aria-controls')!;
    const panel = container.querySelector(`#${controls}`)!;
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.querySelectorAll('input[type="color"]')).toHaveLength(6);
  });

  it.each(['Scales', 'Trading', 'Replay', 'Timezone', 'Templates'])(
    'renders no placeholder for %s', async (name) => {
      const { container } = await render();
      expect(container.textContent).not.toContain(name);
    });

  it('renders no disabled control anywhere', async () => {
    const { container } = await render();
    expect(container.querySelectorAll('[disabled]')).toHaveLength(0);
  });
});

describe('ReplayChartSettingsModal — the six controls', () => {
  it('renders exactly six colour inputs', async () => {
    const { container } = await render();
    expect(swatches(container)).toHaveLength(6);
  });

  it('presents them in the frozen UX-4 order, under the same names', async () => {
    const { container } = await render();
    expect(swatches(container).map((input) => labelTextFor(container, input)))
      .toEqual(CONTROL_CONTRACT.map(([label]) => label));
  });

  it.each(CONTROL_CONTRACT)('shows %s the stored value of %s', async (_label, key) => {
    const { container } = await render();
    expect(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${key}`)!.value)
      .toBe(STORED[key]);
  });

  /* A malformed stored colour must read here exactly as the chart draws it. */
  it('shows a malformed stored colour as its released default', async () => {
    const { container } = await render({
      settings: { ...STORED, replayUpColor: 'not-a-colour' as string },
    });
    expect(container.querySelector<HTMLInputElement>('#replay-chart-settings-replayUpColor')!.value)
      .toBe(REPLAY_CANDLE_DEFAULTS.replayUpColor.toLowerCase());
  });

  /* No local copy: the dialog renders the value it is handed, always. */
  it('follows a settings change from outside', async () => {
    const view = await render();
    await view.rerender({ settings: { ...STORED, replayUpColor: '#0a0b0c' } });
    expect(view.container.querySelector<HTMLInputElement>('#replay-chart-settings-replayUpColor')!.value)
      .toBe('#0a0b0c');
  });
});

describe('ReplayChartSettingsModal — one patch key per edit', () => {
  it.each(CONTROL_CONTRACT)('%s writes only %s', async (_label, key) => {
    const { container, onUpdateSettings } = await render();
    await setColor(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${key}`)!, '#0a0b0c');
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({ [key]: '#0a0b0c' });
  });
});

describe('ReplayChartSettingsModal — Reset this section', () => {
  it('offers the control', async () => {
    const { container } = await render();
    expect(resetButton(container)).toBeDefined();
  });

  it('restores exactly the six released candle defaults', async () => {
    const { container, onUpdateSettings } = await render();
    await click(resetButton(container)!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ ...REPLAY_CANDLE_DEFAULTS });
  });

  /* Scoped: no non-chart setting may ride along on a section reset. */
  it('touches no key outside the six', async () => {
    const { container, onUpdateSettings } = await render();
    await click(resetButton(container)!);
    expect(Object.keys(onUpdateSettings.mock.calls[0][0]).sort())
      .toEqual(Object.keys(REPLAY_CANDLE_DEFAULTS).sort());
  });
});

/**
 * UX-5C-a — THE CANVAS CATEGORY.
 *
 * Same contract as Symbol's, proven the same way: the panel switches, every
 * control names and edits the correct existing field, a malformed stored value
 * reads as its own released default, one edit writes one key, and Reset is
 * scoped to this category's six and nothing else.
 */
async function openCanvas() {
  const view = await render();
  await click(tabs(view.container)[1]);
  return view;
}

const checkboxes = (c: HTMLElement) =>
  Array.from(c.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));

describe('ReplayChartSettingsModal — Canvas category', () => {
  it('switches the panel to Canvas and deselects Symbol', async () => {
    const { container } = await openCanvas();
    expect(tabs(container)[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs(container)[0].getAttribute('aria-selected')).toBe('false');
    expect(container.querySelector('[data-replay-chart-settings-panel="canvas"]')).not.toBeNull();
  });

  it('renders exactly four colour inputs and two checkboxes', async () => {
    const { container } = await openCanvas();
    expect(swatches(container)).toHaveLength(4);
    expect(checkboxes(container)).toHaveLength(2);
  });

  it('presents them in the authorized order, under the authorized names', async () => {
    const { container } = await openCanvas();
    expect(swatches(container).map((input) => labelTextFor(container, input)))
      .toEqual(['Background', 'Text', 'Vertical', 'Horizontal']);
  });

  /* The Symbol category is untouched by this phase and must still be reachable. */
  it('returns to the six candle controls when Symbol is chosen again', async () => {
    const { container } = await openCanvas();
    await click(tabs(container)[0]);
    expect(swatches(container)).toHaveLength(6);
    expect(checkboxes(container)).toHaveLength(0);
  });

  it.each(CANVAS_SURFACE_CONTRACT)('shows %s the stored value of %s', async (_label, key) => {
    const { container } = await openCanvas();
    expect(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${key}`)!.value)
      .toBe(STORED[key]);
  });

  it.each(CANVAS_GRID_CONTRACT)('shows %s the stored colour and stored visibility',
    async (_label, colorKey, visibleKey) => {
      const { container } = await openCanvas();
      expect(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${colorKey}`)!.value)
        .toBe(STORED[colorKey]);
      expect(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${visibleKey}`)!.checked)
        .toBe(STORED[visibleKey]);
    });

  it('shows a malformed stored canvas colour as its released default', async () => {
    const view = await render({
      settings: { ...STORED, replayCanvasBackground: 'not-a-colour' as string },
    });
    await click(tabs(view.container)[1]);
    expect(view.container
      .querySelector<HTMLInputElement>('#replay-chart-settings-replayCanvasBackground')!.value)
      .toBe(REPLAY_CANVAS_DEFAULTS.replayCanvasBackground.toLowerCase());
  });

  it('shows a malformed stored visibility as its released default', async () => {
    const view = await render({
      settings: { ...STORED, replayCanvasVertGridVisible: 'yes' as unknown as boolean },
    });
    await click(tabs(view.container)[1]);
    expect(view.container
      .querySelector<HTMLInputElement>('#replay-chart-settings-replayCanvasVertGridVisible')!.checked)
      .toBe(REPLAY_CANVAS_DEFAULTS.replayCanvasVertGridVisible);
  });

  it('renders no disabled control', async () => {
    const { container } = await openCanvas();
    expect(container.querySelectorAll('[disabled]')).toHaveLength(0);
  });

  /* The authorized scope is six controls. Nothing from a later phase leaked in.
     Scoped to the PANEL rather than the dialog: the subject is what the Canvas
     category renders, and the tab rail beside it legitimately names the sibling
     categories a phase has since shipped. */
  it.each(['Crosshair', 'Magnet', 'Font', 'Border', 'Status', 'Volume', 'Precision'])(
    'exposes no %s control', async (name) => {
      const { container } = await openCanvas();
      const panel = container.querySelector('[data-replay-chart-settings-panel]')!;
      expect(panel.textContent).not.toContain(name);
    });
});

describe('ReplayChartSettingsModal — Canvas writes one key per edit', () => {
  it.each(CANVAS_SURFACE_CONTRACT)('%s writes only %s', async (_label, key) => {
    const { container, onUpdateSettings } = await openCanvas();
    await setColor(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${key}`)!, '#0a0b0c');
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({ [key]: '#0a0b0c' });
  });

  it.each(CANVAS_GRID_CONTRACT)('%s grid colour writes only %s', async (_label, colorKey) => {
    const { container, onUpdateSettings } = await openCanvas();
    await setColor(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${colorKey}`)!, '#0a0b0c');
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({ [colorKey]: '#0a0b0c' });
  });

  /* Stored false, so the toggle must write true — never a hardcoded value. */
  it.each(CANVAS_GRID_CONTRACT)('%s visibility writes only %s, negated',
    async (_label, _colorKey, visibleKey) => {
      const { container, onUpdateSettings } = await openCanvas();
      await click(container.querySelector<HTMLInputElement>(`#replay-chart-settings-${visibleKey}`)!);
      expect(onUpdateSettings).toHaveBeenCalledTimes(1);
      expect(onUpdateSettings).toHaveBeenCalledWith({ [visibleKey]: true });
    });
});

describe('ReplayChartSettingsModal — Canvas Reset this section', () => {
  it('restores exactly the six released canvas defaults', async () => {
    const { container, onUpdateSettings } = await openCanvas();
    await click(resetButton(container)!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ ...REPLAY_CANVAS_DEFAULTS });
  });

  /* Scoped: a canvas reset may not carry a candle colour, a scale mode, a label
     or a line setting along with it. */
  it('touches no key outside the canvas six', async () => {
    const { container, onUpdateSettings } = await openCanvas();
    await click(resetButton(container)!);
    const patch = onUpdateSettings.mock.calls[0][0];
    expect(Object.keys(patch).sort()).toEqual(Object.keys(REPLAY_CANVAS_DEFAULTS).sort());
    for (const key of Object.keys(REPLAY_CANDLE_DEFAULTS)) {
      expect(patch).not.toHaveProperty(key);
    }
  });
});

describe('ReplayChartSettingsModal — dismissal', () => {
  it('closes from the explicit close button', async () => {
    const { container, onClose } = await render();
    await click(closeButton(container));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on a backdrop click', async () => {
    const { container, onClose } = await render();
    await click(backdrop(container));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape', async () => {
    const { onClose } = await render();
    await pressKey('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  /* Working inside the dialog is never leaving it. */
  it('stays open when the panel itself is clicked', async () => {
    const { container, onClose } = await render();
    await click(dialog(container)!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open when a swatch is clicked', async () => {
    const { container, onClose } = await render();
    await click(swatches(container)[0]);
    expect(onClose).not.toHaveBeenCalled();
  });
});

/**
 * THE TRAP IS A WRAP, NOT A CAGE. It moves focus only when Tab would otherwise
 * leave the panel, which is what keeps the native colour picker and ordinary
 * clicking inside the dialog completely untouched.
 */
describe('ReplayChartSettingsModal — focus containment', () => {
  const focusables = (c: HTMLElement) =>
    Array.from(dialog(c)!.querySelectorAll<HTMLElement>('button, input'));

  it('puts initial focus on the category navigation', async () => {
    const { container } = await render();
    expect(document.activeElement).toBe(tabs(container)[0]);
  });

  it('wraps Tab from the last control back to the first', async () => {
    const { container } = await render();
    const items = focusables(container);
    items[items.length - 1].focus();
    await pressKey('Tab');
    expect(document.activeElement).toBe(items[0]);
  });

  it('wraps Shift+Tab from the first control back to the last', async () => {
    const { container } = await render();
    const items = focusables(container);
    items[0].focus();
    await pressKey('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it('pulls focus back in when Tab is pressed from outside', async () => {
    const { container } = await render();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    await pressKey('Tab');
    expect(document.activeElement).toBe(focusables(container)[0]);
    outside.remove();
  });

  /* Any other key is left entirely alone — this is not a keyboard grab. */
  it('leaves focus where it is for an unrelated key', async () => {
    const { container } = await render();
    const items = focusables(container);
    items[2].focus();
    await pressKey('a');
    expect(document.activeElement).toBe(items[2]);
  });
});

/**
 * UX-5C-b — THE STATUS LINE CATEGORY.
 *
 * One control, because the phase implements one. What matters here is not that a
 * checkbox exists — it is that the category is REAL: the control names and edits
 * the field the status row actually reads, its Reset touches that field and
 * nothing else, and none of the values this phase deferred appear beside it.
 */
describe('ReplayChartSettingsModal — Status line category', () => {
  const openStatus = async (overrides: Parameters<typeof render>[0] = {}) => {
    const view = await render(overrides);
    const tab = tabs(view.container).find((t) => t.textContent?.trim() === 'Status line')!;
    await click(tab);
    return view;
  };
  const checkbox = (container: HTMLElement) =>
    container.querySelector<HTMLInputElement>('#replay-chart-settings-replayStatusOhlcVisible');

  it('opens a real tabpanel for the category', async () => {
    const { container } = await openStatus();
    const tab = tabs(container).find((t) => t.textContent?.trim() === 'Status line')!;
    expect(tab.getAttribute('aria-selected')).toBe('true');
    const panel = container.querySelector(`#${tab.getAttribute('aria-controls')}`)!;
    expect(panel.getAttribute('role')).toBe('tabpanel');
  });

  it('renders exactly one control', async () => {
    const { container } = await openStatus();
    const panel = container.querySelector('[data-replay-chart-settings-panel]')!;
    expect(panel.querySelectorAll('input')).toHaveLength(1);
    expect(checkbox(container)).not.toBeNull();
  });

  it('gives the control a real associated label', async () => {
    const { container } = await openStatus();
    const label = container.querySelector<HTMLLabelElement>(
      'label[for="replay-chart-settings-replayStatusOhlcVisible"]');
    expect(label?.textContent?.trim()).toBe('OHLC');
  });

  /* The dialog renders the value it is handed — `STORED` deliberately carries
     the NON-default `false`, so a control showing the default would fail here. */
  it('shows the stored value', async () => {
    const { container } = await openStatus();
    expect(checkbox(container)!.checked).toBe(false);
  });

  it('shows a malformed stored value as its released default', async () => {
    const { container } = await openStatus({
      settings: { ...STORED, replayStatusOhlcVisible: 'yes' as unknown as boolean },
    });
    expect(checkbox(container)!.checked).toBe(REPLAY_STATUS_DEFAULTS.replayStatusOhlcVisible);
  });

  it('writes only its own key when toggled', async () => {
    const { container, onUpdateSettings } = await openStatus();
    await click(checkbox(container)!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayStatusOhlcVisible: true });
    const patch = onUpdateSettings.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(patch)).toEqual(['replayStatusOhlcVisible']);
  });

  /* SCOPED RESET, exactly as the two sibling categories prove for theirs. */
  it('resets only the Status line defaults', async () => {
    const { container, onUpdateSettings } = await openStatus();
    const reset = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === 'Reset this section')!;
    await click(reset);
    expect(onUpdateSettings).toHaveBeenCalledWith({ ...REPLAY_STATUS_DEFAULTS });
    const patch = onUpdateSettings.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(patch)).toEqual(Object.keys(REPLAY_STATUS_DEFAULTS));
    for (const key of [...Object.keys(REPLAY_CANDLE_DEFAULTS), ...Object.keys(REPLAY_CANVAS_DEFAULTS)]) {
      expect(patch).not.toHaveProperty(key);
    }
  });

  it('renders no disabled control', async () => {
    const { container } = await openStatus();
    expect(container.querySelectorAll('[disabled]')).toHaveLength(0);
  });

  /*
   * THE DEFERRED VALUES, named individually. UX-5C-b ships OHLC alone; Symbol,
   * Timeframe, Change, Change % and Volume were each deliberately excluded, and
   * a placeholder for any of them would be the "control that cannot act" this
   * dialog refuses. Scoped to the panel: the tab rail beside it legitimately
   * names the sibling categories.
   */
  it.each(['Symbol name', 'Timeframe', 'Change', 'Volume', 'Countdown', 'Previous day'])(
    'exposes no %s control', async (name) => {
      const { container } = await openStatus();
      const panel = container.querySelector('[data-replay-chart-settings-panel]')!;
      expect(panel.textContent).not.toContain(name);
    });
});
