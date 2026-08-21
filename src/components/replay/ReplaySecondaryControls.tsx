import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { formatReplayGoToTime } from '@calculations/displayTime.js';
import { Button } from '@components/ui/Button.js';
import { Input } from '@components/ui/Input.js';
import { ReplayIconButton, REPLAY_ICONS, submitReplayGoTo } from './ReplayControls.js';
import { COLORS as C } from '@constants/lists.js';

/**
 * components/replay/ReplaySecondaryControls.tsx
 *
 * Replay UX Refresh UX-2A-i — the FIXED secondary Replay controls.
 *
 * WHY THIS EXISTS: the released toolbar mixed per-second transport actions with
 * per-session navigation and workspace actions. This component takes the second
 * group, establishing the PRIMARY / SECONDARY ownership boundary that the later
 * compact-transport phase depends on. Nothing here is frequent enough to earn a
 * place on the transport strip.
 *
 * ── WHAT THIS COMPONENT IS NOT ─────────────────────────────────
 * A UI shell only. It owns no navigation authority, no history algebra, no
 * runtime action and no persistence. Undo/Redo enablement arrives already
 * decided by the page's pure history model; Focus arrives as released workspace
 * state; Go To submits through the SAME exported `submitReplayGoTo` helper the
 * released control used, so there is exactly one parse/submit authority and it
 * is not restated here.
 *
 * ── ONE COMPONENT, ONE STATE AUTHORITY ─────────────────────────
 * This is rendered exactly once by `pages/Replay.tsx`, as a sibling of the
 * toolbar inside the same element tree. Because the Focus layer wraps that whole
 * tree, the identical instance is the one reachable in Focus: there is no
 * focus-specific mode, no second toolbar state and no duplicated control tree.
 *
 * ── SCOPE NOTE (UX-2A-i) ───────────────────────────────────────
 * Moving these four controls into their own row necessarily changes where they
 * sit; that relocation is the one intentional visual change of that phase.
 *
 * ── UX-2A-ii-a — ONE MORE ARRIVAL ──────────────────────────────
 * The compact primary strip could not keep this one:
 *
 *   TIME READOUT — TEMPORARY, and only here to keep it VISIBLE. The released
 *   `ReplayTimeReadout` arrives as a slot and is rendered unchanged, so its
 *   formatter, its text and its timezone are untouched by this move; its ~50
 *   character line simply cannot sit inside a ~36 px transport strip. UX-3 owns
 *   the final compact bottom-right chart treatment and will take it from here.
 *
 * ── UX-2A-ii-b2 — DOCK / FLOAT IS GONE ─────────────────────────
 * This row briefly hosted the Dock/Float action, on the reasoning that a
 * workspace decision belongs with Focus rather than beside Play. That was always
 * an interim home for a control the milestone intended to DELETE, and b2 deletes
 * it: the transport now floats or docks purely by viewport width, so there is
 * nothing left to request. Nothing replaced it — no mode picker, no toggle, no
 * preference. This component no longer knows that a toolbar mode ever existed,
 * and it deliberately observes no breakpoint of its own: after the action left,
 * nothing here has any reason to care how wide the viewport is.
 */
export interface ReplaySecondaryControlsProps {
  /**
   * The released `ReplayTimeReadout`, rendered verbatim exactly once. A SLOT
   * rather than a local render, so this component never learns how replay time
   * is formatted and the interim relocation cannot become a second formatter.
   */
  timeReadout: ReactNode;
  /**
   * The canonical replay cursor. PRESENTATION ONLY: it seeds and re-syncs the
   * Go To text while the field is not being edited. Nothing here derives a bar,
   * a boundary or a navigation target from it.
   */
  nowUtcMs: number;
  /** The page's history-aware Go-To wrapper, so a jump stays undoable. */
  onGoTo: (utcMs: number) => void;
  /** Enablement from the pure navigation-history model; no stack logic here. */
  undoEnabled: boolean;
  redoEnabled: boolean;
  onUndo: () => void;
  onRedo: () => void;
  focusMode: boolean;
  onToggleFocusMode: () => void;
}

/**
 * Deliberately quiet: normal page flow, no Card, no floating surface, no second
 * border. `flexWrap` alone gives the responsive behaviour, matching the released
 * workspace convention, so no media query or breakpoint constant is introduced.
 * `flexShrink: 0` keeps the row from being crushed inside the Focus flex column.
 */
const ROW: CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'end',
  marginTop: 10, flexShrink: 0,
};

export function ReplaySecondaryControls({
  timeReadout, nowUtcMs, onGoTo, undoEnabled, redoEnabled, onUndo, onRedo,
  focusMode, onToggleFocusMode,
}: ReplaySecondaryControlsProps) {
  /*
   * The released Go To form behaviour, moved verbatim: the field re-syncs to the
   * cursor only while the user is NOT editing it, so a published cursor can
   * never overwrite half-typed input, and a failed submit keeps the field in
   * editing mode so the user's text and its error survive the next publish.
   */
  const [goToText, setGoToText] = useState(() => formatReplayGoToTime(nowUtcMs));
  const [goToError, setGoToError] = useState<string | null>(null);
  const editingGoTo = useRef(false);
  useEffect(() => {
    if (!editingGoTo.current) {
      setGoToText(formatReplayGoToTime(nowUtcMs));
      setGoToError(null);
    }
  }, [nowUtcMs]);
  const submitGoTo = () => {
    const error = submitReplayGoTo(goToText, onGoTo);
    setGoToError(error);
    editingGoTo.current = error !== null;
  };

  return <div aria-label="Replay secondary controls" data-replay-secondary-controls="" style={ROW}>
    {/* UX-2A-ii-a — the released readout, rendered verbatim in its interim home.
        It leads the row because it is the one thing here that is READ rather
        than pressed. UX-3 replaces this placement, not this output. */}
    <span data-replay-time-readout-slot="" style={{ alignSelf: 'center' }}>{timeReadout}</span>

    <div onFocusCapture={() => { editingGoTo.current = true; }} onBlurCapture={() => { editingGoTo.current = false; }}
      style={{ display: 'grid', gridTemplateColumns: '250px auto', columnGap: 8, rowGap: 2, alignItems: 'end' }}>
      <label htmlFor="replay-go-to" style={{ gridColumn: '1 / -1', color: C.dim, fontSize: 10 }}>Go To (New York)</label>
      <Input id="replay-go-to" value={goToText} width={250} onChange={(value) => { setGoToText(value); setGoToError(null); }}
        placeholder="YYYY-MM-DD hh:mm AM/PM" />
      <Button onClick={submitGoTo}>Go To</Button>
      {goToError && <span role="alert" style={{ gridColumn: '1 / -1', color: C.red, fontSize: 10 }}>{goToError}</span>}
    </div>

    {/* Navigation history. The icon faces and accessible names are the released
        ones, so every existing test that locates these by NAME is unaffected by
        the move — which is exactly what proves this phase relocated them
        without redefining them. */}
    <ReplayIconButton label="Undo" icon={REPLAY_ICONS.undo}
      disabled={!undoEnabled} onClick={onUndo} />
    <ReplayIconButton label="Redo" icon={REPLAY_ICONS.redo}
      disabled={!redoEnabled} onClick={onRedo} />

    {/* Released active-state expression and data attribute, unchanged. */}
    <span data-replay-toggle="focus" data-replay-active={focusMode ? 'true' : 'false'}>
      <Button size="sm" variant={focusMode ? 'primary' : 'secondary'}
        onClick={onToggleFocusMode}>{focusMode ? 'Exit Focus' : 'Focus'}</Button>
    </span>
  </div>;
}
