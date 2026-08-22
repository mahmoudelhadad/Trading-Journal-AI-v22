// @vitest-environment jsdom
/**
 * components/replay/ReplaySettings.test.tsx
 *
 * Replay UX Refresh UX-4 — the Chart Settings gear and Quick Settings popover.
 *
 * WHAT THIS PROVES: the surface's own contract — that it opens and closes on the
 * established Replay terms, that each of the six controls names and edits the
 * correct semantic property, that an edit leaves through the settings authority
 * carrying EXACTLY ONE key, and that Reset is scoped to the six colours.
 *
 * WHAT IT DELIBERATELY DOES NOT PROVE: anything about the operating system's
 * colour picker. `<input type="color">` is the platform's control; testing its
 * internals would be testing the browser. What is asserted is the value it
 * carries and the change it reports.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplaySettings } from './ReplaySettings.js';
import { REPLAY_CANDLE_DEFAULTS, type ReplayCandleColorKey } from '@calculations/replayAppearance.js';
import { REPLAY_TIME_SCALE_RESERVE_PX } from '@calculations/replayWorkspace.js';
import { REPLAY_ICON_BUTTON_SIZE_PX } from './ReplayControls.js';
import type { AppSettings } from '@hooks/useSettings.js';

const roots: Array<{ root: Root; container: HTMLElement }> = [];

/**
 * SIX DISTINCT stored colours, none of them a default. A shared value would let
 * a control read the wrong field and still pass every assertion below.
 */
const STORED: Pick<AppSettings, ReplayCandleColorKey> = {
  replayUpColor:         '#010101',
  replayBorderUpColor:   '#020202',
  replayWickUpColor:     '#030303',
  replayDownColor:       '#040404',
  replayBorderDownColor: '#050505',
  replayWickDownColor:   '#060606',
};

/** Label -> the settings key it must own, and the value it must display. */
const CONTROL_CONTRACT: ReadonlyArray<[string, ReplayCandleColorKey]> = [
  ['Bullish body',   'replayUpColor'],
  ['Bullish border', 'replayBorderUpColor'],
  ['Bullish wick',   'replayWickUpColor'],
  ['Bearish body',   'replayDownColor'],
  ['Bearish border', 'replayBorderDownColor'],
  ['Bearish wick',   'replayWickDownColor'],
];

async function render(overrides: Partial<React.ComponentProps<typeof ReplaySettings>> = {}) {
  const onOpenChange = vi.fn();
  const onUpdateSettings = vi.fn();
  // UX-5A — the escalation handler. Supplied by the page in production; a spy
  // here, because what this surface owes the contract is that it ASKS, not that
  // it performs the transition (the page owns both surfaces, so it owns the
  // swap — see `ReplaySettingsProps.onOpenFullSettings`).
  const onOpenFullSettings = vi.fn();
  const props = {
    open: false, onOpenChange, settings: STORED, onUpdateSettings, rightScaleWidthPx: 0,
    onOpenFullSettings,
    ...overrides,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplaySettings {...props} />); });
  return {
    container, onOpenChange, onUpdateSettings, onOpenFullSettings,
    rerender: async (next: Partial<React.ComponentProps<typeof ReplaySettings>> = {}) => {
      await act(async () => { root.render(<ReplaySettings {...{ ...props, ...next }} />); });
    },
  };
}

const gear = (c: HTMLElement) =>
  c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
const popover = (c: HTMLElement) =>
  c.querySelector<HTMLElement>('[data-replay-chart-settings-popover]');
const swatches = (c: HTMLElement) =>
  Array.from(c.querySelectorAll<HTMLInputElement>('input[type="color"]'));
const resetButton = (c: HTMLElement) =>
  Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Reset candle colours');

