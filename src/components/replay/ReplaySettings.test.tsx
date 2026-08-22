// @vitest-environment jsdom
/**
 * components/replay/ReplaySettings.test.tsx
 *
 * Replay UX Refresh UX-4R / UX-5B — the Chart Settings gear and its Quick Menu.
 *
 * WHAT THIS PROVES: the SURFACE's own contract — that the gear opens and closes
 * on the established Replay terms, that the corner and the popover are placed by
 * the measured authorities and never by a literal, and that dismissal behaves
 * exactly as it did when this file was written.
 *
 * WHAT UX-5B CHANGED HERE: only what the popover CONTAINS. The six candle
 * colours left for Full Settings > Symbol and a price-scale menu took their
 * place, so the suites that asserted swatches are gone and one suite asserting
 * they are gone replaces them. The menu's own rows are proved in
 * `ReplayScaleSettingsMenu.test.tsx`; nothing about the geometry moved.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplaySettings } from './ReplaySettings.js';
import { REPLAY_SCALE_DEFAULTS, type ReplayScaleSettingKey } from '@calculations/replayScaleDisplay.js';
import { REPLAY_TIME_SCALE_RESERVE_PX } from '@calculations/replayWorkspace.js';
import { REPLAY_ICON_BUTTON_SIZE_PX } from './ReplayControls.js';
import type { AppSettings } from '@hooks/useSettings.js';

const roots: Array<{ root: Root; container: HTMLElement }> = [];

/**
 * The released scale-display record. UX-5B replaced this surface's CONTENT — the
 * popover now shows a price-scale menu, and the six candle colours moved to Full
 * Settings > Symbol — so what this file feeds in changed with it. Everything
 * this file actually asserts (the corner, the placement, the dismissal contract)
 * is unchanged and is exactly why those suites are still here untouched.
 */
const STORED: Pick<AppSettings, ReplayScaleSettingKey> = { ...REPLAY_SCALE_DEFAULTS };

async function render(overrides: Partial<React.ComponentProps<typeof ReplaySettings>> = {}) {
  const onOpenChange = vi.fn();
  const onUpdateSettings = vi.fn();
  // UX-5A — the escalation handler. Supplied by the page in production; a spy
  // here, because what this surface owes the contract is that it ASKS, not that
  // it performs the transition (the page owns both surfaces, so it owns the
  // swap — see `ReplaySettingsProps.onOpenFullSettings`).
  const onOpenFullSettings = vi.fn();
  // UX-5B — the Auto command. A spy, because this surface only forwards it: the
  // page owns the channel the chart publishes the real action through.
  const onAutoScale = vi.fn();
  const props = {
    open: false, onOpenChange, settings: STORED, onUpdateSettings, rightScaleWidthPx: 0,
    onOpenFullSettings, onAutoScale,
    ...overrides,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplaySettings {...props} />); });
  return {
    container, onOpenChange, onUpdateSettings, onOpenFullSettings, onAutoScale,
    rerender: async (next: Partial<React.ComponentProps<typeof ReplaySettings>> = {}) => {
      await act(async () => { root.render(<ReplaySettings {...{ ...props, ...next }} />); });
    },
  };
}

const gear = (c: HTMLElement) =>
  c.querySelector<HTMLButtonElement>('button[aria-label="Chart settings"]')!;
const popover = (c: HTMLElement) =>
  c.querySelector<HTMLElement>('[data-replay-chart-settings-popover]');
/** Any row of the menu the popover now hosts. */
const menuItems = (c: HTMLElement) =>
  Array.from(c.querySelectorAll<HTMLElement>('[data-replay-menu-item]'));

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

/**
 * UX-5B — WHAT THE POPOVER NOW HOSTS.
 *
 * The candle colours were not deleted, they MOVED: Full Settings > Symbol still
 * has all six, with the same fields, the same resolver and the same live
 * application. What this suite pins is that the gear no longer leads to them and
 * that this surface hosts exactly one menu instead.
 */
describe('ReplaySettings — the Quick Menu', () => {
  it('hosts the scale menu inside the popover', async () => {
    const { container } = await render({ open: true });
    expect(popover(container)!.querySelector('[data-replay-scale-menu]')).not.toBeNull();
  });

  it('hosts exactly one', async () => {
    const { container } = await render({ open: true });
    expect(container.querySelectorAll('[data-replay-scale-menu]')).toHaveLength(1);
  });

  it('presents the popover as a menu', async () => {
    const { container } = await render({ open: true });
    expect(popover(container)!.getAttribute('role')).toBe('menu');
    expect(popover(container)!.getAttribute('aria-label')).toBe('Chart settings');
  });

  it('renders no candle colour control', async () => {
    const { container } = await render({ open: true });
    expect(container.querySelectorAll('input[type="color"]')).toHaveLength(0);
  });

  it.each(['Bullish body', 'Bearish body', 'Reset candle colours'])(
    'no longer offers %s', async (text) => {
      const { container } = await render({ open: true });
      expect(container.textContent).not.toContain(text);
    });

  it('forwards the Auto command to the page', async () => {
    const { container, onAutoScale } = await render({ open: true });
    await click(container.querySelector('[data-replay-menu-action="auto"]')!);
    expect(onAutoScale).toHaveBeenCalledTimes(1);
  });

  it('forwards a menu edit to the supplied settings updater', async () => {
    const { container, onUpdateSettings } = await render({ open: true });
    await click(container.querySelector('[data-replay-menu-key="replayInvertScale"]')!);
    expect(onUpdateSettings).toHaveBeenCalledWith({ replayInvertScale: true });
  });

  it('renders nothing of the menu while closed', async () => {
    const { container } = await render({ open: false });
    expect(container.querySelector('[data-replay-scale-menu]')).toBeNull();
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

  it('stays open when a menu row is pressed', async () => {
    const { container, onOpenChange } = await render({ open: true });
    await pointerDownOn(menuItems(container)[0]);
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
