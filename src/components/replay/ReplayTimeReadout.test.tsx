// @vitest-environment jsdom
/**
 * components/replay/ReplayTimeReadout.test.tsx
 *
 * Replay UX Refresh UX-3 — the FINAL compact Replay status time.
 *
 * jsdom proves the semantic element, the accessible name, the formatter the
 * component delegates to, and the declared style contract that keeps this
 * overlay from interfering with the chart underneath it. It proves NOTHING
 * about whether the label is legible over candles, whether it visually clears
 * the native time scale, or whether the floating transport overlaps it — jsdom
 * composites nothing and reports zero-size rects. Those are Manual Edge
 * Acceptance questions and are deliberately not asserted here.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { formatReplayStatusTime } from '@calculations/displayTime.js';
import {
  REPLAY_TIME_SCALE_RESERVE_PX, REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX,
} from '@calculations/replayWorkspace.js';
import { ReplayTimeReadout } from './ReplayTimeReadout.js';

/** Winter, so the expected abbreviation is the standard-time one. */
const T0 = Date.parse('2016-03-01T14:40:00Z');

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function render(nowUtcMs = T0, rightScaleWidthPx?: number) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(<ReplayTimeReadout nowUtcMs={nowUtcMs} rightScaleWidthPx={rightScaleWidthPx} />);
  });
  return { container, readout: container.querySelector<HTMLElement>('[data-replay-time-readout]')! };
}

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => { entry.root.unmount(); });
    entry.container.remove();
  }
  document.body.innerHTML = '';
});

/**
 * IDENTITY. The released page suite located this component by its inline
 * `fontFamily: monospace`, which made a font choice load-bearing: any restyle
 * would have silently emptied the selector and turned "exactly one readout"
 * into a vacuous truth. The stable attribute replaces that, and asserting it
 * here is what lets every other suite rely on it.
 */
describe('ReplayTimeReadout — identity and semantics', () => {
  it('renders one stably-identified element', async () => {
    const { container } = await render();
    expect(container.querySelectorAll('[data-replay-time-readout]')).toHaveLength(1);
  });

  it('is a semantic time element', async () => {
    const { readout } = await render();
    expect(readout.tagName).toBe('TIME');
  });

  it('shows the compact status format and nothing else', async () => {
    const { readout } = await render();
    expect(readout.textContent).toBe(formatReplayStatusTime(T0));
    expect(readout.textContent).toBe('Mar 01, 2016 · 09:40 EST');
  });

  it('tracks the cursor it is given', async () => {
    const { readout } = await render(Date.parse('2026-08-14T22:36:00.000Z'));
    expect(readout.textContent).toBe('Aug 14, 2026 · 18:36 EDT');
  });

  /*
   * The exact instant did not stop mattering when it stopped being visible.
   * `dateTime` is where it lives now: machine-readable, unambiguous across the
   * DST fall-back hour, and worth zero visible characters.
   */
  it('keeps the canonical UTC instant machine-readable but invisible', async () => {
    const { readout } = await render();
    expect(readout.getAttribute('datetime')).toBe(new Date(T0).toISOString());
    expect(readout.textContent).not.toContain('Z');
    expect(readout.textContent).not.toContain('T14:40');
  });
});

describe('ReplayTimeReadout — accessibility', () => {
  /*
   * The accessible name carries the VALUE. A static "Replay time" would announce
   * the one thing the user already knows and hide the one thing they asked for.
   */
  it('names itself with the current value, not just its role', async () => {
    const { readout } = await render();
    expect(readout.getAttribute('aria-label')).toBe('Replay time: Mar 01, 2016 · 09:40 EST');
    expect(readout.getAttribute('aria-label')).toContain(formatReplayStatusTime(T0));
  });

  /*
   * THE ANNOUNCEMENT CONTRACT. This value changes on every published cursor and
   * continuously during playback. A live region would turn that into an
   * unusable stream, so its ABSENCE is a positive requirement, not an omission.
   */
  it('never announces itself automatically', async () => {
    const { readout } = await render();
    expect(readout.getAttribute('aria-live')).toBeNull();
    expect(readout.getAttribute('role')).toBeNull();
  });

  it('is not focusable', async () => {
    const { readout } = await render();
    expect(readout.getAttribute('tabindex')).toBeNull();
  });
});

/**
 * THE OVERLAY CONTRACT.
 *
 * These are correctness assertions, not decoration. The element paints over the
 * chart plot, so anything it captures is something the chart loses.
 */
describe('ReplayTimeReadout — overlay behaviour', () => {
  /*
   * Without this the bottom-right corner becomes a dead zone that swallows the
   * UX-2B scissors cursor and Select Bar click, the right-click context menu and
   * the crosshair. It is also why the removed ISO tail did NOT become a `title`
   * tooltip: a tooltip needs the pointer events this element must not have.
   */
  it('lets every pointer event through to the chart', async () => {
    const { readout } = await render();
    expect(readout.style.pointerEvents).toBe('none');
  });

  it('is not selectable text', async () => {
    const { readout } = await render();
    expect(readout.style.userSelect).toBe('none');
  });

  /* Playback must not be visible as movement. */
  it('declares the no-jitter typography', async () => {
    const { readout } = await render();
    expect(readout.style.whiteSpace).toBe('nowrap');
    expect(readout.style.fontVariantNumeric).toBe('tabular-nums');
  });
});

/**
 * PLACEMENT. Asserted as a COMPOSITION of the accepted constants rather than as
 * the number 36: the point of the contract is that this label and the floating
 * transport clear the same native time scale by the same reserve, and a literal
 * would let the two drift apart without any test noticing.
 */
describe('ReplayTimeReadout — placement contract', () => {
  it('anchors to its positioning context, not the viewport', async () => {
    const { readout } = await render();
    expect(readout.style.position).toBe('absolute');
  });

  it('clears the time scale by the shared reserve', async () => {
    const { readout } = await render();
    expect(readout.style.bottom)
      .toBe(`${REPLAY_TIME_SCALE_RESERVE_PX + REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX}px`);
    expect(readout.style.bottom).toBe('36px');   // the constants' current value
  });

  /*
   * UX-3 fix — THE HORIZONTAL RESERVE.
   *
   * The first placement put the label 8 px from the chart WRAPPER's right edge,
   * which is outside the right price scale, so its tail sat over the axis
   * labels. The scale's own measured width is now added to that gap.
   *
   * These assert arithmetic and nothing else. A realistic scale width is
   * text-derived and belongs to the library, so pinning one here would be
   * testing font metrics rather than this component.
   */
  it('falls back to the plain gap when no scale width is supplied', async () => {
    const { readout } = await render();
    expect(readout.style.right).toBe('8px');
  });

  it('treats a hidden scale (zero width) as the plain gap', async () => {
    const { readout } = await render(T0, 0);
    expect(readout.style.right).toBe('8px');
  });

  it('reserves the scale width plus the gap', async () => {
    const { readout } = await render(T0, 60);
    expect(readout.style.right).toBe('68px');
  });

  it('follows any width the chart reports', async () => {
    expect((await render(T0, 74)).readout.style.right).toBe('82px');
    expect((await render(T0, 41.5)).readout.style.right).toBe('49.5px');
  });

  /* The Quick Trade overlay's layer: both are chart furniture, and the accepted
     floating transport stays above both at its own z-index. */
  it('joins the chart-overlay layer', async () => {
    const { readout } = await render();
    expect(readout.style.zIndex).toBe('2');
  });
});
