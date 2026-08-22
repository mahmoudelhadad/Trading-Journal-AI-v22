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
import { ReplayTimeReadout } from './ReplayTimeReadout.js';

/** Winter, so the expected abbreviation is the standard-time one. */
const T0 = Date.parse('2016-03-01T14:40:00Z');

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function render(nowUtcMs = T0) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(<ReplayTimeReadout nowUtcMs={nowUtcMs} />);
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
 * THE VALUE CONTRACT.
 *
 * UX-4R took this element out of the plot, which retired the reason these three
 * were once about protecting the chart from a dead zone. They are kept because
 * they still state the truth about what this element is: a value to read, never
 * a target to hit, never a string to drag-select, and never a source of visible
 * movement while the transport runs.
 */
describe('ReplayTimeReadout — value behaviour', () => {
  it('is not a pointer target', async () => {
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
 * UX-4R — THE STATUS-LINE CONTRACT.
 *
 * UX-3 placed this label inside the plot and needed three pieces of geometry to
 * survive there: an absolute position, a bottom offset composed from the
 * time-scale reserve, and a right offset carrying the live price-scale width so
 * the tail did not sit on the axis labels. Manual acceptance rejected the
 * placement itself, and all three went with it.
 *
 * What replaces them is the absence of geometry: the label is now flow content
 * in the chart status row, which the page right-aligns. These assertions exist
 * so the overlay cannot quietly come back — a reintroduced `position: absolute`
 * here would put the label back on the candles.
 */
describe('ReplayTimeReadout — status-line placement', () => {
  it('is flow content, not a positioned overlay', async () => {
    const { readout } = await render();
    expect(readout.style.position).toBe('');
  });

  it('carries no plot-relative offsets', async () => {
    const { readout } = await render();
    expect(readout.style.bottom).toBe('');
    expect(readout.style.right).toBe('');
    expect(readout.style.top).toBe('');
    expect(readout.style.left).toBe('');
  });

  /*
   * It no longer competes for a layer with anything, because it no longer
   * paints over anything.
   */
  it('joins no overlay layer', async () => {
    const { readout } = await render();
    expect(readout.style.zIndex).toBe('');
  });

  /*
   * The translucent floor existed only to keep the label legible with candles
   * passing under it. Below the time scale there is nothing to read through, and
   * a background here would just draw a box around a status value.
   */
  it('needs no floor to stay legible', async () => {
    const { readout } = await render();
    expect(readout.style.background).toBe('');
    expect(readout.style.borderRadius).toBe('');
  });

  /*
   * The alignment that puts this under the chart's right edge belongs to the
   * page's status row, not to this component — so this component must not
   * carry a competing one. `pages/Replay.test.tsx` owns the row assertion.
   */
  it('leaves alignment to the row that owns it', async () => {
    const { readout } = await render();
    expect(readout.style.marginLeft).toBe('');
    expect(readout.style.textAlign).toBe('');
  });
});
