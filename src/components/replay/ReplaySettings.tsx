import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { ReplayIconButton, REPLAY_ICONS, REPLAY_ICON_BUTTON_SIZE_PX } from './ReplayControls.js';
import {
  ReplayScaleSettingsMenu, REPLAY_QUICK_MENU_INLINE_PADDING_PX,
} from './ReplayScaleSettingsMenu.js';
import type { ReplayCandleColorKey } from '@calculations/replayAppearance.js';
import type { ReplayScaleSettingKey } from '@calculations/replayScaleDisplay.js';
import { REPLAY_TIME_SCALE_RESERVE_PX } from '@calculations/replayWorkspace.js';
import { COLORS as C } from '@constants/lists.js';
import type { AppSettings } from '@hooks/useSettings.js';

/**
 * components/replay/ReplaySettings.tsx
 *
 * Replay UX Refresh UX-4R / UX-5B — the Chart Settings gear and its Quick Menu.
 *
 * ── WHAT THIS COMPONENT IS ─────────────────────────────────────
 * A UI shell over the EXISTING application settings authority. It owns no
 * storage, no key, no hook and no context: values arrive as props and every edit
 * leaves through `onUpdateSettings`, which is `useSettings().updateSettings`
 * threaded down from `App.jsx`. There is exactly one settings authority in this
 * application and this surface is not a second one.
 *
 * ── UX-5B — WHAT THIS SURFACE NOW OPENS ────────────────────────
 * A PRICE-SCALE QUICK MENU, not candle colours. UX-4 put six colour swatches
 * here; that was superseded by explicit product decision, and the six colours
 * moved to More settings… > Symbol where a real settings category can hold them.
 * Nothing about the colours themselves changed — same fields, same resolver,
 * same live application — only which surface presents them.
 *
 * What stayed here is exactly what this component is FOR: the corner, the gear,
 * the popover geometry and the dismissal contract. The menu's rows live in
 * `ReplayScaleSettingsMenu`, so a geometry change and a menu change can never be
 * the same diff.
 *
 * ── ONE PATCH KEY PER EDIT ─────────────────────────────────────
 * Each control sends `{ [itsKey]: value }` and nothing else. The settings
 * authority merges patches shallowly at top level, so `currency`, `riskPercent`
 * and every other field survive an edit by construction rather than by a caller
 * remembering to spread them. That is the whole reason these fields are flat
 * instead of nested.
 *
 * ── OPEN STATE IS THE PAGE'S ───────────────────────────────────
 * `open` / `onOpenChange` are controlled, with no internal mirror. Focus Mode
 * already owns an Escape handler in `pages/Replay.tsx`, and it can only defer to
 * this surface if the page can SEE that this surface is open. A local boolean
 * here would be a second truth, and the two would drift the moment anything else
 * closed the popover.
 *
 * ── ONE WAY OUT ────────────────────────────────────────────────
 * `More settings…` asks the page to swap this popover for the Full Chart
 * Settings dialog. Both surfaces are VIEWS of the same `AppSettings` threaded
 * through the same `onUpdateSettings`, so whichever one the user edits, the
 * other is already showing the new value the next time it renders — not because
 * they are kept in sync, but because there is only one value to render.
 */
export interface ReplaySettingsProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The five stored scale-display values. Raw as persisted — the menu resolves them. */
  settings: Pick<AppSettings, ReplayScaleSettingKey>;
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
   * UX-5B — runs the price scale's Auto command.
   *
   * An action, never a setting. It travels as a plain callback because that is
   * all the chart API this surface is entitled to: the page owns the channel the
   * chart publishes it through, and nothing here can reach the chart, the series
   * or the scale.
   */
  onAutoScale: () => void;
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
 * EXPORTED as of UX-5A, because the Full Settings dialog presents these six
 * fields and must present them under one set of names in one order. A second
 * list would be a second answer to "what is this control called".
 *
 * It still lives here, in the file that first defined it, even though UX-5B
 * moved the controls themselves into the dialog: relocating a released authority
 * to a new module is a rename with no behavioural payoff, and the dialog already
 * imports it from here.
 */
export const REPLAY_CANDLE_CONTROLS: ReadonlyArray<{ key: ReplayCandleColorKey; label: string }> = [
  { key: 'replayUpColor',         label: 'Bullish body' },
  { key: 'replayBorderUpColor',   label: 'Bullish border' },
  { key: 'replayWickUpColor',     label: 'Bullish wick' },
  { key: 'replayDownColor',       label: 'Bearish body' },
  { key: 'replayBorderDownColor', label: 'Bearish border' },
  { key: 'replayWickDownColor',   label: 'Bearish wick' },
];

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
  borderRadius: 8, padding: `8px ${REPLAY_QUICK_MENU_INLINE_PADDING_PX}px`,
  display: 'grid', gap: 6,
});

export function ReplaySettings({
  open, onOpenChange, settings, onUpdateSettings, rightScaleWidthPx,
  onOpenFullSettings, onAutoScale, gearRef,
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

    {/* UX-5B — the popover is now a real MENU rather than a form group. Its rows,
        its flyouts and its keyboard model belong to `ReplayScaleSettingsMenu`;
        what stays here is the geometry above and the dismissal contract, both
        accepted at UX-4R and both unchanged by this phase. */}
    {open && <div data-replay-chart-settings-popover="" style={POPOVER(rightScaleWidthPx)}
      role="menu" aria-label="Chart settings">
      <ReplayScaleSettingsMenu settings={settings} onUpdateSettings={onUpdateSettings}
        onAutoScale={onAutoScale} onOpenFullSettings={onOpenFullSettings} />
    </div>}
  </div>;
}