/** The accessible name of a control, taken from its own associated <label>. */
const labelTextFor = (c: HTMLElement, input: HTMLInputElement) =>
  c.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`)?.textContent?.trim();

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
}
async function pressEscape() {
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
}
async function pointerDownOn(target: EventTarget) {
  await act(async () => {
    target.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  });
}
async function setColor(input: HTMLInputElement, value: string) {
  await act(async () => {
    // React tracks the last value it wrote; bypassing the tracker is what makes
    // a programmatic value change fire onChange, exactly as a user edit does.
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

describe('ReplaySettings — the gear', () => {
  it('carries "Chart settings" as its accessible name', async () => {
    const { container } = await render();
    expect(gear(container)).not.toBeNull();
  });

  it('carries the same string as its hover tooltip', async () => {
    const { container } = await render();
    expect(gear(container).getAttribute('title')).toBe('Chart settings');
  });

  it('shows an icon rather than a text face', async () => {
    const { container } = await render();
    expect(gear(container).textContent?.trim()).toBe('');
    expect(gear(container).querySelector('svg')).not.toBeNull();
  });

  it('renders no popover while closed', async () => {
    const { container } = await render();
    expect(popover(container)).toBeNull();
  });

  it('reports a collapsed disclosure while closed', async () => {
    const { container } = await render();
    expect(gear(container).getAttribute('aria-expanded')).toBe('false');
  });

  it('reports an expanded disclosure while open', async () => {
    const { container } = await render({ open: true });
    expect(gear(container).getAttribute('aria-expanded')).toBe('true');
  });

  it('requests opening when clicked while closed', async () => {
    const { container, onOpenChange } = await render();
    await click(gear(container));
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it('requests closing when clicked while open', async () => {
    const { container, onOpenChange } = await render({ open: true });
    await click(gear(container));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  /*
   * The open state is the PAGE's. This component renders what it is told and
   * never flips itself, which is what lets the Focus Escape handler defer to it.
   */
  it('stays closed when its own click is not honoured by the owner', async () => {
    const { container } = await render();
    await click(gear(container));
    expect(popover(container)).toBeNull();
  });
});

/**
 * UX-4R — THE SCALE CORNER.
 *
 * UX-4 put the gear at the top-right of the PLOT, inset from the widget edge by
 * the price-scale width. Manual acceptance rejected it: chart-level actions do
 * not belong on the candles. The final home is the cell where the right price
 * scale meets the bottom time scale, and these assertions pin BOTH of its
 * dimensions to the authorities that measure them — never to a literal.
 */
describe('ReplaySettings — scale-corner placement', () => {
  const corner = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-replay-chart-settings]')!;

  /* The corner cell is pinned to the widget corner itself: no insets at all. */
  it('sits in the bottom-right corner of the chart widget', async () => {
    const { container } = await render({ rightScaleWidthPx: 64 });
    expect(corner(container).style.right).toBe('0px');
    expect(corner(container).style.bottom).toBe('0px');
  });

  /* The old plot placement must not survive anywhere in the style. */
  it('no longer claims a top-of-plot position', async () => {
    const { container } = await render({ rightScaleWidthPx: 64 });
    expect(corner(container).style.top).toBe('');
  });

  /*
   * HORIZONTAL AUTHORITY. The published price-scale width IS the corner width,
   * so a widening axis widens the cell rather than pushing a floating control.
   */
  it('takes its width from the published price-scale width', async () => {
    const { container } = await render({ rightScaleWidthPx: 64 });
    expect(corner(container).style.width).toBe('64px');
  });

  it('follows the scale when the axis re-measures', async () => {
    const view = await render({ rightScaleWidthPx: 64 });
    await view.rerender({ rightScaleWidthPx: 90 });
    expect(corner(view.container).style.width).toBe('90px');
  });

  /*
   * THE FLOOR. A hidden or very narrow axis reports less than the control needs.
   * The floor is the control's OWN size, taken from `ReplayControls` — it is not
   * a guessed price-scale width, and asserting it against the exported constant
   * is what stops it from becoming one.
   */
  it('never collapses below the control it holds', async () => {
    const { container } = await render({ rightScaleWidthPx: 0 });
    expect(corner(container).style.width).toBe(`${REPLAY_ICON_BUTTON_SIZE_PX}px`);
  });

  it('prefers the reported width once it exceeds that floor', async () => {
    const { container } = await render({ rightScaleWidthPx: REPLAY_ICON_BUTTON_SIZE_PX + 1 });
    expect(corner(container).style.width).toBe(`${REPLAY_ICON_BUTTON_SIZE_PX + 1}px`);
  });

  /*
   * VERTICAL AUTHORITY. The accepted time-scale reserve, reused rather than
   * restated, so the corner and the floating transport can never disagree about
   * where the axis strip begins.
   */
  it('takes its height from the shared time-scale reserve', async () => {
    const { container } = await render({ rightScaleWidthPx: 64 });
    expect(corner(container).style.height).toBe(`${REPLAY_TIME_SCALE_RESERVE_PX}px`);
  });

  it('centres the gear inside the cell', async () => {
    const { container } = await render({ rightScaleWidthPx: 64 });
    expect(corner(container).style.display).toBe('flex');
    expect(corner(container).style.alignItems).toBe('center');
    expect(corner(container).style.justifyContent).toBe('center');
  });

  /*
   * From a BOTTOM corner the only direction with room is UP and LEFT. Opening
   * downward would put the surface in the time axis and off the viewport.
   */
  it('opens the popover upward from the corner', async () => {
    const { container } = await render({ open: true, rightScaleWidthPx: 64 });
    expect(popover(container)!.style.bottom).toBe('100%');
    expect(popover(container)!.style.top).toBe('');
  });

  /*
   * UX-4R Edge correction — THE PRICE SCALE IS INSIDE THE WIDGET EDGE.
   *
   * `right: 0` put the surface on the chart's outer edge, which is the outside
   * of the price scale, so with a real loaded axis it covered the price labels.
   * The inset is the measured scale width plus the gap, so the surface stops
   * immediately left of the axis and opens across the plot.
   */
  it('stops immediately left of the measured price scale', async () => {
    const { container } = await render({ open: true, rightScaleWidthPx: 64 });
    expect(popover(container)!.style.right).toBe('68px');       // 64 scale + 4 gap
  });

  it('repositions the popover when the axis re-measures', async () => {
    const view = await render({ open: true, rightScaleWidthPx: 64 });
    await view.rerender({ rightScaleWidthPx: 96 });
    expect(popover(view.container)!.style.right).toBe('100px');  // 96 scale + 4 gap
  });

  /* A hidden scale reports 0: the inset collapses to the plain gap, not to 0. */
  it('collapses to the plain gap when the scale is hidden', async () => {
    const { container } = await render({ open: true, rightScaleWidthPx: 0 });
    expect(popover(container)!.style.right).toBe('4px');
  });

  /*
   * The two consumers of ONE number, asserted together: the corner is sized by
   * the scale width, and the popover is inset by it. They must move as a pair,
   * because they are the same boundary seen from each side.
   */
  it('sizes the corner and insets the popover from the same width', async () => {
    const { container } = await render({ open: true, rightScaleWidthPx: 72 });
    expect(corner(container).style.width).toBe('72px');
    expect(popover(container)!.style.right).toBe('76px');
  });

  /* The gear itself did not move: the cell is still pinned to the widget corner. */
  it('leaves the gear in the corner cell', async () => {
    const { container } = await render({ open: true, rightScaleWidthPx: 72 });
    expect(corner(container).style.right).toBe('0px');
    expect(corner(container).style.bottom).toBe('0px');
    expect(corner(container).style.top).toBe('');
  });
});

describe('ReplaySettings — the six controls', () => {
  it('renders exactly six colour controls', async () => {
    const { container } = await render({ open: true });
    expect(swatches(container)).toHaveLength(6);
  });

  it('presents them in the frozen bullish-then-bearish order', async () => {
    const { container } = await render({ open: true });
    expect(swatches(container).map((input) => labelTextFor(container, input)))
      .toEqual(CONTROL_CONTRACT.map(([label]) => label));
  });

  it.each(CONTROL_CONTRACT)('gives "%s" a real associated label', async (label, key) => {
    const { container } = await render({ open: true });
    const input = container.querySelector<HTMLInputElement>(`#replay-settings-${key}`)!;
    expect(labelTextFor(container, input)).toBe(label);
  });

  it.each(CONTROL_CONTRACT)('shows "%s" the value stored under its own key', async (_label, key) => {
    const { container } = await render({ open: true });
    const input = container.querySelector<HTMLInputElement>(`#replay-settings-${key}`)!;
    expect(input.value).toBe(STORED[key].toLowerCase());
  });

  /*
   * A malformed persisted value resolves to its released default HERE too, so
   * the swatch and the chart never show the user different colours.
   */
  it('displays the released default for a malformed stored colour', async () => {
    const { container } = await render({
      open: true, settings: { ...STORED, replayUpColor: 'not-a-colour' },
    });
    expect(container.querySelector<HTMLInputElement>('#replay-settings-replayUpColor')!.value)
      .toBe(REPLAY_CANDLE_DEFAULTS.replayUpColor.toLowerCase());
  });

  it('reflects a changed setting on the next render', async () => {
    const view = await render({ open: true });
    await view.rerender({ settings: { ...STORED, replayUpColor: '#ABCDEF' } });
    expect(view.container.querySelector<HTMLInputElement>('#replay-settings-replayUpColor')!.value)
      .toBe('#abcdef');
  });
});

