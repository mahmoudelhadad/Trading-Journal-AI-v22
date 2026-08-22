// @vitest-environment jsdom
/**
 * components/replay/ReplayScaleSettingsMenu.test.tsx
 *
 * Replay UX Refresh UX-5B — the Quick Menu's rows, in isolation.
 *
 * WHAT THIS PROVES: that the menu offers exactly the controls that have real
 * behaviour and NOT ONE of the reference rows that do not, that each row edits
 * the correct single field, that the four modes are mutually exclusive, that
 * Auto is an action which persists nothing, and that at most one flyout can be
 * open with a working keyboard path in and out of it.
 *
 * WHAT IT DELIBERATELY DOES NOT PROVE: the corner, the popover placement or the
 * dismissal contract — those belong to `ReplaySettings` and are unchanged by
 * this phase, so they are still asserted there.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReplayScaleSettingsMenu, REPLAY_QUICK_MENU_INLINE_PADDING_PX,
} from './ReplayScaleSettingsMenu.js';
import { REPLAY_SCALE_DEFAULTS, type ReplayScaleSettingKey } from '@calculations/replayScaleDisplay.js';
import type { AppSettings } from '@hooks/useSettings.js';

const roots: Array<{ root: Root; container: HTMLElement }> = [];

const STORED: Pick<AppSettings, ReplayScaleSettingKey> = { ...REPLAY_SCALE_DEFAULTS };

async function render(overrides: Partial<React.ComponentProps<typeof ReplayScaleSettingsMenu>> = {}) {
  const onUpdateSettings = vi.fn();
  const onAutoScale = vi.fn();
  const onOpenFullSettings = vi.fn();
  const props = { settings: STORED, onUpdateSettings, onAutoScale, onOpenFullSettings, ...overrides };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplayScaleSettingsMenu {...props} />); });
  return {
    container, onUpdateSettings, onAutoScale, onOpenFullSettings,
    rerender: async (next: Partial<React.ComponentProps<typeof ReplayScaleSettingsMenu>> = {}) => {
      await act(async () => { root.render(<ReplayScaleSettingsMenu {...{ ...props, ...next }} />); });
    },
  };
}

/**
 * A row's NAME, with the decorations stripped.
 *
 * The check column and the chevron are `aria-hidden` glyphs inside the button,
 * so `textContent` reads "✓Regular". Removing them here is what keeps every
 * assertion below about the control's name rather than about its current state.
 */
const itemText = (element: Element) =>
  (element.textContent ?? '').replace(/[✓›]/g, '').trim();
const rowByText = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll<HTMLButtonElement>('button')).find((button) => itemText(button) === text);
const modeRow = (c: HTMLElement, key: string) =>
  c.querySelector<HTMLButtonElement>(`[data-replay-menu-mode="${key}"]`)!;
const keyRow = (c: HTMLElement, key: string) =>
  c.querySelector<HTMLButtonElement>(`[data-replay-menu-key="${key}"]`)!;
const parentRow = (c: HTMLElement, id: string) =>
  c.querySelector<HTMLButtonElement>(`[data-replay-submenu-parent="${id}"]`)!;
const flyouts = (c: HTMLElement) =>
  Array.from(c.querySelectorAll<HTMLElement>('[data-replay-scale-menu-flyout]'));

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
}
async function pressOn(element: Element, key: string) {
  await act(async () => {
    (element as HTMLElement).focus();
    element.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
  });
  // The flyout focuses its first row on the next frame; drain it.
  await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(null))); });
}

beforeEach(() => {
  // jsdom implements rAF, but the callback must run for the focus assertions.
  vi.restoreAllMocks();
});

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
  }
  document.body.innerHTML = '';
});

describe('ReplayScaleSettingsMenu — the root menu', () => {
  it.each([
    'Auto (fits data to screen)', 'Invert scale',
    'Regular', 'Percent', 'Indexed to 100', 'Logarithmic',
    'Labels', 'Lines', 'More settings…',
  ])('offers %s', async (text) => {
    const { container } = await render();
    expect(rowByText(container, text) ?? container.textContent?.includes(text)).toBeTruthy();
  });

  it('presents them in the frozen order', async () => {
    const { container } = await render();
    expect(Array.from(container.querySelectorAll('[data-replay-menu-item]')).map(itemText))
      .toEqual([
        'Auto (fits data to screen)', 'Invert scale',
        'Regular', 'Percent', 'Indexed to 100', 'Logarithmic',
        'Labels', 'Lines', 'More settings…',
      ]);
  });
});

