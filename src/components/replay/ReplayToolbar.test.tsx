// @vitest-environment jsdom
/**
 * components/replay/ReplayToolbar.test.tsx
 *
 * B2d Phase 6A — toolbar composition, mode and drag lifecycle.
 * Replay UX Refresh UX-2A-ii-a — the compact PRIMARY strip contract.
 *
 * jsdom proves which controls exist, in what ORDER, which callbacks fire, the
 * docked/floating style contract, pointer-drag state maths, the narrow-viewport
 * rule and listener cleanup. It proves NOTHING about visual quality, real
 * density, comfortable dragging, or clipping at the viewport edge — Runtime
 * Acceptance owns those, and jsdom reports every element as zero-sized. The
 * density assertions below therefore check the DECLARED style contract, never a
 * measured pixel.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReplayToolbar, type ReplayToolbarProps } from './ReplayToolbar.js';
import {
  FLOATING_MIN_VIEWPORT_WIDTH, REPLAY_FLOATING_SAFE_TOP_PX,
  REPLAY_TIME_SCALE_RESERVE_PX, REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX,
} from '@calculations/replayWorkspace.js';
import type { HistoricalBar } from '@apptypes/marketData.js';
import type { ReplaySnapshot } from '@apptypes/replay.js';

const T0 = Date.parse('2016-03-01T00:00:00Z');
const MINUTE = 60_000;
const bar = (t: number, p = 100): HistoricalBar => ({ t, o: p, h: p + 1, l: p - 1, c: p, v: 5 });

/** The released snapshot shape; only the fields the strip presents ever vary. */
function snapshotOf(overrides: Partial<ReplaySnapshot> = {}): ReplaySnapshot {
  return {
    series: { root: 'NQ', expiryYear: 2016, expiryMonth: 3, timeframe: '1m' },
    nowUtcMs: T0 + 10 * MINUTE, speed: 1, timeframe: '1m', playState: 'paused',
    bars: [bar(T0), bar(T0 + MINUTE)],
    availability: {
      available: true, observedFirstUtcMs: T0, observedLastUtcMs: T0 + 30 * MINUTE,
      observedDays: ['2016-03-01'],
    },
    coverageStartUtcMs: T0, coverageEndUtcMs: T0 + 2 * 86_400_000,
    loading: false, importing: false, error: null, canonicalBarrier: null,
    ...overrides,
  };
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

function setViewport(width: number, height = 900) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
}

/**
 * UX-2A-ii-b2 — a deterministic, EVALUATING media-query environment.
 *
 * jsdom's own `matchMedia` answers `false` for every query, including trivially
 * true ones, because jsdom performs no layout at all. Production treats that as
 * "no evaluating implementation" and falls back to `innerWidth` — correct, but
 * it means jsdom alone can never exercise the media-query path that real
 * browsers actually take. This stub supplies one.
 *
 * It genuinely PARSES `(min-width: Npx)` rather than hardcoding the transport's
 * threshold, which is what lets the same stub answer the capability probe and
 * the floating query differently, and lets a test set a media width that
 * DISAGREES with `window.innerWidth` — the reproduced Edge emulation defect,
 * where the engine had reflowed to 400 while the sampled number still read 849.
 *
 * A real `EventTarget`, so subscribe / dispatch / unsubscribe behave exactly as
 * the browser's `MediaQueryList` does.
 */
const mediaQueries: Array<EventTarget & { query: string }> = [];
let mediaWidth = 1400;

function setMediaWidth(width: number) { mediaWidth = width; }

function installMatchMedia() {
  mediaQueries.length = 0;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => {
      const minWidth = Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? NaN);
      const target = Object.assign(new EventTarget(), {
        query,
        get matches() { return Number.isNaN(minWidth) ? false : mediaWidth >= minWidth; },
      });
      mediaQueries.push(target);
      return target;
    },
  });
}

/** Removes the evaluating implementation entirely, leaving only the fallback. */
function removeMatchMedia() {
  mediaQueries.length = 0;
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: undefined });
}

/** Fires the boundary signal a real layout engine emits, with NO resize event. */
async function crossBreakpoint(width: number) {
  setMediaWidth(width);
  await act(async () => {
    for (const target of mediaQueries) target.dispatchEvent(new Event('change'));
  });
}

async function render(overrides: Partial<ReplayToolbarProps> = {}) {
  const props: ReplayToolbarProps = {
    snapshot: snapshotOf(),
    onPlay: vi.fn(), onPause: vi.fn(), onStep: vi.fn(),
    onSpeed: vi.fn(), onTimeframe: vi.fn(),
    stepBackEnabled: true,
    onStepBackward: vi.fn(),
    selectBarActive: false,
    onToggleSelectBar: vi.fn(),
    position: { x: 40, y: 60 },
    onPositionChange: vi.fn(),
    ...overrides,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => { root.render(<ReplayToolbar {...props} />); });
  return {
    container, props,
    rerender: async (next: Partial<ReplayToolbarProps> = {}) => {
      await act(async () => { root.render(<ReplayToolbar {...{ ...props, ...next }} />); });
    },
  };
}

/**
 * UX-2A-ii-b2 — presentation is no longer a prop, so a test CHOOSES A VIEWPORT
 * rather than passing a mode. Both helpers move the media width and the sampled
 * width together, which is the ordinary case; the tests that deliberately make
 * the two disagree set them apart by hand.
 */
async function renderFloating(overrides: Partial<ReplayToolbarProps> = {}) {
  setViewport(1400); setMediaWidth(1400);
  return render(overrides);
}
async function renderDocked(overrides: Partial<ReplayToolbarProps> = {}) {
  setViewport(600); setMediaWidth(600);
  return render(overrides);
}

/**
 * A measurable chart region and a measurable strip, so the placement derivation
 * has real geometry to work from. jsdom reports every element as zero-sized,
 * which production treats as "unmeasurable"; this stub is what lets the
 * bottom-centre algorithm be exercised at all.
 */
const CHART_RECT = { left: 100, top: 50, width: 800, height: 400 };
const STRIP_SIZE = { width: 328, height: 38 };

function installMeasurableLayout() {
  const rect = (left: number, top: number, width: number, height: number) => ({
    left, top, width, height, right: left + width, bottom: top + height,
    x: left, y: top, toJSON: () => ({}),
  }) as DOMRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-replay-toolbar')) {
      return rect(0, 0, STRIP_SIZE.width, STRIP_SIZE.height);
    }
    if (this.hasAttribute('data-replay-chart-region')) {
      return rect(CHART_RECT.left, CHART_RECT.top, CHART_RECT.width, CHART_RECT.height);
    }
    return rect(0, 0, 0, 0);
  });
  const anchor = document.createElement('div');
  anchor.setAttribute('data-replay-chart-region', '');
  document.body.appendChild(anchor);
  return { current: anchor };
}

beforeEach(() => { setViewport(1400); setMediaWidth(1400); installMatchMedia(); });

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

/**
 * Finds a control by its NAME, which after B2d Phase 9A may be carried either by
 * a visible text face or — for the icon-only chart controls — by the accessible
 * name. Every behavioural assertion below is therefore unchanged by the icon
 * conversion, which is exactly the point: only the face changed.
 */
const button = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll('button')).find((item) =>
    item.textContent?.trim() === text || item.getAttribute('aria-label') === text);
