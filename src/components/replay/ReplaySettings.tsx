import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { Button } from '@components/ui/Button.js';
import { ReplayIconButton, REPLAY_ICONS, REPLAY_ICON_BUTTON_SIZE_PX } from './ReplayControls.js';
import {
  REPLAY_CANDLE_DEFAULTS, resolveReplayCandleColor, type ReplayCandleColorKey,
} from '@calculations/replayAppearance.js';
import { REPLAY_TIME_SCALE_RESERVE_PX } from '@calculations/replayWorkspace.js';
import { COLORS as C } from '@constants/lists.js';
import type { AppSettings } from '@hooks/useSettings.js';

/**
 * components/replay/ReplaySettings.tsx
 *
 * Replay UX Refresh UX-4 — the Chart Settings gear and its Quick Settings popover.
 *
 * ── WHAT THIS COMPONENT IS ─────────────────────────────────────
 * A UI shell over the EXISTING application settings authority. It owns no
 * storage, no key, no hook and no context: values arrive as props and every edit
 * leaves through `onUpdateSettings`, which is `useSettings().updateSettings`
 * threaded down from `App.jsx`. There is exactly one settings authority in this
 * application and this surface is not a second one.
 *
 * ── SIX COLOURS, AND ONLY SIX ──────────────────────────────────
 * Bullish body / border / wick and bearish body / border / wick. Not the
 * background, not the grid, not the crosshair, not the AVG or STOP lines, not
 * the execution markers, and no visibility switches — UX-4 exposes COLOURS.
 *
 * ── ONE PATCH KEY PER EDIT ─────────────────────────────────────
 * Each control sends `{ [itsKey]: value }` and nothing else. The settings
 * authority merges patches shallowly at top level, so `currency`, `riskPercent`
 * and every future field survive a colour edit by construction rather than by a
 * caller remembering to spread them. That is the whole reason the six fields are
 * flat instead of nested.
 *
 * ── OPEN STATE IS THE PAGE'S ───────────────────────────────────
 * `open` / `onOpenChange` are controlled, with no internal mirror. Focus Mode
 * already owns an Escape handler in `pages/Replay.tsx`, and it can only defer to
 * this surface if the page can SEE that this surface is open. A local boolean
 * here would be a second truth, and the two would drift the moment anything else
 * closed the popover.
 *
 * ── UX-5A — STILL SIX COLOURS, PLUS ONE WAY OUT ────────────────
 * This surface gained exactly one row: `More settings…`, which asks the page to
 * swap this popover for the Full Chart Settings dialog. It gained no setting, no
 * state and no storage. The dialog is a second VIEW of the same `AppSettings`
 * fields threaded through the same `onUpdateSettings`, so whichever surface the
 * user edits, the other is already showing the new value the next time it
 * renders — not because they are kept in sync, but because there is only one
 * value to render.
 */
export interface ReplaySettingsProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The six stored colours. Raw as persisted — this surface resolves for display. */
  settings: Pick<AppSettings, ReplayCandleColorKey>;
  /** `useSettings().updateSettings`, threaded down. Never called with more than one key. */
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  /**
   * UX-3's published right price-scale width, in CSS px — the WIDTH OF THE
   * CORNER, not an inset.
   *
   * REUSED, never re-measured. UX-3 established that the chart region's right
   * edge is the widget's edge and NOT the plot's, and it already publishes the
   * library's own answer to the page. That number is exactly the horizontal
   * extent of the price-scale column, so it is what makes the corner track a
   * widening axis instead of assuming some fixed 50 or 60 px. A second
   * measurement, a second callback or a guessed reserve would be a second
   * authority for one number.
   *
   * 0 is a real value meaning the scale is hidden; see `CORNER`.
   */
  rightScaleWidthPx: number;
  /**
   * Replay UX Refresh UX-5A — opens the Full Chart Settings dialog.
   *
   * This surface only ANNOUNCES the intent. Closing this popover and opening
   * that dialog is one transition between two mutually exclusive surfaces, and
   * the page owns both — so it owns the transition. Doing half of it here would
   * make "never both open at once" a rule two components have to remember
   * instead of a fact one state value expresses.
   */
  onOpenFullSettings: () => void;
  /**
   * UX-5A — the gear's wrapper, supplied by the page so that CLOSING the Full
   * Settings dialog can put focus back where it started.
   *
   * The dialog is rendered at page level (it must escape this corner cell's
   * stacking context), so it cannot see the gear. Rather than let it guess at
   * the DOM, the page holds the ref and both surfaces focus through the one
   * helper below. Optional, with a local fallback, so the popover remains
   * renderable on its own.
   */
  gearRef?: RefObject<HTMLDivElement>;
}