/**
 * THE SUPERSESSION, STATED AS A TEST. UX-4 put six colour swatches behind the
 * gear; the gear now opens a price-scale menu and the colours live in Full
 * Settings. This is what stops them creeping back in.
 */
describe('ReplayScaleSettingsMenu — no candle appearance here', () => {
  it('renders no colour input', async () => {
    const { container } = await render();
    expect(container.querySelectorAll('input[type="color"]')).toHaveLength(0);
  });

  it.each(['Bullish body', 'Bullish border', 'Bullish wick',
    'Bearish body', 'Bearish border', 'Bearish wick', 'Reset candle colours'])(
    'does not offer %s', async (text) => {
      const { container } = await render();
      expect(container.textContent).not.toContain(text);
    });
});

/**
 * THE NO-FAKE-CONTROL CONTRACT. Every one of these is in the reference menu and
 * has no truthful implementation in this application today, so it must be absent
 * rather than present-and-disabled.
 */
describe('ReplayScaleSettingsMenu — deferred reference rows are absent', () => {
  it.each([
    'Lock price to bar ratio', 'Scale price chart only', 'Move scale',
    'Symbol name label', 'Previous day close', 'High and low',
    'Indicators', 'Countdown', 'Plus button',
  ])('does not render %s', async (text) => {
    const { container } = await render();
    expect(container.textContent).not.toContain(text);
  });

  it('renders no disabled row', async () => {
    const { container } = await render();
    expect(container.querySelectorAll('[disabled]')).toHaveLength(0);
  });
});

describe('ReplayScaleSettingsMenu — scale modes', () => {
  it('marks the stored mode as the checked radio', async () => {
    const { container } = await render({
      settings: { ...STORED, replayPriceScaleMode: 'logarithmic' },
    });
    expect(modeRow(container, 'logarithmic').getAttribute('aria-checked')).toBe('true');
  });

  it('leaves exactly one mode checked', async () => {
    const { container } = await render({
      settings: { ...STORED, replayPriceScaleMode: 'percentage' },
    });
    const checked = Array.from(container.querySelectorAll('[role="menuitemradio"]'))
      .filter((row) => row.getAttribute('aria-checked') === 'true');
    expect(checked).toHaveLength(1);
    expect(checked[0].getAttribute('data-replay-menu-mode')).toBe('percentage');
  });

  it('falls back to Regular when the stored mode is malformed', async () => {
    const { container } = await render({
      settings: { ...STORED, replayPriceScaleMode: 'sideways' as never },
    });
    expect(modeRow(container, 'normal').getAttribute('aria-checked')).toBe('true');
  });

  it.each(['normal', 'percentage', 'indexedTo100', 'logarithmic'])(
    'writes only replayPriceScaleMode when %s is chosen', async (key) => {
      const { container, onUpdateSettings } = await render();
      await click(modeRow(container, key));
      expect(onUpdateSettings).toHaveBeenCalledTimes(1);
      expect(onUpdateSettings).toHaveBeenCalledWith({ replayPriceScaleMode: key });
    });
});

describe('ReplayScaleSettingsMenu — Invert scale', () => {
  it('is unchecked by default', async () => {
    const { container } = await render();
    expect(keyRow(container, 'replayInvertScale').getAttribute('aria-checked')).toBe('false');
  });

  it('turns on with one key', async () => {
    const { container, onUpdateSettings } = await render();
    await click(keyRow(container, 'replayInvertScale'));
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayInvertScale: true });
  });

  it('turns off again from a stored true', async () => {
    const { container, onUpdateSettings } = await render({
      settings: { ...STORED, replayInvertScale: true },
    });
    expect(keyRow(container, 'replayInvertScale').getAttribute('aria-checked')).toBe('true');
    await click(keyRow(container, 'replayInvertScale'));
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayInvertScale: false });
  });
});

/**
 * AUTO IS A COMMAND. The library turns auto-scaling off by itself when the user
 * drags the axis and publishes no event about it, so a stored boolean would go
 * stale and this row would become a no-op patch. It must persist nothing.
 */
