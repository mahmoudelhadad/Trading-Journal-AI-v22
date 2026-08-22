import { useState, type CSSProperties, type ReactNode } from 'react';
import { parseReplayGoToTime } from '@calculations/displayTime.js';
import { COLORS as C } from '@constants/lists.js';

/**
 * components/replay/ReplayControls.tsx
 *
 * Replay UX Refresh UX-2A-ii-a — this module is now PRIMITIVES ONLY.
 *
 * It no longer renders a control surface of its own. The transport it used to
 * own (Play/Pause, Step Forward, speed, timeframe) moved into `ReplayToolbar`,
 * which is now the single compact PRIMARY strip; the Go To form moved to
 * `ReplaySecondaryControls` in UX-2A-i. What stays here is what BOTH of those
 * surfaces share, so exactly one definition of each survives:
 *
 *   `ReplayIconButton`   the compact icon-control primitive
 *   `REPLAY_ICONS`       the inline transport / navigation glyphs
 *   `submitReplayGoTo`   the one Go-To parse / submit authority
 *
 * The module is deliberately NOT deleted. Collapsing these three into their
 * consumers would fork the primitive and the parse authority across two
 * components, which is the duplication this file exists to prevent.
 */
/**
 * B2d Phase 9A — the compact chart-control primitive shared by the replay
 * transport and navigation controls.
 *
 * WHY LOCAL: the shared `ui/Button` renders no `title` and no `aria-label`
 * and has no rest-spread, so an icon-only face built on it would lose its
 * accessible name. Rather than widen a site-wide component for one surface,
 * the replay controls own this small primitive. It is a real `<button>`, so
 * keyboard activation and the disabled contract are the platform's, unchanged.
 *
 * The label is BOTH the hover tooltip (`title`) and the accessible name
 * (`aria-label`), so an icon-only control never becomes anonymous.
 */
export interface ReplayIconButtonProps {
  /** Hover tooltip AND accessible name. Never rendered as a visible text face. */
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  /** Subtle accent for the primary transport action. Presentation only. */
  accent?: boolean;
  /**
   * UX-2A-ii-b1 — ARMED/ON indication for a control that toggles a mode rather
   * than firing an action. PRESENTATION ONLY: it carries the same weight the
   * `primary` Button variant used to give Select Bar's text face, so an
   * icon-only toggle stays visibly distinguishable from its resting state. It
   * deliberately does NOT set `aria-pressed` — the accepted UX-1 rule that these
   * are action buttons with truthful names, not pressed/unpressed toggles, is
   * unchanged, and the armed fact is exposed through the owner's existing
   * `data-replay-active` attribute.
   */
  active?: boolean;
  /**
   * Replay UX Refresh UX-4 — DISCLOSURE STATE for a control that OWNS a popup.
   *
   * Optional and `undefined` by default, so `aria-expanded` is absent on every
   * released control: the transport buttons own no popup, and claiming a
   * collapsed disclosure for them would be a lie in the accessibility tree.
   * Only the Chart Settings gear passes it.
   *
   * This is deliberately NOT folded into `active`. `active` is an ARMED visual
   * (Select Bar), `expanded` is a semantic relationship to a surface; the gear
   * happens to want both, but a future armed control must not start announcing
   * a popup it does not have.
   */
  expanded?: boolean;
}

/**
 * Replay UX Refresh UX-4R — the icon control's own FOOTPRINT, exported.
 *
 * Published because the chart's scale corner has to be able to hold this
 * control when the price scale reports a width narrower than it (a hidden or
 * very narrow axis). The corner asks the control how big it is rather than
 * restating 28, so the two can never disagree. It is NOT a price-scale width
 * and must never be used as a stand-in for one.
 */
export const REPLAY_ICON_BUTTON_SIZE_PX = 28;

const ICON_BUTTON: CSSProperties = {
  width: REPLAY_ICON_BUTTON_SIZE_PX, height: REPLAY_ICON_BUTTON_SIZE_PX, padding: 0,
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  background: 'transparent', border: '1px solid transparent', borderRadius: 6,
  lineHeight: 0, transition: 'background 0.12s, color 0.12s, border-color 0.12s',
};

/**
 * UX-2A-ii-b1 tooltip fix — the TOOLTIP HOST.
 *
 * THE DEFECT: a browser suppresses hover events on a DISABLED form control, so
 * the native tooltip for `<button disabled title="…">` never paints. Manual Edge
 * review caught exactly this: every transport tooltip appeared except Step
 * Backward, which happened to be disabled at the time. The title value was
 * always correct — the title simply lived on the one element that cannot be
 * hovered, and its only ancestor was the plain group `<div>`, which carries no
 * title to fall back to.
 *
 * THE FIX: give every icon control a non-interactive host that also carries the
 * title. When the inner button is disabled, hit-testing resolves to this span
 * instead, and the browser finds the title here — the same mechanism that
 * already makes the Timeframe/Speed wrapper tooltips work.
 *
 * WHAT THIS IS NOT: it is not a fake-disabled control. The inner element stays a
 * real `<button disabled>`, so it remains unclickable, unfocusable and out of
 * the tab order by the platform's own rules — `aria-disabled` is deliberately
 * NOT used in its place. Tooltip availability is separated from action
 * availability; only the former changes.
 */
const TOOLTIP_HOST: CSSProperties = { display: 'inline-flex', flexShrink: 0 };