/**
 * UX-5A — the ONE way anything focuses the chart-settings gear.
 *
 * `ReplayIconButton` renders the button; this component wraps it in the div the
 * ref is attached to. Two callers now need to return focus there — this
 * popover's own Escape, and the page after the Full Settings dialog closes — so
 * the "reach into the wrapper for its button" step is written down once instead
 * of being re-derived by whoever needs it next.
 */
export function focusChartSettingsGear(ref: RefObject<HTMLDivElement>): void {
  ref.current?.querySelector('button')?.focus();
}

/**
 * The frozen presentation order: bullish body/border/wick, then bearish.
 *
 * EXPORTED as of UX-5A, because the Full Settings dialog presents the same six
 * fields and must present them under the same names in the same order. A second
 * list would be a second answer to "what is this control called", and the two
 * surfaces would drift the first time one label was reworded.
 */
export const REPLAY_CANDLE_CONTROLS: ReadonlyArray<{ key: ReplayCandleColorKey; label: string }> = [
  { key: 'replayUpColor',         label: 'Bullish body' },
  { key: 'replayBorderUpColor',   label: 'Bullish border' },
  { key: 'replayWickUpColor',     label: 'Bullish wick' },
  { key: 'replayDownColor',       label: 'Bearish body' },
  { key: 'replayBorderDownColor', label: 'Bearish border' },
  { key: 'replayWickDownColor',   label: 'Bearish wick' },
];

const inputId = (key: ReplayCandleColorKey) => `replay-settings-${key}`;

/**
 * UX-4R — THE SCALE CORNER.
 *
 * The dedicated cell where the right PRICE SCALE meets the bottom TIME SCALE:
 * the one part of a chart widget that belongs to neither axis and carries no
 * data, which is why professional charting surfaces put chart-level actions
 * there. UX-4 first placed the gear at the top-right of the PLOT, over the
 * candles; manual acceptance rejected that, and this is its final home.
 *
 * BOTH DIMENSIONS ARE MEASURED, NEITHER IS GUESSED:
 *
 *   horizontal   `rightScaleWidthPx` — the library's own price-scale width,
 *                published by the chart through UX-3's accepted channel, so a
 *                wider price label widens the corner with it.
 *   vertical     `REPLAY_TIME_SCALE_RESERVE_PX` — the accepted time-scale
 *                reserve the floating transport already clears. Reused rather
 *                than restated, so the corner and the transport can never
 *                disagree about where the axis strip begins.
 *
 * THE FLOOR, AND WHY IT IS NOT A PRICE-SCALE GUESS. A hidden or very narrow
 * axis reports a width smaller than the control itself, and a 12 px-wide corner
 * would clip the gear. The floor is the CONTROL'S OWN SIZE, asked of
 * `ReplayControls`, never a made-up axis width: the corner is at least as wide
 * as the thing it holds, and beyond that it is purely what the chart reports.
 *
 * z-index 3 rather than the 2 Quick Trade uses: the popover opens upward across
 * the plot, and a settings surface half-behind another overlay would be a
 * defect. It stays below the floating transport's own accepted layer.
 */
const CORNER = (rightScaleWidthPx: number): CSSProperties => ({
  position: 'absolute', right: 0, bottom: 0,
  width: Math.max(rightScaleWidthPx, REPLAY_ICON_BUTTON_SIZE_PX),
  height: REPLAY_TIME_SCALE_RESERVE_PX,
  // Centred in the cell, so the gear reads as occupying the corner rather than
  // as floating near it — and so it never drifts over a price or time label.
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  zIndex: 3,
});

/** The popover's clearance from the cell it hangs off — one value, both axes. */
const POPOVER_GAP_PX = 4;

/**
 * The released Replay overlay surface: Quick Trade's translucent panel, border
 * and radius, at the same compact density. No Card, no modal, no shadow system
 * and no new dependency — this is one more piece of chart furniture, not a new
 * kind of window.
 *
 * VERTICAL. From a BOTTOM corner the only direction with room is UP:
 * `bottom: 100%` sits the surface directly on top of the corner cell, so it
 * never travels down into the time axis or off the bottom of the viewport.
 *
 * HORIZONTAL — the UX-4R Edge correction. The first version used `right: 0`,
 * reasoning that the corner cell is already at the chart's right edge. That was
 * the same mistake UX-3 made with the status time, in a new place: the region's
 * right edge is the WIDGET's edge, and the price scale lives inside it. With a
 * real loaded axis the surface therefore sat on top of the price labels.
 *
 * The inset is the measured scale width plus the gap, so the surface stops
 * immediately to the LEFT of the axis and opens across the plot instead — the
 * same public number the corner cell is sized from, spent on the other side of
 * the same boundary. A hidden scale reports 0 and this collapses to the plain
 * gap, which is the degenerate case rather than a special one.
 *
 * `maxWidth` keeps it inside a narrow chart region, where the wrapper is only a
 * few hundred px wide.
 */