describe('ReplaySettings — one patch key per edit', () => {
  it.each(CONTROL_CONTRACT)('editing "%s" patches only its own key', async (_label, key) => {
    const { container, onUpdateSettings } = await render({ open: true });
    await setColor(container.querySelector<HTMLInputElement>(`#replay-settings-${key}`)!, '#0a0b0c');
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({ [key]: '#0a0b0c' });
  });

  /*
   * The guarantee that makes flat fields worth having: a colour edit can never
   * carry — and therefore never clobber — an unrelated setting.
   */
  it('never sends a second key alongside a colour', async () => {
    const { container, onUpdateSettings } = await render({ open: true });
    await setColor(container.querySelector<HTMLInputElement>('#replay-settings-replayUpColor')!, '#0a0b0c');
    expect(Object.keys(onUpdateSettings.mock.calls[0][0])).toEqual(['replayUpColor']);
  });
});

describe('ReplaySettings — scoped reset', () => {
  it('offers a reset inside the popover', async () => {
    const { container } = await render({ open: true });
    expect(resetButton(container)).toBeDefined();
  });

  it('sends exactly the six released defaults', async () => {
    const { container, onUpdateSettings } = await render({ open: true });
    await click(resetButton(container)!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ ...REPLAY_CANDLE_DEFAULTS });
  });

  /*
   * SCOPED, not global. `resetSettings()` would also clear currency and default
   * risk %; this control must never reach beyond the chart it belongs to.
   */
  it('touches no key outside the six', async () => {
    const { container, onUpdateSettings } = await render({ open: true });
    await click(resetButton(container)!);
    expect(Object.keys(onUpdateSettings.mock.calls[0][0]).sort())
      .toEqual(Object.keys(REPLAY_CANDLE_DEFAULTS).sort());
  });
});

