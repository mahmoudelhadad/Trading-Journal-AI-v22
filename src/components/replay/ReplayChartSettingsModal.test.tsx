// @vitest-environment jsdom
/**
 * components/replay/ReplayChartSettingsModal.test.tsx
 *
 * Replay UX Refresh UX-5A — the Full Chart Settings dialog, in isolation.
 *
 * WHAT THIS PROVES: the dialog's own contract — that it is a real dialog with a
 * real accessible name, that it presents ONE implemented category and no
 * placeholder for an unimplemented one, that each of the six controls names and
 * edits the correct existing field, that Reset is scoped to those six, that all
 * three dismissals work, and that Tab cannot leave it.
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
import type { AppSettings } from '@hooks/useSettings.js';

const roots: Array<{ root: Root; container: HTMLElement }> = [];

/** Six distinct stored colours, none of them a default — see ReplaySettings.test. */
const STORED: Pick<AppSettings, ReplayCandleColorKey> = {
  replayUpColor:         '#010101',
  replayBorderUpColor:   '#020202',
  replayWickUpColor:     '#030303',
  replayDownColor:       '#040404',
  replayBorderDownColor: '#050505',
  replayWickDownColor:   '#060606',
};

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
 * UX-5A implements one category. A disabled or empty tab for a later phase would
 * be a control that cannot act — a promise rendered as a feature — so the
 * navigation carries exactly what exists today and grows when a phase ships.
 */
describe('ReplayChartSettingsModal — categories', () => {
  it('presents exactly one category', async () => {
    const { container } = await render();
    expect(tabs(container)).toHaveLength(1);
  });

  it('names it Symbol', async () => {
    const { container } = await render();
    expect(tabs(container)[0].textContent?.trim()).toBe('Symbol');
  });

  it('selects it', async () => {
    const { container } = await render();
    expect(tabs(container)[0].getAttribute('aria-selected')).toBe('true');
  });

  it('gives it a panel it actually controls', async () => {
    const { container } = await render();
    const controls = tabs(container)[0].getAttribute('aria-controls')!;
    const panel = container.querySelector(`#${controls}`)!;
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.querySelectorAll('input[type="color"]')).toHaveLength(6);
  });

  it.each(['Canvas', 'Scales', 'Status line', 'Trading', 'Replay', 'Timezone', 'Templates'])(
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
