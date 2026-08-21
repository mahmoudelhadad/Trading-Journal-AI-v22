// @vitest-environment jsdom
/**
 * components/replay/ReplaySecondaryControls.test.tsx
 *
 * Replay UX Refresh UX-2A-i — the extracted SECONDARY Replay controls.
 *
 * jsdom proves which controls exist, that each delegates its released callback,
 * that enablement mirrors the authority its owner passes in, and that the Go To
 * form keeps its released editing/error behaviour. It proves NOTHING about
 * placement quality, density or how the new row looks beside the toolbar —
 * Runtime Acceptance owns those, and jsdom reports every element as zero-sized.
 *
 * The other half of the ownership boundary — that the toolbar no longer renders
 * these — is asserted in `ReplayToolbar.test.tsx`.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReplaySecondaryControls, type ReplaySecondaryControlsProps } from './ReplaySecondaryControls.js';
import { formatReplayGoToTime } from '@calculations/displayTime.js';

const T0 = Date.parse('2016-03-01T14:30:00Z');

const roots: Array<{ root: Root; container: HTMLElement }> = [];

function setViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
}

/**
 * UX-2A-ii-b2 — kept, but for the OPPOSITE claim it used to serve.
 *
 * This row used to subscribe to a media query in order to hide the Float action
 * on a narrow viewport. The action is gone, so the row must now be completely
 * INDIFFERENT to the breakpoint — and the only convincing way to assert
 * indifference is to cross the breakpoint through the very channel that used to
 * change something, and show that nothing changes. A real `EventTarget`, so
 * subscribe / dispatch / unsubscribe behave as the browser's own
 * `MediaQueryList` does.
 */
const mediaQueries: Array<EventTarget & { query: string }> = [];
function installMatchMedia() {
  mediaQueries.length = 0;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => {
      const target = Object.assign(new EventTarget(), {
        query,
        get matches() { return window.innerWidth >= 768; },
      });
      mediaQueries.push(target);
      return target;
    },
  });
}
/** Crosses the breakpoint the way the layout engine does — WITHOUT a resize. */
async function crossBreakpointWithoutResize(width: number) {
  setViewport(width);
  await act(async () => {
    for (const target of mediaQueries) target.dispatchEvent(new Event('change'));
  });
}

async function render(overrides: Partial<ReplaySecondaryControlsProps> = {}) {
  const props: ReplaySecondaryControlsProps = {
    nowUtcMs: T0,
    onGoTo: vi.fn(),
    undoEnabled: false,
    redoEnabled: false,
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    focusMode: false,
    onToggleFocusMode: vi.fn(),
    ...overrides,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplaySecondaryControls {...props} />); });
  return {
    container, props,
    rerender: async (next: Partial<ReplaySecondaryControlsProps> = {}) => {
      await act(async () => { root.render(<ReplaySecondaryControls {...{ ...props, ...next }} />); });
    },
  };
}

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

beforeEach(() => { vi.clearAllMocks(); setViewport(1400); installMatchMedia(); });

/** Same NAME-based lookup the released Replay tests use. */
const button = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll('button')).find((item) =>
    item.textContent?.trim() === text || item.getAttribute('aria-label') === text);
const goToInput = (c: HTMLElement) => c.querySelector<HTMLInputElement>('#replay-go-to')!;

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
}
async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    input.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