const toolbar = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-replay-toolbar]')!;
const handle = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-replay-toolbar-handle]');
const toggle = (c: HTMLElement, name: string) =>
  c.querySelector<HTMLElement>(`[data-replay-toggle="${name}"]`)!;

/**
 * Every USER-FACING control in the strip, in DOM order, named the way a user
 * would name it. The two selects carry no visible caption, so they are named by
 * the marker the toolbar wraps them in; everything else is named by its own
 * accessible name or text face. The dividers and the drag handle are absent by
 * construction: neither is a control.
 */
function primaryControls(c: HTMLElement): string[] {
  return Array.from(toolbar(c).querySelectorAll<HTMLElement>('button, select')).map((item) => {
    const marked = item.closest<HTMLElement>('[data-replay-primary-control]');
    if (marked !== null) return marked.dataset.replayPrimaryControl!;
    return item.getAttribute('aria-label') ?? item.textContent?.trim() ?? '';
  });
}

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
}
function pointer(type: string, clientX: number, clientY: number) {
  // jsdom has no PointerEvent constructor; MouseEvent carries the same fields.
  const event = new window.MouseEvent(type, { bubbles: true, clientX, clientY });
  return event;
}

/**
 * Replay UX Refresh UX-2A-ii-a — the STRIP MEMBERSHIP contract.
 *
 * This is the load-bearing test of the phase. The strip's whole value is that it
 * is short, so "which controls live here" is a real contract rather than a
 * layout detail: any control that drifts back in costs the density this phase
 * exists to buy, and would show up here as a seventh name.
 */
describe('ReplayToolbar — the compact primary strip', () => {
  it('renders exactly six user-facing controls', async () => {
    const { container } = await render();
    expect(primaryControls(container)).toHaveLength(6);
  });

  it('renders them in the exact primary order', async () => {
    const { container } = await render();
    expect(primaryControls(container)).toEqual([
      'Step Backward', 'Play', 'Step Forward', 'Timeframe', 'Speed', 'Select Bar',
    ]);
  });

  it('keeps that order and count while playing', async () => {
    const { container } = await render({ snapshot: snapshotOf({ playState: 'playing' }) });
    expect(primaryControls(container)).toEqual([
      'Step Backward', 'Pause', 'Step Forward', 'Timeframe', 'Speed', 'Select Bar',
    ]);
  });

  /**
   * The three groups and the two thin rules between them are the visual grammar
   * of the strip. The dividers must stay OUT of the accessibility tree — they
   * separate controls, they are not controls — which is also what keeps the
   * count above honest.
   */
  it('groups the six behind two non-interactive dividers', async () => {
    const { container } = await render();
    const groups = Array.from(toolbar(container)
      .querySelectorAll<HTMLElement>('[data-replay-toolbar-group]'))
      .map((item) => item.dataset.replayToolbarGroup);
    expect(groups).toEqual(['transport', 'display', 'selection']);

    const dividers = toolbar(container).querySelectorAll<HTMLElement>('[data-replay-toolbar-divider]');
    expect(dividers).toHaveLength(2);
    for (const divider of dividers) {
      expect(divider.getAttribute('aria-hidden')).toBe('true');
      expect(divider.tagName).not.toBe('BUTTON');
    }
  });

  it('renders no caption above any control', async () => {
    const { container } = await render();
    expect(toolbar(container).querySelectorAll('label')).toHaveLength(0);
  });

  /**
   * The absence half of every ownership boundary this phase moved. Asserting it
   * HERE is what stops the strip from silently reacquiring a control, and it is
   * the half that `ReplaySecondaryControls.test.tsx` cannot prove on its own.
   */
  /*
   * UX-3 re-expressed this guard against the readout's STABLE identity. It used
   * to hunt for an inline `fontFamily: monospace` descendant, which tied an
   * ownership boundary to a font: restyling the readout would have emptied the
   * search and left the assertion passing for the wrong reason. The data
   * attribute cannot go stale that way.
   */
  it('owns no time readout', async () => {
    const { container } = await render();
    expect(toolbar(container).querySelector('[data-replay-time-readout]')).toBeNull();
    // The interim slot the readout used to arrive through is gone too.
    expect(toolbar(container).querySelector('[data-replay-time-readout-slot]')).toBeNull();
  });

  it('owns no Dock or Float action', async () => {
    const docked = await renderDocked();
    expect(button(docked.container, 'Float')).toBeUndefined();
    expect(button(docked.container, 'Dock')).toBeUndefined();

    const floatingView = await renderFloating();
    expect(button(floatingView.container, 'Float')).toBeUndefined();
    expect(button(floatingView.container, 'Dock')).toBeUndefined();
  });

  it('owns no Go To, Undo, Redo or Focus', async () => {
    const { container } = await renderFloating({ selectBarActive: true });
    expect(button(container, 'Undo')).toBeUndefined();
    expect(button(container, 'Redo')).toBeUndefined();
    expect(button(container, 'Focus')).toBeUndefined();
    expect(button(container, 'Exit Focus')).toBeUndefined();
    expect(button(container, 'Go To')).toBeUndefined();
    expect(container.querySelectorAll('#replay-go-to')).toHaveLength(0);
    expect(container.querySelector('[data-replay-toggle="focus"]')).toBeNull();
  });
});

/**
 * UX-2A-ii-a DENSITY. These assert the DECLARED style contract only — the strip
 * is one surface with one border, the released icon geometry is untouched, and
 * the selects really do take the compact overrides. jsdom measures nothing, so
 * the actual ~36 px strip is a Runtime Acceptance claim, not this file's.
 */