describe('ReplaySettings — dismissal', () => {
  it('closes on Escape', async () => {
    const { onOpenChange } = await render({ open: true });
    await pressEscape();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('returns focus to the gear after Escape', async () => {
    const { container } = await render({ open: true });
    await pressEscape();
    expect(document.activeElement).toBe(gear(container));
  });

  it('closes on an outside pointer press', async () => {
    const { onOpenChange } = await render({ open: true });
    await pointerDownOn(document.body);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('closes on scroll', async () => {
    const { onOpenChange } = await render({ open: true });
    await act(async () => { window.dispatchEvent(new window.Event('scroll')); });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  /* Interacting with the surface must never be mistaken for leaving it. */
  it('stays open when the popover itself is pressed', async () => {
    const { container, onOpenChange } = await render({ open: true });
    await pointerDownOn(popover(container)!);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('stays open when a colour swatch is pressed', async () => {
    const { container, onOpenChange } = await render({ open: true });
    await pointerDownOn(swatches(container)[0]);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('leaves the gear press to the gear, closing it exactly once', async () => {
    const { container, onOpenChange } = await render({ open: true });
    await pointerDownOn(gear(container));
    await click(gear(container));
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  /* No listener may survive a close, or a later Escape would close nothing twice. */
  it('listens for nothing while closed', async () => {
    const { onOpenChange } = await render({ open: false });
    await pressEscape();
    await pointerDownOn(document.body);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

/**
 * Replay UX Refresh UX-5A — the ONE way out of this popover.
 *
 * What this surface owes the contract is that it ASKS to escalate. Closing this
 * popover and opening the dialog is one transition between two mutually
 * exclusive surfaces, and the page owns both, so the page performs it — which is
 * exactly why this row must not also call `onOpenChange` or write a setting.
 */
describe('ReplaySettings — More settings…', () => {
  const moreSettings = (c: HTMLElement) =>
    Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'More settings…');

  it('offers the row inside the open popover', async () => {
    const { container } = await render({ open: true });
    expect(moreSettings(container)).toBeDefined();
  });

  it('lives in the popover, not on the corner', async () => {
    const { container } = await render({ open: true });
    expect(popover(container)!.contains(moreSettings(container)!)).toBe(true);
  });

  it('renders nothing while the popover is closed', async () => {
    const { container } = await render({ open: false });
    expect(moreSettings(container)).toBeUndefined();
  });

  /* The escalation is last: the six colours stay this surface's fast path. */
  it('comes after Reset candle colours', async () => {
    const { container } = await render({ open: true });
    const order = Array.from(popover(container)!.querySelectorAll('button'))
      .map((b) => b.textContent?.trim());
    expect(order.indexOf('More settings…')).toBe(order.length - 1);
    expect(order.indexOf('Reset candle colours')).toBeLessThan(order.indexOf('More settings…'));
  });

  it('asks the page to open Full Settings', async () => {
    const { container, onOpenFullSettings } = await render({ open: true });
    await click(moreSettings(container)!);
    expect(onOpenFullSettings).toHaveBeenCalledTimes(1);
  });

  it('does not close itself — the page owns the swap', async () => {
    const { container, onOpenChange } = await render({ open: true });
    await click(moreSettings(container)!);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('writes no setting', async () => {
    const { container, onUpdateSettings } = await render({ open: true });
    await click(moreSettings(container)!);
    expect(onUpdateSettings).not.toHaveBeenCalled();
  });

  /* The added row must not disturb the accepted UX-4R corner geometry. */
  it('leaves the corner sized by the published price-scale width', async () => {
    const { container } = await render({ open: true, rightScaleWidthPx: 100 });
    const corner = container.querySelector<HTMLElement>('[data-replay-chart-settings]')!;
    expect(corner.style.width).toBe('100px');
    expect(corner.style.height).toBe(`${REPLAY_TIME_SCALE_RESERVE_PX}px`);
  });

  it('leaves the popover opening upward, left of the price scale', async () => {
    const { container } = await render({ open: true, rightScaleWidthPx: 100 });
    expect(popover(container)!.style.bottom).toBe('100%');
    expect(popover(container)!.style.right).toBe('104px');
  });
});

describe('ReplaySettings — exactly one surface', () => {
  it('renders one gear and one popover', async () => {
    const { container } = await render({ open: true });
    expect(container.querySelectorAll('[data-replay-chart-settings]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-replay-chart-settings-popover]')).toHaveLength(1);
  });
});