describe('ReplaySecondaryControls — Go To', () => {
  it('renders the released label, input and submit button', async () => {
    const { container } = await render();
    expect(container.querySelector('label[for="replay-go-to"]')?.textContent).toBe('Go To (New York)');
    expect(goToInput(container)).not.toBeNull();
    expect(button(container, 'Go To')).toBeDefined();
  });

  it('seeds the field from the canonical cursor', async () => {
    const { container } = await render();
    expect(goToInput(container).value).toBe(formatReplayGoToTime(T0));
  });

  /**
   * The shared `submitReplayGoTo` helper is the ONLY parse/submit authority.
   * This asserts the parsed instant reaches the released navigation callback —
   * the component neither parses nor re-derives it.
   */
  it('delegates a valid submission through the released navigation path', async () => {
    const onGoTo = vi.fn();
    const { container } = await render({ onGoTo });
    await click(button(container, 'Go To')!);
    expect(onGoTo).toHaveBeenCalledTimes(1);
    expect(onGoTo).toHaveBeenCalledWith(T0);
  });

  it('shows the released error and navigates nothing when the text is invalid', async () => {
    const onGoTo = vi.fn();
    const { container } = await render({ onGoTo });
    await type(goToInput(container), 'not a time');
    await click(button(container, 'Go To')!);
    expect(onGoTo).not.toHaveBeenCalled();
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent?.length).toBeGreaterThan(0);
  });

  /**
   * Released editing behaviour: a published cursor re-syncs the field only while
   * the user is NOT editing it, so a live replay cannot overwrite half-typed
   * input or clear a visible error.
   */
  it('re-syncs to a new cursor while the field is untouched', async () => {
    const view = await render();
    await view.rerender({ nowUtcMs: T0 + 60_000 });
    expect(goToInput(view.container).value).toBe(formatReplayGoToTime(T0 + 60_000));
  });

  it('keeps the user text and its error across a cursor publish after a failed submit', async () => {
    const view = await render();
    await type(goToInput(view.container), 'not a time');
    await click(button(view.container, 'Go To')!);
    await view.rerender({ nowUtcMs: T0 + 60_000 });
    expect(goToInput(view.container).value).toBe('not a time');
    expect(view.container.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe('ReplaySecondaryControls — navigation Undo / Redo', () => {
  it('disables both while the history model reports nothing available', async () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    const { container } = await render({ undoEnabled: false, redoEnabled: false, onUndo, onRedo });
    expect(button(container, 'Undo')?.disabled).toBe(true);
    expect(button(container, 'Redo')?.disabled).toBe(true);
    await click(button(container, 'Undo')!);
    await click(button(container, 'Redo')!);
    expect(onUndo).not.toHaveBeenCalled();
    expect(onRedo).not.toHaveBeenCalled();
  });

  it('invokes each handler exactly once when enabled', async () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    const { container } = await render({ undoEnabled: true, redoEnabled: true, onUndo, onRedo });
    expect(button(container, 'Undo')?.disabled).toBe(false);
    expect(button(container, 'Redo')?.disabled).toBe(false);
    await click(button(container, 'Undo')!);
    await click(button(container, 'Redo')!);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onRedo).toHaveBeenCalledTimes(1);
  });

  it('disables both while the owner reports a history application in flight', async () => {
    // The owner passes `false` for both while an apply is pending; this component
    // simply reflects it — it holds no guard and no stack logic of its own.
    const onUndo = vi.fn();
    const view = await render({ undoEnabled: true, redoEnabled: true, onUndo });
    await view.rerender({ undoEnabled: false, redoEnabled: false });
    expect(button(view.container, 'Undo')?.disabled).toBe(true);
    expect(button(view.container, 'Redo')?.disabled).toBe(true);
    await click(button(view.container, 'Undo')!);
    expect(onUndo).not.toHaveBeenCalled();
  });

  it('keeps the released icon-only faces and accessible names', async () => {
    const { container } = await render({ undoEnabled: true, redoEnabled: true });
    for (const label of ['Undo', 'Redo']) {
      const control = button(container, label)!;
      expect(control.tagName, label).toBe('BUTTON');
      expect(control.getAttribute('aria-label'), label).toBe(label);
      expect(control.getAttribute('title'), label).toBe(label);
      expect(control.querySelector('svg'), label).not.toBeNull();
      expect(control.textContent?.trim(), label).toBe('');
    }
  });
});

describe('ReplaySecondaryControls — Focus', () => {
  it('offers Focus and delegates the released toggle in normal mode', async () => {
    const onToggleFocusMode = vi.fn();
    const { container } = await render({ onToggleFocusMode });
    expect(container.querySelector('[data-replay-toggle="focus"]')
      ?.getAttribute('data-replay-active')).toBe('false');
    expect(button(container, 'Exit Focus')).toBeUndefined();
    await click(button(container, 'Focus')!);
    expect(onToggleFocusMode).toHaveBeenCalledTimes(1);
  });

  it('offers Exit Focus in Focus mode', async () => {
    const onToggleFocusMode = vi.fn();
    const view = await render({ focusMode: true, onToggleFocusMode });
    expect(view.container.querySelector('[data-replay-toggle="focus"]')
      ?.getAttribute('data-replay-active')).toBe('true');
    expect(button(view.container, 'Exit Focus')).toBeDefined();
    expect(button(view.container, 'Focus')).toBeUndefined();
    await click(button(view.container, 'Exit Focus')!);
    expect(onToggleFocusMode).toHaveBeenCalledTimes(1);
  });
});

describe('ReplaySecondaryControls — composition', () => {
  it('renders one identifiable secondary row holding every control it owns', async () => {
    const { container } = await render({ undoEnabled: true, redoEnabled: true });
    const row = container.querySelector('[data-replay-secondary-controls]')!;
    expect(row).not.toBeNull();
    expect(container.querySelectorAll('[data-replay-secondary-controls]')).toHaveLength(1);
    expect(row.getAttribute('aria-label')).toBe('Replay secondary controls');
    // UX-2A-i moved these four here. UX-2A-ii-b2 removed Dock/Float and UX-3
    // took the time readout away to the chart, so these four ARE the row's
    // complete and final membership — the same four, asserted the same way.
    for (const label of ['Go To', 'Undo', 'Redo', 'Focus']) {
      expect(row.contains(button(container, label)!), label).toBe(true);
    }
    expect(row.contains(goToInput(container))).toBe(true);
  });

  it('duplicates none of them', async () => {
    const { container } = await render({ undoEnabled: true, redoEnabled: true });
    for (const label of ['Go To', 'Undo', 'Redo', 'Focus']) {
      const matches = Array.from(container.querySelectorAll('button')).filter((item) =>
        item.textContent?.trim() === label || item.getAttribute('aria-label') === label);
      expect(matches, label).toHaveLength(1);
    }
    expect(container.querySelectorAll('#replay-go-to')).toHaveLength(1);
  });

  it('is not a floating surface and owns no toolbar drag affordance', async () => {
    const { container } = await render();
    const row = container.querySelector<HTMLElement>('[data-replay-secondary-controls]')!;
    expect(row.style.position).toBe('');            // normal page flow
    expect(container.querySelector('[data-replay-toolbar-handle]')).toBeNull();
    expect(container.querySelector('[data-replay-toolbar]')).toBeNull();
  });
});

/**
 * Replay UX Refresh UX-3 — THE TIME READOUT HAS LEFT THIS ROW.
 *
 * This describe replaces the UX-2A-ii-a slot suite wholesale. Those tests
 * asserted a prop and a wrapper that no longer exist, so preserving them was
 * never an option; what preserves the CONTRACT is asserting the absence
 * positively — and asserting that the row did not quietly grow a replacement
 * clock of its own to fill the gap.
 *
 * The row still takes `nowUtcMs`, and that is not a leftover: Go To seeds and
 * re-syncs its field from the cursor directly. It never read the readout, which
 * is exactly why moving the readout could not disturb it.
 */
describe('ReplaySecondaryControls — no time readout', () => {
  it('owns no readout and no slot for one', async () => {
    const { container } = await render();
    expect(container.querySelector('[data-replay-time-readout]')).toBeNull();
    expect(container.querySelector('[data-replay-time-readout-slot]')).toBeNull();
  });

  /*
   * The absence has to survive a cursor it could have formatted. The row is
   * given a real instant and must still render no second clock — only Go To's
   * own field, which is a different formatter and an editable input.
   */
  it('formats no status clock of its own from the cursor it receives', async () => {
    const { container } = await render({ nowUtcMs: Date.parse('2016-03-01T14:40:00Z') });
    expect(container.querySelector('time')).toBeNull();
    expect(container.textContent).not.toContain('EST');
    expect(container.textContent).not.toContain('EDT');
    expect(container.textContent).not.toContain('·');
  });
});

/**
 * Replay UX Refresh UX-2A-ii-b2 — DOCK / FLOAT IS GONE.
 *
 * This describe replaces the released "relocated Dock / Float action" suite
 * wholesale. Every one of those tests asserted a control that no longer exists,
 * so preserving them was never an option; what preserves the CONTRACT is
 * asserting the absence positively, and asserting that nothing quietly took the
 * action's place under another name or another face.
 *
 * The row is also now indifferent to viewport width. That is a real claim, not
 * an absence of one: the breakpoint is crossed below through the same
 * layout-engine channel that used to hide the action, and the row's contents are
 * required to be byte-for-byte unmoved.
 */
describe('ReplaySecondaryControls — no toolbar mode control', () => {
  const OWNED = ['Go To', 'Undo', 'Redo', 'Focus'];

  it('offers neither Float nor Dock at any viewport width', async () => {
    for (const width of [400, 767, 768, 1400]) {
      setViewport(width);
      const view = await render({ undoEnabled: true, redoEnabled: true });
      expect(button(view.container, 'Float'), String(width)).toBeUndefined();
      expect(button(view.container, 'Dock'), String(width)).toBeUndefined();
    }
  });

  /**
   * A stricter claim than "no Float button": nothing replaced it. The row's
   * complete button membership is asserted, so a renamed mode control — "Pin",
   * "Detach", an icon-only toggle — fails here rather than reaching a user.
   */
  it('renders exactly its four owned actions and nothing else', async () => {
    const { container } = await render({ undoEnabled: true, redoEnabled: true });
    const names = Array.from(container.querySelectorAll('button')).map((item) =>
      item.getAttribute('aria-label') ?? item.textContent?.trim() ?? '');
    expect(names).toEqual(OWNED);
  });

  it('keeps that membership identical across a breakpoint crossing', async () => {
    const view = await render({ undoEnabled: true, redoEnabled: true });
    const namesOf = () => Array.from(view.container.querySelectorAll('button')).map((item) =>
      item.getAttribute('aria-label') ?? item.textContent?.trim() ?? '');
    expect(namesOf()).toEqual(OWNED);

    await crossBreakpointWithoutResize(400);
    expect(window.innerWidth).toBe(400);
    expect(namesOf()).toEqual(OWNED);

    await crossBreakpointWithoutResize(1400);
    expect(namesOf()).toEqual(OWNED);
  });

  /**
   * The row subscribes to nothing responsive any more, so a `resize` cannot
   * change what it renders either. This is the guard against a breakpoint
   * observer creeping back in without a control to justify it.
   */
  it('renders identically across a plain resize', async () => {
    const view = await render({ undoEnabled: true, redoEnabled: true });
    const before = view.container.innerHTML;
    setViewport(500);
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(view.container.innerHTML).toBe(before);
  });

  it('owns no toolbar drag affordance and no toolbar of its own', async () => {
    const view = await render();
    expect(view.container.querySelector('[data-replay-toolbar-handle]')).toBeNull();
    expect(view.container.querySelector('[data-replay-toolbar]')).toBeNull();
  });
});