describe('ReplayScaleSettingsMenu — Auto', () => {
  it('invokes the action', async () => {
    const { container, onAutoScale } = await render();
    await click(rowByText(container, 'Auto (fits data to screen)')!);
    expect(onAutoScale).toHaveBeenCalledTimes(1);
  });

  it('writes no setting', async () => {
    const { container, onUpdateSettings } = await render();
    await click(rowByText(container, 'Auto (fits data to screen)')!);
    expect(onUpdateSettings).not.toHaveBeenCalled();
  });

  it('carries no checked state', async () => {
    const { container } = await render();
    const auto = container.querySelector('[data-replay-menu-action="auto"]')!;
    expect(auto.getAttribute('role')).toBe('menuitem');
    expect(auto.hasAttribute('aria-checked')).toBe(false);
  });
});

describe('ReplayScaleSettingsMenu — More settings…', () => {
  it('asks the page to escalate', async () => {
    const { container, onOpenFullSettings } = await render();
    await click(rowByText(container, 'More settings…')!);
    expect(onOpenFullSettings).toHaveBeenCalledTimes(1);
  });

  it('writes no setting', async () => {
    const { container, onUpdateSettings } = await render();
    await click(rowByText(container, 'More settings…')!);
    expect(onUpdateSettings).not.toHaveBeenCalled();
  });
});

describe('ReplayScaleSettingsMenu — submenus', () => {
  it('opens none by default', async () => {
    const { container } = await render();
    expect(flyouts(container)).toHaveLength(0);
  });

  it('reports both parents collapsed while closed', async () => {
    const { container } = await render();
    expect(parentRow(container, 'labels').getAttribute('aria-expanded')).toBe('false');
    expect(parentRow(container, 'lines').getAttribute('aria-expanded')).toBe('false');
  });

  it('declares each parent as a submenu opener', async () => {
    const { container } = await render();
    expect(parentRow(container, 'labels').getAttribute('aria-haspopup')).toBe('menu');
    expect(parentRow(container, 'lines').getAttribute('aria-haspopup')).toBe('menu');
  });

  it('opens Labels from a click', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(flyouts(container)).toHaveLength(1);
    expect(flyouts(container)[0].getAttribute('data-replay-scale-menu-flyout')).toBe('labels');
  });

  /* The exact contents of each flyout are pinned by the final-flyout suites. */
  it('holds only checkbox rows', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    const rows = Array.from(flyouts(container)[0].querySelectorAll('[data-replay-menu-item]'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.getAttribute('role')).toBe('menuitemcheckbox');
  });

  /* One value, so two flyouts at once is unrepresentable rather than avoided. */
  it('replaces Labels with Lines instead of showing both', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    await click(parentRow(container, 'lines'));
    expect(flyouts(container)).toHaveLength(1);
    expect(flyouts(container)[0].getAttribute('data-replay-scale-menu-flyout')).toBe('lines');
  });

  it('closes an open submenu from its own parent row', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    await click(parentRow(container, 'labels'));
    expect(flyouts(container)).toHaveLength(0);
  });

  it('opens leftward from the row rather than from a measured axis', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(flyouts(container)[0].style.right).toBe('100%');
  });

  it('is a real nested menu', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(flyouts(container)[0].getAttribute('role')).toBe('menu');
    expect(parentRow(container, 'labels').getAttribute('aria-expanded')).toBe('true');
  });
});

describe('ReplayScaleSettingsMenu — submenu controls', () => {
  it.each([
    ['replayLastValueVisible', 'labels'],
    ['replayAlignLabels', 'labels'],
    ['replayPriceLineVisible', 'lines'],
  ])('%s writes only its own key', async (key, parent) => {
    const { container, onUpdateSettings } = await render();
    await click(parentRow(container, parent));
    await click(keyRow(container, key));
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({ [key]: false });
  });

  it.each(['replayLastValueVisible', 'replayAlignLabels'])(
    'shows %s checked by default', async (key) => {
      const { container } = await render();
      await click(parentRow(container, 'labels'));
      expect(keyRow(container, key).getAttribute('aria-checked')).toBe('true');
    });

  it('turns a stored-off control back on', async () => {
    const { container, onUpdateSettings } = await render({
      settings: { ...STORED, replayPriceLineVisible: false },
    });
    await click(parentRow(container, 'lines'));
    expect(keyRow(container, 'replayPriceLineVisible').getAttribute('aria-checked')).toBe('false');
    await click(keyRow(container, 'replayPriceLineVisible'));
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayPriceLineVisible: true });
  });

  /* The label and the line are separate options and must never move together. */
  it('leaves the price line untouched when the last-value label is toggled', async () => {
    const { container, onUpdateSettings } = await render();
    await click(parentRow(container, 'labels'));
    await click(keyRow(container, 'replayLastValueVisible'));
    expect(Object.keys(onUpdateSettings.mock.calls[0][0])).toEqual(['replayLastValueVisible']);
  });
});