describe('ReplayToolbar — compact density contract', () => {
  it('is a single bordered strip with compact padding and no nested surface', async () => {
    const { container } = await render();
    const strip = toolbar(container);
    expect(strip.style.padding).toBe('4px 8px');
    expect(strip.style.borderRadius).toBe('8px');
    expect(strip.style.gap).toBe('4px');
    expect(strip.style.alignItems).toBe('center');
    // Exactly one border in the whole strip: the groups add no second surface.
    const bordered = Array.from(strip.querySelectorAll<HTMLElement>('div'))
      .filter((item) => item.style.border !== '' && item.style.border !== 'none');
    expect(bordered).toHaveLength(0);
  });

  /**
   * UX-2A-ii-a acceptance fix — the DOCKED shrink-wrap contract.
   *
   * jsdom performs no layout, so these deliberately assert the STYLE RULE that
   * produces the browser result rather than a measured width — a pixel
   * expectation here would be fiction. The browser geometry itself is a Runtime
   * Acceptance claim.
   *
   * WHY THIS RULE: a docked strip is a block-level flex container, and a block
   * box with `width: auto` fills its containing block, so the strip painted its
   * border and background across the full page width while holding ~342 px of
   * controls. Capping at `max-content` shrink-wraps it without changing the
   * sizing model, and yields `available` — never more — when space is tight.
   */
  it('caps the docked strip at its own content width so it cannot stretch', async () => {
    const { container } = await renderDocked();
    const strip = toolbar(container);
    expect(strip.style.maxWidth).toBe('max-content');
    // The cap is all that changed: width stays auto, so nothing is hardcoded.
    expect(strip.style.width).toBe('');
  });

  /**
   * The narrow-width safety valve. `max-width` can only ever resolve to the
   * available width when the container is narrower than the content, and
   * wrapping keeps min-content down to a single control — together that is why
   * the cap cannot introduce horizontal overflow or clip a control.
   */
  it('keeps wrapping enabled while DOCKED so a narrow container wraps', async () => {
    const docked = await renderDocked();
    expect(toolbar(docked.container).style.flexWrap).toBe('wrap');
  });

  /**
   * UX-2A-ii-b2 780 px FIX — a FLOATING strip never wraps.
   *
   * This is the style half of the defect and the reason the fix lives here
   * rather than in the clamp. `position: fixed` makes the box shrink-to-fit:
   *
   *   used width = min(max(min-content, available), max-content)
   *
   * With `wrap`, min-content is a SINGLE CONTROL, so a stored X near the right
   * edge leaves `available = viewport - left` small enough that the formula
   * resolves to the available width and the strip wraps. The clamp then measures
   * the already-wrapped box and correctly concludes that it fits — wrapped —
   * so the position is never corrected.
   *
   * With `nowrap`, min-content equals max-content, the box always measures its
   * compact intrinsic width, and the clamp gets the number it needs to slide the
   * strip left instead. Measured in-browser at viewport 780 with x = 596:
   * wrap gave 179x102 and clamp x_max 597 (no move); nowrap gave 328x38 and
   * clamp x_max 448 (moves left).
   */
  it('never wraps while FLOATING, so shrink-to-fit keeps the compact row', async () => {
    const floatingView = await renderFloating();
    expect(toolbar(floatingView.container).style.flexWrap).toBe('nowrap');
  });

  /** The two rules must not be confused for one another at any width. */
  it('switches the wrap rule with the presentation, not with the width alone', async () => {
    const view = await renderFloating();
    expect(toolbar(view.container).style.flexWrap).toBe('nowrap');
    setViewport(500);
    await crossBreakpoint(500);
    expect(toolbar(view.container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
    expect(toolbar(view.container).style.flexWrap).toBe('wrap');
    setViewport(1400);
    await crossBreakpoint(1400);
    expect(toolbar(view.container).style.flexWrap).toBe('nowrap');
  });

  /**
   * Floating already shrink-wraps through `position: fixed`, so the cap is
   * deliberately absent there. This is the regression guard for the mode that
   * already measured correctly at 367 x 38.
   */
  it('leaves floating sizing to fixed positioning, uncapped', async () => {
    const { container } = await renderFloating({ position: { x: 40, y: 60 } });
    const strip = toolbar(container);
    expect(strip.style.position).toBe('fixed');
    expect(strip.style.maxWidth).toBe('');
    expect(strip.style.width).toBe('');
    // Positioning contract unchanged by the docked fix.
    expect(strip.style.left).toBe('40px');
    expect(strip.style.top).toBe('60px');
  });

  it('keeps the released 28 px icon geometry unchanged', async () => {
    const { container } = await render();
    for (const label of ['Step Backward', 'Play', 'Step Forward', 'Select Bar']) {
      const control = button(container, label)!;
      expect(control.style.width, label).toBe('28px');
      expect(control.style.height, label).toBe('28px');
      expect(control.style.borderRadius, label).toBe('6px');
    }
  });

  it('renders both selects with the compact width and face overrides', async () => {
    const { container } = await render();
    const selects = Array.from(toolbar(container).querySelectorAll<HTMLSelectElement>('select'));
    expect(selects).toHaveLength(2);
    for (const select of selects) {
      expect(select.style.width).toBe('64px');
      expect(select.style.height).toBe('28px');
      expect(select.style.borderRadius).toBe('6px');
    }
  });

  it('gives each divider a thin rule geometry rather than a control face', async () => {
    const { container } = await render();
    for (const divider of toolbar(container).querySelectorAll<HTMLElement>('[data-replay-toolbar-divider]')) {
      expect(divider.style.width).toBe('1px');
      expect(divider.style.height).toBe('18px');
    }
  });
});

/**
 * Replay UX Refresh UX-1 — the single Play/Pause control, now owned here.
 *
 * The contract itself is proven end-to-end in `pages/Replay.test.tsx`; these
 * assert that the MOVE into the strip preserved it at the component level. A
 * regression here means the relocation reinterpreted the control, which is
 * exactly what this phase promised not to do.
 */
describe('ReplayToolbar — UX-1 single Play/Pause transport control', () => {
  it('offers only Play, never a simultaneous Pause, while not playing', async () => {
    const { container } = await render();
    expect(button(container, 'Play')).toBeDefined();
    expect(button(container, 'Pause')).toBeUndefined();
  });

  it('offers only Pause, never a simultaneous Play, while playing', async () => {
    const { container } = await render({ snapshot: snapshotOf({ playState: 'playing' }) });
    expect(button(container, 'Pause')).toBeDefined();
    expect(button(container, 'Play')).toBeUndefined();
  });

  it('routes each face to its own released handler', async () => {
    const onPlay = vi.fn();
    const onPause = vi.fn();
    const view = await render({ onPlay, onPause });
    await click(button(view.container, 'Play')!);
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPause).not.toHaveBeenCalled();

    await view.rerender({ snapshot: snapshotOf({ playState: 'playing' }) });
    await click(button(view.container, 'Pause')!);
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  /** In-place update, not a swap of two controls: keyboard focus survives. */
  it('keeps one element across a play → pause → play round trip', async () => {
    const view = await render();
    const control = button(view.container, 'Play')!;
    await view.rerender({ snapshot: snapshotOf({ playState: 'playing' }) });
    expect(control.getAttribute('aria-label')).toBe('Pause');
    expect(control.isConnected).toBe(true);
    await view.rerender({ snapshot: snapshotOf({ playState: 'paused' }) });
    expect(control.getAttribute('aria-label')).toBe('Play');
    expect(control.isConnected).toBe(true);
  });

  it('carries no aria-pressed in either state', async () => {
    const view = await render();
    expect(button(view.container, 'Play')!.hasAttribute('aria-pressed')).toBe(false);
    await view.rerender({ snapshot: snapshotOf({ playState: 'playing' }) });
    expect(button(view.container, 'Pause')!.hasAttribute('aria-pressed')).toBe(false);
  });

  it('keeps the released enablement merge exactly', async () => {
    const onPlay = vi.fn();
    const loading = await render({ onPlay, snapshot: snapshotOf({ loading: true }) });
    expect(button(loading.container, 'Play')!.disabled).toBe(true);
    await click(button(loading.container, 'Play')!);
    expect(onPlay).not.toHaveBeenCalled();

    const playing = await render({ snapshot: snapshotOf({ playState: 'playing', loading: true }) });
    expect(button(playing.container, 'Pause')!.disabled).toBe(false);
  });
});

/**
 * The transport that moved in from `ReplayControls`. Every enablement expression
 * and every handler below is the released one; only its owner changed.
 */
describe('ReplayToolbar — relocated transport controls', () => {
  it('delegates Step Forward and keeps its released enablement', async () => {
    const onStep = vi.fn();
    const view = await render({ onStep });
    expect(button(view.container, 'Step Forward')!.disabled).toBe(false);
    await click(button(view.container, 'Step Forward')!);
    expect(onStep).toHaveBeenCalledTimes(1);

    for (const blocked of [{ loading: true }, { importing: true }]) {
      const disabled = await render({ onStep, snapshot: snapshotOf(blocked) });
      expect(button(disabled.container, 'Step Forward')!.disabled).toBe(true);
    }
    expect(onStep).toHaveBeenCalledTimes(1);
  });

  it('shows the published timeframe and delegates a change', async () => {
    const onTimeframe = vi.fn();
    const { container } = await render({ onTimeframe, snapshot: snapshotOf({ timeframe: '5m' }) });
    const select = container.querySelector<HTMLSelectElement>(
      '[data-replay-primary-control="Timeframe"] select')!;
    expect(select.value).toBe('5m');
    await act(async () => {
      select.value = '15m';
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(onTimeframe).toHaveBeenCalledWith('15m');
  });

  it('shows the published speed and delegates a numeric change', async () => {
    const onSpeed = vi.fn();
    const { container } = await render({ onSpeed, snapshot: snapshotOf({ speed: 2 }) });
    const select = container.querySelector<HTMLSelectElement>(
      '[data-replay-primary-control="Speed"] select')!;
    expect(select.value).toBe('2');
    await act(async () => {
      select.value = '5';
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(onSpeed).toHaveBeenCalledWith(5);
    expect(typeof onSpeed.mock.calls[0][0]).toBe('number');
  });
});

/**
 * B2d Phase 9A — the icon-only controls. Presentation only: every enablement and
 * delegation test in this file still finds them by NAME.
 */
describe('ReplayToolbar — icon-only controls', () => {
  it('renders Step Backward as a named icon with no text face', async () => {
    const { container } = await render({ stepBackEnabled: true });
    const control = button(container, 'Step Backward')!;
    expect(control).toBeDefined();
    expect(control.tagName).toBe('BUTTON');                   // real button
    expect(control.getAttribute('aria-label')).toBe('Step Backward');   // accessible name
    expect(control.getAttribute('title')).toBe('Step Backward');        // hover name
    expect(control.querySelector('svg')).not.toBeNull();      // icon face
    expect(control.textContent?.trim()).toBe('');             // no English text face
    // The visible toolbar does not render that word as a button face.
    const faces = Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(faces).not.toContain('Step Backward');
  });

  /**
   * UX-2A-ii-b1 — Select Bar became ICON-ONLY. This deliberately INVERTS the
   * UX-2A-ii-a contract that it stay a labelled text control: the product
   * decision superseded it. What must NOT change is how the control is named,
   * which is why the accessible and hover names are asserted here rather than
   * merely the glyph.
   */
  it('renders Select Bar as a named icon with no text face', async () => {
    const { container } = await render();
    const control = button(container, 'Select Bar')!;
    expect(control.tagName).toBe('BUTTON');
    expect(control.getAttribute('aria-label')).toBe('Select Bar');
    expect(control.getAttribute('title')).toBe('Select Bar');
    expect(control.querySelector('svg')).not.toBeNull();
    expect(control.textContent?.trim()).toBe('');
    const faces = Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(faces).not.toContain('Select Bar');
  });

  it('keeps icon controls genuinely disabled rather than merely styled', async () => {
    const onStepBackward = vi.fn();
    const { container } = await render({ stepBackEnabled: false, onStepBackward });
    const control = button(container, 'Step Backward')!;
    expect(control.disabled).toBe(true);
    await click(control);
    expect(onStepBackward).not.toHaveBeenCalled();
  });
});

/**
 * UX-2A-ii-b1 tooltip fix — a DISABLED icon control must still show its tooltip.
 *
 * A browser suppresses hover events on a disabled form control, so a title that
 * lives only on `<button disabled>` never paints — manual Edge review caught
 * this on Step Backward while it was disabled. The fix gives every icon control
 * a non-interactive host that also carries the title, so hit-testing resolves
 * there instead.
 *
 * jsdom paints no tooltip, so these assert the STRUCTURE that makes the browser
 * paint one — a hoverable, non-disabled ancestor carrying the truthful title —
 * never the tooltip pixel itself. The visible tooltip is Edge's to confirm.
 */
describe('ReplayToolbar — disabled icon controls keep their tooltip', () => {
  const host = (c: HTMLElement, label: string) =>
    button(c, label)!.closest<HTMLElement>('[data-replay-icon-tooltip-host]')!;

  /** A — the enabled case is unchanged. */
  it('exposes the title on an enabled control', async () => {
    const { container } = await render({ stepBackEnabled: true });
    expect(button(container, 'Step Backward')!.disabled).toBe(false);
    expect(button(container, 'Step Backward')!.getAttribute('title')).toBe('Step Backward');
    expect(host(container, 'Step Backward').getAttribute('title')).toBe('Step Backward');
  });

  /** B — the regression: the title must survive on a hoverable host. */
  it('keeps a hoverable tooltip host carrying the same title while disabled', async () => {
    const { container } = await render({ stepBackEnabled: false });
    const control = button(container, 'Step Backward')!;
    const tooltipHost = host(container, 'Step Backward');
    expect(tooltipHost).not.toBeNull();
    expect(tooltipHost).not.toBe(control);              // not the unhoverable element
    expect(tooltipHost.contains(control)).toBe(true);   // it is the ancestor hit-testing finds
    expect(tooltipHost.getAttribute('title')).toBe('Step Backward');
    // A span can never be disabled, which is precisely why hover reaches it.
    expect(tooltipHost.tagName).toBe('SPAN');
    expect(tooltipHost.hasAttribute('disabled')).toBe(false);
  });

  /** C + D — disabled semantics stay REAL; only tooltip availability changed. */
  it('keeps the inner button genuinely disabled and unable to fire', async () => {
    const onStepBackward = vi.fn();
    const { container } = await render({ stepBackEnabled: false, onStepBackward });
    const control = button(container, 'Step Backward')!;
    expect(control.tagName).toBe('BUTTON');
    expect(control.disabled).toBe(true);                        // the real property
    expect(control.hasAttribute('disabled')).toBe(true);        // the real attribute
    // Deliberately NOT a fake-disabled control.
    expect(control.getAttribute('aria-disabled')).toBeNull();
    await click(control);
    await click(host(container, 'Step Backward'));              // nor through the host
    expect(onStepBackward).not.toHaveBeenCalled();
  });

  /** E — the accessible name stays on the button, not the host. */
  it('keeps the accessible name on the button itself', async () => {
    const { container } = await render({ stepBackEnabled: false });
    expect(button(container, 'Step Backward')!.getAttribute('aria-label')).toBe('Step Backward');
    expect(host(container, 'Step Backward').getAttribute('aria-label')).toBeNull();
  });

  /** F — the host must not become a second control. */
  it('adds no role, no tab stop and no duplicate control', async () => {
    const { container } = await render({ stepBackEnabled: false });
    const tooltipHost = host(container, 'Step Backward');
    expect(tooltipHost.getAttribute('role')).toBeNull();
    expect(tooltipHost.hasAttribute('tabindex')).toBe(false);
    expect(tooltipHost.querySelectorAll('button')).toHaveLength(1);
    expect(tooltipHost.querySelectorAll('[role="button"]')).toHaveLength(0);
    // The strip still exposes exactly six controls, not twelve.
    expect(primaryControls(container)).toHaveLength(6);
  });

  /** G — geometry and ordering are untouched by the wrapper. */
  it('changes no icon geometry and no ordering', async () => {
    const { container } = await renderFloating({ stepBackEnabled: false });
    for (const label of ['Step Backward', 'Play', 'Step Forward', 'Select Bar']) {
      expect(button(container, label)!.style.width, label).toBe('28px');
      expect(button(container, label)!.style.height, label).toBe('28px');
      expect(host(container, label).style.display, label).toBe('inline-flex');
    }
    expect(primaryControls(container)).toEqual([
      'Step Backward', 'Play', 'Step Forward', 'Timeframe', 'Speed', 'Select Bar',
    ]);
  });

  /** Every icon control gets the host, not just the one Edge happened to catch. */
  it('gives every icon control a titled host', async () => {
    const { container } = await renderFloating({ snapshot: snapshotOf({ loading: true }) });
    for (const label of ['Step Backward', 'Play', 'Step Forward', 'Select Bar']) {
      expect(host(container, label).getAttribute('title'), label).toBe(label);
    }
    // Play is disabled while loading — the case that would otherwise lose its tooltip.
    expect(button(container, 'Play')!.disabled).toBe(true);
    expect(host(container, 'Play').getAttribute('title')).toBe('Play');
  });
});

describe('ReplayToolbar — Step Backward', () => {
  it('is disabled when the coarse enablement prop is false and never fires', async () => {
    const onStepBackward = vi.fn();
    const { container } = await render({ stepBackEnabled: false, onStepBackward });
    expect(button(container, 'Step Backward')?.disabled).toBe(true);
    await click(button(container, 'Step Backward')!);
    expect(onStepBackward).not.toHaveBeenCalled();
  });

  it('delegates exactly once when enabled', async () => {
    const onStepBackward = vi.fn();
    const { container } = await render({ stepBackEnabled: true, onStepBackward });
    await click(button(container, 'Step Backward')!);
    expect(onStepBackward).toHaveBeenCalledTimes(1);
  });
});

describe('ReplayToolbar — Select Bar', () => {
  it('reflects and toggles Select Bar state', async () => {
    const onToggleSelectBar = vi.fn();
    const view = await render({ onToggleSelectBar });
    expect(toggle(view.container, 'select-bar').getAttribute('data-replay-active')).toBe('false');
    const inactiveBackground = button(view.container, 'Select Bar')!.style.background;
    await click(button(view.container, 'Select Bar')!);
    expect(onToggleSelectBar).toHaveBeenCalledTimes(1);

    await view.rerender({ selectBarActive: true });
    expect(toggle(view.container, 'select-bar').getAttribute('data-replay-active')).toBe('true');
    // Visibly distinguishable through the existing button variant styling.
    expect(button(view.container, 'Select Bar')!.style.background).not.toBe(inactiveBackground);
  });

  /**
   * The armed state must stay OBSERVABLE without hijacking the control's name.
   * UX-1's rule that these are action buttons with truthful names — not
   * pressed/unpressed toggles — still holds, so no `aria-pressed` appears.
   */
  it('keeps the accessible name and adds no aria-pressed while armed', async () => {
    const view = await render({ selectBarActive: true });
    const control = button(view.container, 'Select Bar')!;
    expect(control.getAttribute('aria-label')).toBe('Select Bar');
    expect(control.getAttribute('title')).toBe('Select Bar');
    expect(control.hasAttribute('aria-pressed')).toBe(false);
    expect(toggle(view.container, 'select-bar').getAttribute('data-replay-active')).toBe('true');
  });

  /** UX-2B freeze: the button FACE is scissors; the chart CURSOR is not this phase. */
  it('does not implement the chart scissors cursor', async () => {
    const view = await render({ selectBarActive: true });
    expect(toolbar(view.container).style.cursor).toBe('');
  });
});

describe('ReplayToolbar — docked and floating presentation', () => {
  it('renders a docked, non-fixed bar with no drag handle on a narrow viewport', async () => {
    const { container } = await renderDocked();
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
    expect(toolbar(container).style.position).toBe('');
    expect(handle(container)).toBeNull();
  });

  it('renders floating at fixed viewport coordinates with an explicit handle', async () => {
    const { container } = await renderFloating({ position: { x: 40, y: 60 } });
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
    expect(toolbar(container).style.position).toBe('fixed');
    expect(toolbar(container).style.left).toBe('40px');
    expect(toolbar(container).style.top).toBe('60px');
    expect(handle(container)).not.toBeNull();
  });

  /** UX-2A-ii-a — the handle is compact and grabbable; its semantics are the released ones. */
  it('gives the handle a compact hit area and a grab cursor', async () => {
    const { container } = await renderFloating();
    const grip = handle(container)!;
    expect(grip.style.width).toBe('20px');
    expect(grip.style.height).toBe('28px');
    expect(grip.style.cursor).toBe('grab');
    expect(grip.getAttribute('role')).toBe('presentation');   // never a control
  });

  it('moves only through the handle, and only while a drag is in progress', async () => {
    const onPositionChange = vi.fn();
    const { container } = await renderFloating({ onPositionChange });

    // A move with no drag in progress changes nothing.
    await act(async () => { window.dispatchEvent(pointer('pointermove', 500, 400)); });
    expect(onPositionChange).not.toHaveBeenCalled();

    // Pressing a normal control must never start a drag.
    await act(async () => { button(container, 'Step Backward')!.dispatchEvent(pointer('pointerdown', 100, 100)); });
    await act(async () => { window.dispatchEvent(pointer('pointermove', 520, 410)); });
    expect(onPositionChange).not.toHaveBeenCalled();

    await act(async () => { handle(container)!.dispatchEvent(pointer('pointerdown', 45, 65)); });
    await act(async () => { window.dispatchEvent(pointer('pointermove', 245, 265)); });
    expect(onPositionChange).toHaveBeenCalledTimes(1);
    // The toolbar moves by the pointer's delta, keeping the grab point under the
    // cursor: press at (45,65) then move to (245,265) shifts it by (200,200).
    expect(onPositionChange.mock.calls[0][0]).toEqual({ x: 200, y: 200 });

    await act(async () => { window.dispatchEvent(pointer('pointerup', 245, 265)); });
    onPositionChange.mockClear();
    await act(async () => { window.dispatchEvent(pointer('pointermove', 600, 600)); });
    expect(onPositionChange).not.toHaveBeenCalled();
  });

  it('clamps a drag inside the viewport', async () => {
    // A smaller desktop viewport, still comfortably above the threshold, so
    // the strip floats on its own and the clamp has real edges to bind against.
    setViewport(1000, 700); setMediaWidth(1000);
    const onPositionChange = vi.fn();
    const { container } = await render({ onPositionChange });
    await act(async () => { handle(container)!.dispatchEvent(pointer('pointerdown', 0, 0)); });
    await act(async () => { window.dispatchEvent(pointer('pointermove', 5000, 4000)); });
    const clamped = onPositionChange.mock.calls[0][0] as { x: number; y: number };
    expect(clamped.x).toBeLessThanOrEqual(1000);
    expect(clamped.y).toBeLessThanOrEqual(700);

    onPositionChange.mockClear();
    await act(async () => { window.dispatchEvent(pointer('pointermove', -500, -500)); });
    const floored = onPositionChange.mock.calls[0][0] as { x: number; y: number };
    expect(floored.x).toBeGreaterThanOrEqual(0);
    expect(floored.y).toBeGreaterThanOrEqual(0);
  });

  /*
   * B2d Phase 9B. These assert COORDINATES ONLY. jsdom paints nothing, so they
   * cannot and do not claim the Header stops covering the toolbar or that Quick
   * Trade is visually uncovered — only browser re-acceptance proves that.
   */
  it('floors a drag at the safe top so the handle cannot go under the Header', async () => {
    // A smaller desktop viewport, still comfortably above the threshold, so
    // the strip floats on its own and the clamp has real edges to bind against.
    setViewport(1000, 700); setMediaWidth(1000);
    const onPositionChange = vi.fn();
    const { container } = await render({ onPositionChange });
    await act(async () => { handle(container)!.dispatchEvent(pointer('pointerdown', 0, 0)); });
    await act(async () => { window.dispatchEvent(pointer('pointermove', 400, -900)); });
    const floored = onPositionChange.mock.calls[0][0] as { x: number; y: number };
    expect(floored.y).toBe(REPLAY_FLOATING_SAFE_TOP_PX);
    expect(floored.y).toBeGreaterThan(54);
  });

  it('still allows a drag below the safe top to keep its exact Y', async () => {
    // A smaller desktop viewport, still comfortably above the threshold, so
    // the strip floats on its own and the clamp has real edges to bind against.
    setViewport(1000, 700); setMediaWidth(1000);
    const onPositionChange = vi.fn();
    const { container } = await render({ onPositionChange });
    await act(async () => { handle(container)!.dispatchEvent(pointer('pointerdown', 0, 0)); });
    await act(async () => { window.dispatchEvent(pointer('pointermove', 300, 400)); });
    expect(onPositionChange.mock.calls[0][0]).toEqual({ x: 300, y: 400 });
  });

  it('keeps released right and bottom clamping alongside the safe top', async () => {
    // A smaller desktop viewport, still comfortably above the threshold, so
    // the strip floats on its own and the clamp has real edges to bind against.
    setViewport(1000, 700); setMediaWidth(1000);
    const onPositionChange = vi.fn();
    const { container } = await render({ onPositionChange });
    await act(async () => { handle(container)!.dispatchEvent(pointer('pointerdown', 0, 0)); });
    await act(async () => { window.dispatchEvent(pointer('pointermove', 5000, 4000)); });
    const clamped = onPositionChange.mock.calls[0][0] as { x: number; y: number };
    expect(clamped.x).toBeLessThanOrEqual(1000);
    expect(clamped.y).toBeLessThanOrEqual(700);
    expect(clamped.y).toBeGreaterThanOrEqual(REPLAY_FLOATING_SAFE_TOP_PX);
  });

  it('removes its pointer listeners on unmount', async () => {
    const onPositionChange = vi.fn();
    const view = await renderFloating({ onPositionChange });
    await act(async () => { handle(view.container)!.dispatchEvent(pointer('pointerdown', 45, 65)); });
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
    await act(async () => { window.dispatchEvent(pointer('pointermove', 300, 300)); });
    expect(onPositionChange).not.toHaveBeenCalled();
  });
});

/**
 * UX-2A-ii-b2 — AUTOMATIC RESPONSIVE PRESENTATION.
 *
 * This describe replaces the released "narrow viewport rule", which existed to
 * OVERRIDE a user's Float request on a viewport too small to honour it. There is
 * no request to override any more: the viewport is the whole rule, so what these
 * assert is not a correction but the mode itself.
 */
describe('ReplayToolbar — automatic responsive presentation', () => {
  it('mounts floating, with a grip, at or above the threshold', async () => {
    const { container } = await renderFloating();
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
    expect(toolbar(container).style.position).toBe('fixed');
    expect(handle(container)).not.toBeNull();
  });

  it('mounts docked, with no grip, below the threshold', async () => {
    const { container } = await renderDocked();
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
    expect(toolbar(container).style.position).toBe('');
    expect(handle(container)).toBeNull();
  });

  /** No user action of any kind is involved in either direction. */
  it('docks automatically when the viewport crosses below the threshold', async () => {
    const view = await renderFloating();
    expect(toolbar(view.container).style.position).toBe('fixed');

    setViewport(500);
    await crossBreakpoint(500);
    expect(toolbar(view.container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
    expect(handle(view.container)).toBeNull();
  });

  it('floats automatically when the viewport crosses back above the threshold', async () => {
    const view = await renderDocked();
    expect(handle(view.container)).toBeNull();

    setViewport(1200);
    await crossBreakpoint(1200);
    expect(toolbar(view.container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
    expect(toolbar(view.container).style.position).toBe('fixed');
    expect(handle(view.container)).not.toBeNull();
  });

  /** There is no mode control here, and there is none anywhere else either. */
  it('offers no Float or Dock action in either presentation', async () => {
    const docked = await renderDocked();
    expect(button(docked.container, 'Float')).toBeUndefined();
    expect(button(docked.container, 'Dock')).toBeUndefined();
    const floatingView = await renderFloating();
    expect(button(floatingView.container, 'Float')).toBeUndefined();
    expect(button(floatingView.container, 'Dock')).toBeUndefined();
  });
});

/**
 * UX-2A-ii-b2 — WHICH NUMBER THE BROWSER IS ACTUALLY ASKED FOR.
 *
 * The previous milestone measured the failure precisely: under Edge device
 * emulation the layout engine had reflowed to 400 px while `window.innerWidth`
 * still reported a stale 849. These tests encode that asymmetry directly — the
 * media width and the sampled width are set to DIFFERENT values, and the
 * layout engine must win.
 */
describe('ReplayToolbar — responsive value source', () => {
  it('follows the media query, not a stale innerWidth, when they disagree', async () => {
    setViewport(849);          // the stale sampled number from the real capture
    setMediaWidth(400);        // what the layout engine had already reflowed to
    const { container } = await render();
    expect(window.innerWidth).toBe(849);
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
    expect(handle(container)).toBeNull();
  });

  it('follows the media query when it reports wide and innerWidth reports narrow', async () => {
    setViewport(400);
    setMediaWidth(1400);
    const { container } = await render();
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
  });

  /**
   * The reactive half of the same defect: emulation applied to a mounted page
   * delivers NO resize event. Only `change` is dispatched below, so this fails
   * against a resize-only implementation.
   */
  it('reacts to a boundary crossing that delivers no resize event', async () => {
    const view = await renderFloating();
    expect(toolbar(view.container).getAttribute('data-replay-toolbar-mode')).toBe('floating');

    await crossBreakpoint(400);          // innerWidth deliberately left at 1400
    expect(window.innerWidth).toBe(1400);
    expect(toolbar(view.container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
  });

  /**
   * The fallback is a CAPABILITY fallback, not a preference: it applies only
   * where no evaluating media-query implementation exists at all, and it stays
   * reactive through `resize` when it does apply.
   */
  it('falls back to innerWidth only when no evaluating matchMedia exists', async () => {
    removeMatchMedia();
    setViewport(1400);
    const wide = await render();
    expect(toolbar(wide.container).getAttribute('data-replay-toolbar-mode')).toBe('floating');

    setViewport(500);
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(toolbar(wide.container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
  });

  /**
   * jsdom HAS a `matchMedia`, and it answers `false` to everything — including
   * a trivially true query. That must read as "cannot evaluate", not as "narrow
   * viewport", or every jsdom page would render docked at any width.
   */
  it('treats a non-evaluating matchMedia as absent rather than as narrow', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => Object.assign(new EventTarget(), { matches: false }),
    });
    setViewport(1400);
    const { container } = await render();
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
  });

  /** ONE threshold authority, inclusive, owned by the pure calculations module. */
  it('uses the single shared threshold, inclusive, on both sides', async () => {
    expect(FLOATING_MIN_VIEWPORT_WIDTH).toBe(768);

    setViewport(FLOATING_MIN_VIEWPORT_WIDTH - 1);
    setMediaWidth(FLOATING_MIN_VIEWPORT_WIDTH - 1);
    const below = await render();
    expect(toolbar(below.container).getAttribute('data-replay-toolbar-mode')).toBe('docked');

    setViewport(FLOATING_MIN_VIEWPORT_WIDTH);
    setMediaWidth(FLOATING_MIN_VIEWPORT_WIDTH);
    const at = await render();
    expect(toolbar(at.container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
  });

  it('stays floating across a resize that never crosses the threshold', async () => {
    const view = await renderFloating();
    setViewport(1200); setMediaWidth(1200);
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(toolbar(view.container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
    expect(handle(view.container)).not.toBeNull();
  });
});

/**
 * UX-2A-ii-b2 780 px FIX — a stored RIGHT-EDGE position meeting a smaller,
 * still-eligible viewport.
 *
 * jsdom computes no layout, so these deliberately do not assert measured pixels.
 * What they CAN prove is the two halves that together produced the browser
 * defect: the style rule that stops the strip wrapping, and the clamp
 * arithmetic that moves X left once the strip reports its true width. The pure
 * clamp is exercised against the real production helper in
 * `replayWorkspace.test.ts`; here it is exercised through the component's own
 * resize path, with the strip's intrinsic width stubbed in.
 */
describe('ReplayToolbar — stored right-edge position in the 780 px band', () => {
  /** The accepted floating geometry, which jsdom cannot produce on its own. */
  const COMPACT = { width: 328, height: 38 };

  function stubCompactStrip() {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const compact = this.hasAttribute('data-replay-toolbar');
      return {
        left: 0, top: 0, right: 0, bottom: 0, x: 0, y: 0,
        width: compact ? COMPACT.width : 0,
        height: compact ? COMPACT.height : 0,
        toJSON: () => ({}),
      } as DOMRect;
    });
  }

  /**
   * C — the exact reproduced case: x = 596 stored, viewport shrinks to 780 while
   * still above the threshold. X must be pulled left so the WHOLE row fits; Y is
   * legal here and must be left alone.
   */
  it('clamps X left and preserves Y when the viewport shrinks to 780', async () => {
    stubCompactStrip();
    const onPositionChange = vi.fn();
    setViewport(1400); setMediaWidth(1400);
    await render({ position: { x: 596, y: 480 }, onPositionChange });

    setViewport(780, 900); setMediaWidth(780);
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });

    expect(onPositionChange).toHaveBeenCalledTimes(1);
    // 780 - 328 - 4 = 448. With the released wrap rule the strip measured 179
    // and this arithmetic produced 597, which left x = 596 untouched.
    expect(onPositionChange).toHaveBeenCalledWith({ x: 448, y: 480 });
  });

  /** D — at the same eligible width the strip stays floating and single-row. */
  it('stays floating and single-row at an eligible 780 px viewport', async () => {
    stubCompactStrip();
    setViewport(780, 900); setMediaWidth(780);
    const { container } = await render({ position: { x: 596, y: 480 } });
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('floating');
    expect(toolbar(container).style.flexWrap).toBe('nowrap');
    expect(handle(container)).not.toBeNull();
  });

  /** A position that already fits is left exactly alone — clamp, not re-centre. */
  it('leaves a position that already fits untouched', async () => {
    stubCompactStrip();
    const onPositionChange = vi.fn();
    setViewport(1400); setMediaWidth(1400);
    await render({ position: { x: 100, y: 480 }, onPositionChange });

    setViewport(780, 900); setMediaWidth(780);
    await act(async () => { window.dispatchEvent(new window.Event('resize')); });
    expect(onPositionChange).toHaveBeenCalledWith({ x: 100, y: 480 });
  });

  /** E — below the threshold the docked wrap safety valve is still available. */
  it('returns the docked wrap safety valve below the threshold', async () => {
    stubCompactStrip();
    setViewport(400, 900); setMediaWidth(400);
    const { container } = await render({ position: { x: 596, y: 480 } });
    expect(toolbar(container).getAttribute('data-replay-toolbar-mode')).toBe('docked');
    expect(toolbar(container).style.flexWrap).toBe('wrap');
    expect(toolbar(container).style.maxWidth).toBe('max-content');
    expect(handle(container)).toBeNull();
  });
});

/**
 * UX-2A-ii-b2 — FIRST PLACEMENT, and everything that must NOT re-trigger it.
 *
 * `position === null` is the only condition that derives, so these prove both
 * halves: that an unplaced desktop strip lands bottom-centre on the chart, and
 * that nothing which happens afterwards moves it back there.
 */
describe('ReplayToolbar — bottom-centre first placement', () => {
  it('derives a bottom-centre position from the chart region when unplaced', async () => {
    const chartAnchorRef = installMeasurableLayout();
    const onPositionChange = vi.fn();
    setViewport(1400); setMediaWidth(1400);
    await render({ position: null, chartAnchorRef, onPositionChange });

    expect(onPositionChange).toHaveBeenCalledTimes(1);
    expect(onPositionChange).toHaveBeenCalledWith({
      // Centred on the chart region, not on the viewport.
      x: CHART_RECT.left + (CHART_RECT.width - STRIP_SIZE.width) / 2,
      // Above the reserved time-scale row, with the bottom clearance kept clear.
      y: CHART_RECT.top + CHART_RECT.height
        - REPLAY_TIME_SCALE_RESERVE_PX - REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX - STRIP_SIZE.height,
    });
  });

  it('never derives again once a position is stored', async () => {
    const chartAnchorRef = installMeasurableLayout();
    const onPositionChange = vi.fn();
    setViewport(1400); setMediaWidth(1400);
    const view = await render({ position: { x: 500, y: 300 }, chartAnchorRef, onPositionChange });
    expect(onPositionChange).not.toHaveBeenCalled();
    expect(toolbar(view.container).style.left).toBe('500px');

    // A Focus toggle re-renders the same strip; placement must not restart.
    await view.rerender({ position: { x: 500, y: 300 } });
    expect(onPositionChange).not.toHaveBeenCalled();
  });

  /** A docked strip has nowhere to float, so it must not place anything. */
  it('derives nothing while docked, even with a measurable chart', async () => {
    const chartAnchorRef = installMeasurableLayout();
    const onPositionChange = vi.fn();
    setViewport(600); setMediaWidth(600);
    await render({ position: null, chartAnchorRef, onPositionChange });
    expect(onPositionChange).not.toHaveBeenCalled();
  });

  /**
   * The narrow → desktop return. The stored position is what renders; nothing
   * re-centres, because a stored position is never null.
   */
  it('restores a stored position when the viewport returns to desktop', async () => {
    const chartAnchorRef = installMeasurableLayout();
    const onPositionChange = vi.fn();
    setViewport(600); setMediaWidth(600);
    const view = await render({ position: { x: 640, y: 300 }, chartAnchorRef, onPositionChange });
    expect(toolbar(view.container).getAttribute('data-replay-toolbar-mode')).toBe('docked');

    setViewport(1400);
    await crossBreakpoint(1400);
    expect(toolbar(view.container).style.left).toBe('640px');
    expect(toolbar(view.container).style.top).toBe('300px');
    expect(onPositionChange).not.toHaveBeenCalled();
  });

  /**
   * UX-2A-ii-b2 §20 — the LAST-RESORT fallback, and it is only that. It applies
   * where the chart region measures to nothing, which under jsdom is everywhere
   * unless a layout is stubbed in, and it is deliberately not asserted anywhere
   * as the normal desktop placement.
   */
  it('falls back to the released constant when the chart cannot be measured', async () => {
    const onPositionChange = vi.fn();
    setViewport(1400); setMediaWidth(1400);
    await render({ position: null, onPositionChange });
    expect(onPositionChange).toHaveBeenCalledWith({ x: 24, y: REPLAY_FLOATING_SAFE_TOP_PX });
  });
});

/**
 * UX-2A-ii-b1 — the FROZEN PHYSICAL ORDER and the icon faces.
 *
 * The strip's left-to-right sequence is a product decision, not a layout
 * detail, so it is asserted as a physical fact: DOM order IS the rendered
 * order, because the implementation uses plain LTR flex with no
 * `direction: rtl`, no `row-reverse` and no `order:` property. That equality
 * is what keeps tab order and screen-reader order matching what is on screen,
 * and these tests fail if any of those diverge.
 */
describe('ReplayToolbar — frozen physical order and icon faces', () => {
  it('puts the drag handle at the FAR LEFT and Select Bar at the FAR RIGHT', async () => {
    const { container } = await renderFloating();
    const strip = toolbar(container);
    const names = primaryControls(container);
    expect(names[0]).toBe('Step Backward');
    expect(names[names.length - 1]).toBe('Select Bar');

    // The handle is not a control, so it sits outside the six — but it must be
    // the FIRST child of the strip, which is what makes it physically far left.
    const firstChild = strip.children[0] as HTMLElement;
    expect(firstChild.hasAttribute('data-replay-toolbar-handle')).toBe(true);
    // ...and Select Bar must live in the LAST child group.
    const lastChild = strip.children[strip.children.length - 1] as HTMLElement;
    expect(lastChild.dataset.replayToolbarGroup).toBe('selection');
    expect(lastChild.contains(button(container, 'Select Bar')!)).toBe(true);
  });

  /** Docked has no handle, so the transport itself must lead. */
  it('leads with Step Backward when docked, where no handle exists', async () => {
    const { container } = await renderDocked();
    const strip = toolbar(container);
    expect(handle(container)).toBeNull();
    expect((strip.children[0] as HTMLElement).dataset.replayToolbarGroup).toBe('transport');
    expect(primaryControls(container)[0]).toBe('Step Backward');
  });

  it('achieves that order without RTL, row-reverse or CSS order hacks', async () => {
    const { container } = await renderFloating();
    const strip = toolbar(container);
    expect(strip.style.flexDirection).not.toBe('row-reverse');
    expect(strip.style.direction).toBe('');
    for (const node of Array.from(strip.querySelectorAll<HTMLElement>('*'))) {
      expect(node.style.order).toBe('');
      expect(node.style.flexDirection).not.toBe('row-reverse');
      expect(node.style.direction).toBe('');
    }
  });

  /**
   * UX-2A-ii-b1 STEP-BACKWARD CORRECTION.
   *
   * The approved visual is `◀|` — triangle pointing LEFT with the bar on the
   * RIGHT — NOT the conventional media-player `|◀`. Both step glyphs therefore
   * carry their bar at the SAME x; only the triangle direction differs. The
   * released icon drew the bar on the left, so this asserts the corrected art
   * and fails if anyone "fixes" it back to the conventional mirror.
   */
  it('draws Step Backward as ◀| with the bar on the RIGHT', async () => {
    const { container } = await render();
    const svg = button(container, 'Step Backward')!.querySelector('svg')!;
    const bar = svg.querySelector('rect')!;
    const triangle = svg.querySelector('path')!;
    expect(bar.getAttribute('x')).toBe('11.2');                 // bar on the RIGHT
    // Triangle starts at its right edge and runs LEFT to the apex.
    expect(triangle.getAttribute('d')).toBe('M10.5 3.2v9.6l-7-4.8z');
  });

  it('draws Step Forward as ▶| with the bar also on the RIGHT', async () => {
    const { container } = await render();
    const svg = button(container, 'Step Forward')!.querySelector('svg')!;
    expect(svg.querySelector('rect')!.getAttribute('x')).toBe('11.2');
    expect(svg.querySelector('path')!.getAttribute('d')).toBe('M3.5 3.2v9.6l7-4.8z');
  });

  /** The two step glyphs are distinguished ONLY by triangle direction. */
  it('gives both step glyphs the same bar position', async () => {
    const { container } = await render();
    const barX = (label: string) => button(container, label)!
      .querySelector('svg')!.querySelector('rect')!.getAttribute('x');
    expect(barX('Step Backward')).toBe(barX('Step Forward'));
  });

  /**
   * The released handle rendered a literal U+283F braille character, whose glyph
   * varies by OS font and can fall back to tofu. It must now be drawn.
   */
  it('draws the drag grip as dots rather than a braille character', async () => {
    const { container } = await renderFloating();
    const grip = handle(container)!;
    expect(grip.querySelector('svg')).not.toBeNull();
    expect(grip.querySelectorAll('circle')).toHaveLength(6);
    expect(grip.textContent).not.toContain('⠿');
    expect(grip.textContent?.trim()).toBe('');
  });

  it('gives every icon and value control a truthful native title', async () => {
    const { container } = await renderFloating();
    for (const label of ['Select Bar', 'Step Forward', 'Play', 'Step Backward']) {
      expect(button(container, label)!.getAttribute('title'), label).toBe(label);
      expect(button(container, label)!.getAttribute('aria-label'), label).toBe(label);
    }
    // The selects carry no visible caption, so the tooltip rides the wrapper.
    for (const name of ['Speed', 'Timeframe']) {
      const marker = container.querySelector<HTMLElement>(`[data-replay-primary-control="${name}"]`)!;
      expect(marker.getAttribute('title'), name).toBe(name);
    }
    expect(handle(container)!.getAttribute('title')).toBe('Move Replay Controls');
  });

  it('renders the playing face with a truthful title too', async () => {
    const { container } = await render({ snapshot: snapshotOf({ playState: 'playing' }) });
    const control = button(container, 'Pause')!;
    expect(control.getAttribute('title')).toBe('Pause');
    expect(control.getAttribute('aria-label')).toBe('Pause');
    expect(button(container, 'Play')).toBeUndefined();
  });

  it('shows no visible text anywhere in the strip', async () => {
    const { container } = await renderFloating();
    for (const control of Array.from(toolbar(container).querySelectorAll('button'))) {
      expect(control.textContent?.trim()).toBe('');
    }
    expect(handle(container)!.textContent?.trim()).toBe('');
  });
});