export function ReplayIconButton({
  label, icon, onClick, disabled = false, accent = false, active = false, expanded,
}: ReplayIconButtonProps) {
  const [hovered, setHovered] = useState(false);
  const interactive = !disabled;
  const restingBackground = active ? C.blue : 'transparent';
  /*
   * The title sits on BOTH. The button's copy serves the enabled case (and is
   * what every released test reads); the host's copy is what survives the
   * disabled case. They are the same string, and only the nearest one ever
   * resolves, so the two can never disagree or stack.
   *
   * The host is a bare `<span>`: no role, no tabIndex, no handlers, so it adds
   * no second control to the accessibility tree. `inline-flex` makes it hug the
   * 28x28 button exactly, so it becomes the flex item in place of the button
   * without changing size, gap or ordering.
   */
  return <span data-replay-icon-tooltip-host="" title={label} style={TOOLTIP_HOST}>
    <button type="button" title={label} aria-label={label}
      aria-expanded={expanded}
      onClick={onClick} disabled={disabled}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onBlur={() => setHovered(false)}
      style={{
        ...ICON_BUTTON,
        // Armed wins over accent: a control that is ON must not read as merely
        // emphasised. Disabled still wins over both.
        color: disabled ? C.dim : (active ? '#ffffff' : (accent ? C.blue : C.text)),
        background: interactive && hovered && !active ? C.border : restingBackground,
        borderColor: active ? C.blue : (interactive && hovered ? C.border : 'transparent'),
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
      }}>{icon}</button>
  </span>;
}

/**
 * Conventional transport / navigation glyphs, drawn inline so no icon package,
 * font or downloaded asset is introduced. `currentColor` lets one definition
 * serve the normal, accent and disabled states.
 */
const svg = (children: ReactNode) =>
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">{children}</svg>;

export const REPLAY_ICONS = {
  play: svg(<path d="M5 3.2v9.6l8-4.8z" fill="currentColor" />),
  pause: svg(<><rect x="4.2" y="3.2" width="2.6" height="9.6" rx="0.7" fill="currentColor" />
    <rect x="9.2" y="3.2" width="2.6" height="9.6" rx="0.7" fill="currentColor" /></>),
  /*
   * UX-2A-ii-b1 — the APPROVED step glyphs. Both carry their vertical bar on the
   * RIGHT; only the triangle's direction distinguishes them:
   *
   *   stepForward   ▶|   triangle points RIGHT, bar right
   *   stepBackward  ◀|   triangle points LEFT,  bar right
   *
   * This is a deliberate departure from conventional media-player art, which
   * mirrors the whole glyph and would render Step Backward as `|◀` — which is
   * exactly what the released icon did. The approved visual specification wins,
   * so the bar stays put at x=11.2 in BOTH and only the path is mirrored. Do not
   * "correct" this back to the conventional form.
   */
  stepForward: svg(<><path d="M3.5 3.2v9.6l7-4.8z" fill="currentColor" />
    <rect x="11.2" y="3.2" width="2.3" height="9.6" rx="0.7" fill="currentColor" /></>),
  stepBackward: svg(<><path d="M10.5 3.2v9.6l-7-4.8z" fill="currentColor" />
    <rect x="11.2" y="3.2" width="2.3" height="9.6" rx="0.7" fill="currentColor" /></>),
  undo: svg(<g fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 4.4h3.6a4.2 4.2 0 1 1 0 8.4H5.2" />
    <path d="M8.1 2.1 5.5 4.4l2.6 2.3" />
  </g>),
  redo: svg(<g fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10 4.4H6.4a4.2 4.2 0 1 0 0 8.4h4.4" />
    <path d="M7.9 2.1 10.5 4.4 7.9 6.7" />
  </g>),
  /*
   * UX-2A-ii-b1 — Select Bar's icon-only face. Two loops and two crossed blades,
   * drawn in the same stroke idiom as undo/redo so the strip reads as one set.
   * It names the ARM action, not the cursor: the scissors POINTER over the chart
   * plot is UX-2B and is deliberately not implied by this glyph existing.
   */
  selectBar: svg(<g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="4.3" cy="12.1" r="1.9" />
    <circle cx="11.7" cy="12.1" r="1.9" />
    <path d="M10.6 10.8 3.4 2.3" />
    <path d="M5.4 10.8 12.6 2.3" />
  </g>),
  /*
   * UX-2A-ii-b1 — the drag affordance, replacing the literal U+283F braille
   * character the released handle used. That codepoint has no guaranteed glyph:
   * it renders differently per OS font and can fall back to tofu. Six drawn dots
   * are the same idea with none of that variance, and no font dependency.
   */
  /*
   * UX-4 — the Chart Settings gear. Drawn in the same stroke idiom as
   * undo / redo / selectBar so the Replay control set still reads as one family:
   * a hub and eight spokes, at the stroke width the other outline glyphs use.
   *
   * It names CHART APPEARANCE, not application settings. The app's own settings
   * entry point is the nav's "⚙ Settings" and is unrelated; this one lives on
   * the chart and configures only what the chart draws.
   */
  chartSettings: svg(<g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="2.1" />
    <path d="M8 1.7v1.8M8 12.5v1.8M1.7 8h1.8M12.5 8h1.8" />
    <path d="M3.55 3.55 4.82 4.82M11.18 11.18l1.27 1.27M12.45 3.55l-1.27 1.27M4.82 11.18l-1.27 1.27" />
  </g>),
  dragGrip: svg(<g fill="currentColor">
    <circle cx="6" cy="4" r="1.1" /><circle cx="10" cy="4" r="1.1" />
    <circle cx="6" cy="8" r="1.1" /><circle cx="10" cy="8" r="1.1" />
    <circle cx="6" cy="12" r="1.1" /><circle cx="10" cy="12" r="1.1" />
  </g>),
} as const;

export function submitReplayGoTo(text: string, onGoTo: (utcMs: number) => void): string | null {
  const parsed = parseReplayGoToTime(text);
  if (!parsed.ok) return parsed.message;
  onGoTo(parsed.utcMs);
  return null;
}