describe('ReplayScaleSettingsMenu — keyboard', () => {
  it('opens a submenu on ArrowRight', async () => {
    const { container } = await render();
    await pressOn(parentRow(container, 'labels'), 'ArrowRight');
    expect(flyouts(container)).toHaveLength(1);
  });

  it('moves focus onto the first row of the submenu when it opens', async () => {
    const { container } = await render();
    await pressOn(parentRow(container, 'labels'), 'ArrowRight');
    expect(document.activeElement).toBe(keyRow(container, 'replaySymbolNameLabelVisible'));
  });

  it('closes the submenu on ArrowLeft', async () => {
    const { container } = await render();
    await pressOn(parentRow(container, 'labels'), 'ArrowRight');
    await pressOn(keyRow(container, 'replaySymbolNameLabelVisible'), 'ArrowLeft');
    expect(flyouts(container)).toHaveLength(0);
  });

  it('returns focus to the parent row on ArrowLeft', async () => {
    const { container } = await render();
    await pressOn(parentRow(container, 'labels'), 'ArrowRight');
    await pressOn(keyRow(container, 'replaySymbolNameLabelVisible'), 'ArrowLeft');
    expect(document.activeElement).toBe(parentRow(container, 'labels'));
  });

  it('walks the root menu with ArrowDown', async () => {
    const { container } = await render();
    const auto = container.querySelector<HTMLElement>('[data-replay-menu-action="auto"]')!;
    await pressOn(auto, 'ArrowDown');
    expect(document.activeElement).toBe(keyRow(container, 'replayInvertScale'));
  });

  it('walks backwards with ArrowUp, wrapping to the last row', async () => {
    const { container } = await render();
    const auto = container.querySelector<HTMLElement>('[data-replay-menu-action="auto"]')!;
    await pressOn(auto, 'ArrowUp');
    expect(document.activeElement)
      .toBe(container.querySelector('[data-replay-menu-action="more-settings"]'));
  });

  /*
   * ESCAPE IS NOT HANDLED HERE, ON PURPOSE. `ReplaySettings` owns one
   * document-level Escape listener that closes the whole surface and returns
   * focus to the gear, and the accepted contract is that ONE Escape closes
   * settings however deep the user is. A handler here would cost an extra press.
   */
  it('leaves Escape entirely to the surface that owns dismissal', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    await pressOn(keyRow(container, 'replaySymbolNameLabelVisible'), 'Escape');
    expect(flyouts(container)).toHaveLength(1);      // this component closed nothing
  });
});

/**
 * THE FLYOUT CLEARS THE MENU.
 *
 * The flyout hangs off a row that sits INSIDE the menu's horizontal padding, so
 * `right: 100%` alone lands it on top of the menu's own left edge. This pins the
 * offset to the published padding rather than to a number someone typed, and it
 * is the assertion that would have caught the overlap found in the browser.
 *
 * It also pins the direction of the dependency: the constant lives in this
 * module and `ReplaySettings` imports it, never the other way round — a cycle
 * would leave whichever module evaluated second reading the other's constant in
 * its temporal dead zone.
 */
describe('ReplayScaleSettingsMenu — flyout clearance', () => {
  it('offsets by the menu padding plus a clearance, not by a bare gap', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    const flyout = flyouts(container)[0];
    expect(flyout.style.right).toBe('100%');
    expect(flyout.style.marginRight)
      .toBe(`${REPLAY_QUICK_MENU_INLINE_PADDING_PX + 6}px`);
  });

  it('clears the padding by strictly more than the padding itself', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(Number.parseFloat(flyouts(container)[0].style.marginRight))
      .toBeGreaterThan(REPLAY_QUICK_MENU_INLINE_PADDING_PX);
  });
});

/**
 * Replay UX Refresh UX-5B targeted completion — the FINAL flyout contents.
 *
 * Three rows joined the two flyouts: the symbol name label, the high/low labels
 * and the high/low lines. Each has a real field behind it that reaches the chart.
 * The previous-day-close pair did NOT join them, because defining "previous day"
 * for a futures contract needs a trading-session calendar this application does
 * not have — so those rows stay absent rather than present and wrong.
 */