const POPOVER = (rightScaleWidthPx: number): CSSProperties => ({
  position: 'absolute', bottom: '100%', marginBottom: POPOVER_GAP_PX,
  right: rightScaleWidthPx + POPOVER_GAP_PX,
  width: 210, maxWidth: '80vw',
  background: 'rgba(13, 20, 33, 0.88)', border: `1px solid ${C.border}`,
  borderRadius: 8, padding: '8px 10px',
  display: 'grid', gap: 6,
});

const ROW: CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
};

const LABEL: CSSProperties = { color: C.text, fontSize: 10 };

/**
 * A native `<input type="color">`, deliberately raw rather than routed through
 * the shared `ui/Input` atom.
 *
 * The atom's type union has no `color`, and its text-field padding, font size
 * and border are wrong for a swatch — widening a site-wide component so one
 * surface can borrow a third of it would cost every other consumer a type it
 * cannot use. The native control brings the picker, the keyboard behaviour and
 * `#rrggbb` normalisation for free, which is the whole reason no third-party
 * picker is here.
 */
const SWATCH: CSSProperties = {
  width: 44, height: 22, padding: 0,
  background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 5,
  cursor: 'pointer', flexShrink: 0,
};

export function ReplaySettings({
  open, onOpenChange, settings, onUpdateSettings, rightScaleWidthPx,
  onOpenFullSettings, gearRef,
}: ReplaySettingsProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const ownGearRef = useRef<HTMLDivElement>(null);
  const gear = gearRef ?? ownGearRef;

  /*
   * Dismissal, following the accepted `ReplayContextMenu` convention verbatim:
   * Escape, an outside pointer press in the CAPTURE phase, and scroll. No new
   * interaction model, and no library.
   *
   * "Outside" is measured against the wrapper, which contains BOTH the gear and
   * the popover — so a press on a colour swatch is never outside, and a press on
   * the gear is left to the gear's own toggle rather than being closed twice.
   *
   * Escape returns focus to the gear: a keyboard user who opened the surface
   * from there must not be dropped at the top of the document. The page's Focus
   * handler defers to this one while `open` is true, so one Escape closes the
   * popover and a second leaves Focus.
   */
  useEffect(() => {
    if (!open) return;
    const close = () => onOpenChange(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      close();
      focusChartSettingsGear(gear);
    };
    const onPointerDown = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && rootRef.current?.contains(target)) return;
      close();
    };
    const onScroll = () => close();
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, onOpenChange, gear]);

  return <div ref={rootRef} data-replay-chart-settings="" style={CORNER(rightScaleWidthPx)}>
    <div ref={gear}>
      <ReplayIconButton label="Chart settings" icon={REPLAY_ICONS.chartSettings}
        active={open} expanded={open} onClick={() => onOpenChange(!open)} />
    </div>

    {open && <div data-replay-chart-settings-popover="" style={POPOVER(rightScaleWidthPx)}
      role="group" aria-label="Chart settings">
      {REPLAY_CANDLE_CONTROLS.map(({ key, label }) => (
        <div key={key} style={ROW}>
          {/* A REAL associated label. `FormField`'s label is a styled <div> with
              no `htmlFor`, so it would leave every swatch anonymous — the one
              place this surface deliberately does not reuse a shared atom. */}
          <label htmlFor={inputId(key)} style={LABEL}>{label}</label>
          <input id={inputId(key)} type="color" style={SWATCH}
            // The RESOLVED value, so a malformed persisted colour shows as its
            // released default here exactly as the chart draws it. A native
            // colour input cannot represent anything else, and the two surfaces
            // must not disagree about what the user is currently looking at.
            value={resolveReplayCandleColor(key, settings[key])}
            onChange={(event) => onUpdateSettings({ [key]: event.target.value })} />
        </div>
      ))}

      {/* SCOPED reset. Deliberately not `resetSettings()`, which is the global
          authority and would also clear currency and default risk %. */}
      <Button size="sm" variant="secondary" fullWidth
        onClick={() => onUpdateSettings({ ...REPLAY_CANDLE_DEFAULTS })}>Reset candle colours</Button>

      {/* UX-5A — the way out to the FULL settings surface, and the only one.
          A second gear was rejected: two chart-level settings controls in one
          corner is a defect, not a shortcut. This row is last because it is the
          escalation, not the fast path — the six colours above remain what this
          popover is for. */}
      <Button size="sm" variant="ghost" fullWidth
        onClick={onOpenFullSettings}>More settings…</Button>
    </div>}
  </div>;
}
