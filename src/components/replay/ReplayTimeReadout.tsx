import type { CSSProperties } from 'react';
import { formatReplayStatusTime } from '@calculations/displayTime.js';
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
 * ── UX-4R — IT LEFT THE PLOT ───────────────────────────────────
 * UX-3 put this label in the bottom-right corner OF THE PLOT, floating over the
 * candles. Manual acceptance rejected that: a status value that sits on top of
 * the data is in the way of the data, however carefully it is placed, and the
 * translucent floor it needed to stay legible was the proof.
 *
 * Its final home is the chart's own STATUS LINE — a compact row below the time
 * scale, owned by `pages/Replay.tsx`, where the label is aligned right so it
 * still reads as belonging to the chart's right edge. Nothing overlaps anything:
 * the row is flow content, so the plot, the grid, the price labels and the time
 * labels are all untouched by it.
 *
 * WHAT THAT DELETED. Three things existed only because this was an overlay and
 * are gone with it: the absolute placement, the composed
 * `REPLAY_TIME_SCALE_RESERVE_PX + REPLAY_TOOLBAR_BOTTOM_CLEARANCE_PX` bottom
 * offset, and the `rightScaleWidthPx` prop that kept the label off the price
 * axis. A status line below the chart clears all three by construction, and
 * keeping the arithmetic "because UX-3 had it" would have been geometry with
 * nothing left to justify it. The chart's scale-width publication itself stays —
 * the settings corner consumes it now (see `ReplaySettings`).
 *
 * ── WHAT SURVIVED, DELIBERATELY ────────────────────────────────
 * `pointerEvents: 'none'` and `userSelect: 'none'` stay. They are no longer
 * protecting the plot from a dead zone — the label is out of the plot now — but
 * they still say the true thing about this element: it is a value to read, never
 * a target to hit or a string to drag-select, and a stray selection while
 * scrubbing the transport would be noise.
 *
 * `nowrap` and tabular figures stay for the original reason: the clock changes
 * on every published cursor and continuously during playback, and proportional
 * digits would make that visible as movement.
 */
/**
 * Flow content in the chart's status row — no `position`, no offsets, no
 * z-index, and no translucent floor. The floor existed to keep the label
 * legible with candles passing under it; below the time scale there is nothing
 * to read through, so a background here would only draw a box around a value.
 */
const READOUT: CSSProperties = {
  pointerEvents: 'none', userSelect: 'none',
  color: C.dim, fontFamily: 'monospace', fontSize: 12,
  whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums',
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
export interface ReplayTimeReadoutProps {
  nowUtcMs: number;
}

export function ReplayTimeReadout({ nowUtcMs }: ReplayTimeReadoutProps) {
  const text = formatReplayStatusTime(nowUtcMs);
  return <time data-replay-time-readout="" dateTime={new Date(nowUtcMs).toISOString()}
    aria-label={`Replay time: ${text}`} style={READOUT}>{text}</time>;
}
