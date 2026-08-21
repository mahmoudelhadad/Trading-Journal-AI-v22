import type { CSSProperties } from 'react';
import { formatReplayStatusTime } from '@calculations/displayTime.js';
import {
  REPLAY_TIME_SCALE_RESERVE_PX, REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX,
} from '@calculations/replayWorkspace.js';
import { COLORS as C } from '@constants/lists.js';

/**
 * components/replay/ReplayTimeReadout.tsx
 *
 * Replay UX Refresh UX-3 — the FINAL Replay status time.
 *
 * ── WHAT CHANGED ───────────────────────────────────────────────
 * The released readout printed a ~53 character line pairing a New York clock
 * with the raw UTC instant — a developer's string in a user's workspace. It was
 * parked in the secondary controls through UX-2A precisely because nothing that
 * long could sit anywhere better. This phase gives it its final form and its
 * final home: a compact `Mar 01, 2016 · 09:40 EST` label in the bottom-right
 * corner of the chart it describes.
 *
 * ── WHAT THIS COMPONENT IS NOT ─────────────────────────────────
 * Not a control, and not a second clock. It formats nothing itself: the whole
 * conversion belongs to `@calculations/displayTime.js`, which owns the single
 * `America/New_York` authority, so no timezone rule is restated in React. It
 * reads one canonical UTC instant and renders it. Nothing here navigates,
 * parses, persists or is clickable.
 *
 * ── WHY THE ISO INSTANT SURVIVES, INVISIBLY ────────────────────
 * The exact instant did not stop mattering just because it stopped being
 * decoration. `<time dateTime>` is the semantic home for it: machine-readable,
 * unambiguous across the DST fall-back hour, and worth zero visible characters.
 * A `title` tooltip was rejected deliberately — a tooltip needs pointer events,
 * and this element must not have any (see POSITION below).
 *
 * ── POSITION: AN OVERLAY THAT MUST NOT BE FELT ─────────────────
 * The element sits above the chart plot, so it is `pointerEvents: 'none'`. That
 * is a correctness requirement, not polish: without it the corner would become a
 * dead zone that swallows the Select Bar scissors cursor and click, the
 * right-click context menu and the crosshair. The chart's own mouse contract is
 * UX-2B's and stays exactly as accepted — this label is invisible to it.
 *
 * Placement reuses the two accepted geometry constants rather than restating
 * their sum: the same reserve the floating transport clears the native time
 * scale by is the one that keeps this label from reading as an extra axis tick.
 *
 * ── HORIZONTAL: THE PLOT ENDS BEFORE THE WRAPPER DOES ──────────
 * The first UX-3 placement anchored 8 px from the chart-region wrapper's right
 * edge, and Edge acceptance found the trailing timezone sitting in the right
 * price scale. The wrapper bounds the whole chart widget, plot AND axis, so its
 * edge was never the plot's edge. `rightScaleWidthPx` is the difference,
 * measured by the library itself, and the 8 px survives unchanged as what it
 * always was: the gap. A hidden scale reports 0 and the placement collapses
 * back to a plain `right: 8`, so the original behaviour is now the degenerate
 * case rather than a special one.
 */
const READOUT: CSSProperties = {
  position: 'absolute',
  // 28 + 8. Composed, never written as 36: the time-scale reserve and the
  // clearance are the accepted authorities, and a literal here could silently
  // drift away from the transport that clears the same axis.
  bottom: REPLAY_TIME_SCALE_RESERVE_PX + REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX,
  // The Quick Trade overlay's layer. Both are chart furniture and neither can
  // overlap the other, so they share one value; the floating transport stays
  // above both at its own accepted z-index, which this phase does not touch.
  zIndex: 2,
  pointerEvents: 'none', userSelect: 'none',
  color: C.dim, fontFamily: 'monospace', fontSize: 12,
  // The clock changes every published cursor. Tabular figures and `nowrap`
  // together are what stop that from being visible as movement.
  whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums',
  // Candles pass under this corner, so the label needs a floor to stay legible.
  // The released Quick Trade overlay's translucent background, deliberately
  // WITHOUT its border: this is status, and a second bordered box in the same
  // chart would read as a second control.
  background: 'rgba(13, 20, 33, 0.88)',
  borderRadius: 6, padding: '2px 6px',
};

/**
 * The accessible name carries the VALUE, not just the role. A static
 * "Replay time" would announce the one thing a screen-reader user already knows
 * and hide the one thing they asked for.
 *
 * No `aria-live`, no `role="status"` and no `tabIndex`, all on purpose: this
 * value changes on every published cursor and continuously during playback, so
 * announcing it automatically would produce an unusable stream. It stays a
 * quiet value that is read on demand.
 */
/** The intentional gap between the label and whatever sits to its right. */
const READOUT_GAP_PX = 8;

export interface ReplayTimeReadoutProps {
  nowUtcMs: number;
  /**
   * The chart's CURRENT right price-scale width, straight from the library. Not
   * a constant and not a guess: it re-measures with the axis labels, so this
   * component simply adds it to the gap and never learns why it changed. 0 is a
   * real value meaning the scale is hidden.
   */
  rightScaleWidthPx?: number;
}

export function ReplayTimeReadout({ nowUtcMs, rightScaleWidthPx = 0 }: ReplayTimeReadoutProps) {
  const text = formatReplayStatusTime(nowUtcMs);
  return <time data-replay-time-readout="" dateTime={new Date(nowUtcMs).toISOString()}
    aria-label={`Replay time: ${text}`}
    style={{ ...READOUT, right: READOUT_GAP_PX + rightScaleWidthPx }}>{text}</time>;
}