describe('ReplayScaleSettingsMenu — final Labels flyout', () => {
  it('holds exactly the four real Labels controls, in order', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(Array.from(flyouts(container)[0].querySelectorAll('[data-replay-menu-item]')).map(itemText))
      .toEqual([
        'Symbol name label',
        'Symbol last price label',
        'High and low price labels',
        'No overlapping labels',
      ]);
  });

  it('shows the symbol name label off by default', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(keyRow(container, 'replaySymbolNameLabelVisible').getAttribute('aria-checked')).toBe('false');
  });

  it('shows the high/low labels off by default', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(keyRow(container, 'replayHighLowLabelsVisible').getAttribute('aria-checked')).toBe('false');
  });

  it('turns the symbol name label on with exactly one key', async () => {
    const { container, onUpdateSettings } = await render();
    await click(parentRow(container, 'labels'));
    await click(keyRow(container, 'replaySymbolNameLabelVisible'));
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replaySymbolNameLabelVisible: true });
  });

  it('turns the high/low labels on with exactly one key', async () => {
    const { container, onUpdateSettings } = await render();
    await click(parentRow(container, 'labels'));
    await click(keyRow(container, 'replayHighLowLabelsVisible'));
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayHighLowLabelsVisible: true });
  });

  it('turns a stored-on symbol name label back off', async () => {
    const { container, onUpdateSettings } = await render({
      settings: { ...STORED, replaySymbolNameLabelVisible: true },
    });
    await click(parentRow(container, 'labels'));
    expect(keyRow(container, 'replaySymbolNameLabelVisible').getAttribute('aria-checked')).toBe('true');
    await click(keyRow(container, 'replaySymbolNameLabelVisible'));
    expect(onUpdateSettings).toHaveBeenCalledWith({ replaySymbolNameLabelVisible: false });
  });

  /* The symbol name and the last price are two labels, never one control. */
  it('leaves the last price label untouched when the symbol name is toggled', async () => {
    const { container, onUpdateSettings } = await render();
    await click(parentRow(container, 'labels'));
    await click(keyRow(container, 'replaySymbolNameLabelVisible'));
    expect(Object.keys(onUpdateSettings.mock.calls[0][0])).toEqual(['replaySymbolNameLabelVisible']);
  });
});

describe('ReplayScaleSettingsMenu — final Lines flyout', () => {
  it('holds exactly the two real Lines controls, in order', async () => {
    const { container } = await render();
    await click(parentRow(container, 'lines'));
    expect(Array.from(flyouts(container)[0].querySelectorAll('[data-replay-menu-item]')).map(itemText))
      .toEqual(['Price line', 'High and low price lines']);
  });

  it('shows the high/low lines off by default', async () => {
    const { container } = await render();
    await click(parentRow(container, 'lines'));
    expect(keyRow(container, 'replayHighLowLinesVisible').getAttribute('aria-checked')).toBe('false');
  });

  it('turns the high/low lines on with exactly one key', async () => {
    const { container, onUpdateSettings } = await render();
    await click(parentRow(container, 'lines'));
    await click(keyRow(container, 'replayHighLowLinesVisible'));
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayHighLowLinesVisible: true });
  });

  /* Lines and labels are two settings over one pair of primitives. */
  it('never sends the label key alongside the line key', async () => {
    const { container, onUpdateSettings } = await render();
    await click(parentRow(container, 'lines'));
    await click(keyRow(container, 'replayHighLowLinesVisible'));
    expect(Object.keys(onUpdateSettings.mock.calls[0][0])).toEqual(['replayHighLowLinesVisible']);
  });
});

describe('ReplayScaleSettingsMenu — previous day close stays absent', () => {
  it.each(['labels', 'lines'])('renders no previous-day-close row in %s', async (parent) => {
    const { container } = await render();
    await click(parentRow(container, parent));
    expect(flyouts(container)[0].textContent).not.toContain('Previous day close');
    expect(flyouts(container)[0].textContent).not.toContain('previous day');
  });

  it.each(['labels', 'lines'])('renders no disabled row in %s', async (parent) => {
    const { container } = await render();
    await click(parentRow(container, parent));
    expect(flyouts(container)[0].querySelectorAll('[disabled]')).toHaveLength(0);
  });

  it('renders no indicator or countdown row in Labels', async () => {
    const { container } = await render();
    await click(parentRow(container, 'labels'));
    expect(flyouts(container)[0].textContent).not.toContain('Indicator');
    expect(flyouts(container)[0].textContent).not.toContain('Countdown');
  });
});
