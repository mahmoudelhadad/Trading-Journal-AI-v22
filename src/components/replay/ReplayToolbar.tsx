import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject,
} from 'react';
import { Select } from '@components/ui/Select.js';
import { ReplayIconButton, REPLAY_ICONS } from './ReplayControls.js';
import { COLORS as C } from '@constants/lists.js';
import {
  FLOATING_MIN_VIEWPORT_WIDTH, REPLAY_FLOATING_SAFE_TOP_PX,
  clampReplayToolbarPosition, deriveBottomCentreToolbarPosition,
  type ReplayToolbarPosition,
} from '@calculations/replayWorkspace.js';
import { REPLAY_SPEEDS, type ReplaySnapshot, type ReplaySpeed, type ReplayTimeframe } from '@apptypes/replay.js';

/**
 * components/replay/ReplayToolbar.tsx
 *
 * B2d Phase 6A — the one Replay toolbar.
 * Replay UX Refresh UX-2A-ii-a — the COMPACT PRIMARY TRANSPORT STRIP.
 *
 * ── WHAT CHANGED, AND WHAT DID NOT ─────────────────────────────
 * The toolbar stopped being a container of slots and became the single owner of
 * the six controls a user touches per SECOND. The transport that
 * `ReplayControls` used to render — Play/Pause, Step Forward, timeframe and
 * speed — is now rendered here directly, because a slot boundary in the middle
 * of one control strip made the compact grouping and the shared separators
 * impossible to express. Every handler, every enablement expression and the
 * whole UX-1 Play/Pause contract moved VERBATIM; nothing was reinterpreted.
 *
 * ── WHAT THIS COMPONENT IS NOT ─────────────────────────────────
 * Still a UI shell. It knows nothing about session persistence, execution
 * authority, the historical reader, action semantics or marker semantics. Step
 * Backward is a delegation only — the toolbar computes no predecessor; the
 * runtime owns that target algorithm.
 *
 * ── THE SIX, AND ONLY THE SIX ──────────────────────────────────
 *   Step Backward · Play/Pause · Step Forward │ Timeframe · Speed │ Select Bar
 *
 * The time readout left for `ReplaySecondaryControls` in UX-2A-ii-a; Go To,
 * Undo, Redo and Focus left in UX-2A-i. Nothing else may be added here: every
 * arrival costs the strip the density that is its whole point, and
 * `ReplayToolbar.test.tsx` asserts the exact membership and order.
 *
 * ── UX-2A-ii-b2 — THE MODE IS NOT A DECISION ANY MORE ──────────
 * The Dock/Float action is GONE, from here and from the secondary row alike.
 * Presentation is now a pure function of viewport width, observed by this
 * component and stored nowhere:
 *
 *   >= FLOATING_MIN_VIEWPORT_WIDTH   floating, with the far-left drag grip
 *   <  FLOATING_MIN_VIEWPORT_WIDTH   docked, with no grip and no drag
 *
 * A user never learns that a "mode" exists, which is the point: the old control
 * asked them to manage a window-manager concept in order to get the transport a
 * wide screen should simply have given them. What remains a genuine user
 * decision is WHERE a floating strip sits — that is `position`, and its
 * lifecycle is the derivation note at the layout effect below.
 */
export interface ReplayToolbarProps {
  /**
   * The released runtime snapshot, read for PRESENTATION and ENABLEMENT only:
   * the transport face, the two compact selects' values, and the disabled
   * expressions the released controls already used. No rule is derived from it.
   */
  snapshot: ReplaySnapshot;
  /** History-aware Play; see the UX-1 note at the control itself. */
  onPlay: () => void;
  /** RAW released Pause — deliberately not the wrapped action. */
  onPause: () => void;
  onStep: () => void;
  onSpeed: (speed: ReplaySpeed) => void;
  onTimeframe: (timeframe: ReplayTimeframe) => void;
  /** Coarse enablement from `isStepBackEnabled`; the toolbar adds no rule. */
  stepBackEnabled: boolean;
  onStepBackward: () => void;
  selectBarActive: boolean;
  onToggleSelectBar: () => void;
  /**
   * The CHART REGION a floating strip centres itself on, the first time a
   * desktop viewport presents it. A ref rather than a rect, because the element
   * must be measured at the moment placement happens rather than at the moment
   * the page rendered. Optional: without it — or with an element that measures
   * to nothing, as everything does under jsdom — placement falls back instead of
   * failing.
   *
   * Read ONLY inside the placement layout effect. The toolbar subscribes to no
   * chart event, reads no chart-library internal, and never mutates this element.
   */
  chartAnchorRef?: RefObject<HTMLElement | null>;
  /**
   * The stored floating position, or `null` for "not placed yet" — which is what
   * makes this component derive a bottom-centre default exactly once. See
   * `useReplayWorkspace` for the lifecycle that nullability encodes.
   */
  position: ReplayToolbarPosition | null;
  onPositionChange: (position: ReplayToolbarPosition) => void;
}

/**
 * Built FROM the shared threshold rather than written out, so the boundary this
 * component OBSERVES is provably the boundary `calculations/replayWorkspace`
 * defines. The threshold itself is written down in exactly one place, and a
 * source scan in `replayWorkspace.test.ts` holds that true.
 */
const FLOATING_MEDIA_QUERY = `(min-width: ${FLOATING_MIN_VIEWPORT_WIDTH}px)`;

/**
 * A query every real layout engine answers TRUE. It is the capability probe: an
 * implementation that cannot evaluate media queries at all — jsdom's, which
 * answers `false` unconditionally — fails it, and only then does the fallback
 * below take over. No part of the product rule is decided here.
 */
const ALWAYS_TRUE_MEDIA_QUERY = '(min-width: 0px)';

/**
 * Last-resort placement, used ONLY when the chart region cannot be measured. It
 * is the released constant, kept because a strip that renders somewhere sane
 * beats a strip that renders at the origin — but it is explicitly NOT the normal
 * desktop position any more, and no test may treat it as one.
 */
const UNMEASURABLE_FALLBACK_POSITION: ReplayToolbarPosition = { x: 24, y: REPLAY_FLOATING_SAFE_TOP_PX };

/**
 * UX-2A-ii-b2 — THE RESPONSIVE VALUE SOURCE, and why it is not `innerWidth`.
 *
 * The previous milestone reproduced this in a real browser, and it is the entire
 * reason this function has the shape it does. Under Edge device emulation at a
 * 400 px viewport, `window.innerWidth` read a stale 849 while the layout engine
 * had already reflowed the page to 400 — `matchMedia` answered `false` correctly
 * and the sampled number was simply wrong. A transport that trusts the number
 * renders floating on a phone-width viewport.
 *
 * So the LAYOUT ENGINE is the authority: `matches` is read as a VALUE, not
 * caught as an event, and cannot be stale by construction because it is
 * evaluated at the moment it is asked.
 *
 * `window.innerWidth` survives only as a CAPABILITY FALLBACK, taken when no
 * evaluating media-query implementation exists at all. It is deliberately the
 * second choice wherever a real engine is present: weakening the production rule
 * to match a test environment would have re-introduced the exact defect above.
 */
function readFloatingEligibility(): boolean {
  const matchMedia = typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null;
  if (matchMedia !== null && matchMedia(ALWAYS_TRUE_MEDIA_QUERY).matches) {
    return matchMedia(FLOATING_MEDIA_QUERY).matches;
  }
  return window.innerWidth >= FLOATING_MIN_VIEWPORT_WIDTH;
}

/**
 * The reactive half: two TRIGGERS around the one predicate above, never two
 * sources of truth.
 *
 * `change` on the media query is the primary boundary signal, because the layout
 * engine fires it on every crossing — including the ones that deliver no resize
 * event at all, which is precisely the emulation case that defeated the released
 * resize-only listener. `resize` is kept as a second trigger so the fallback
 * path stays reactive where no evaluating media query exists.
 *
 * Local to this component by design: after UX-2A-ii-b2 nothing else in Replay
 * needs to know that the viewport is wide, so exporting it would create a second
 * consumer of a fact only the transport acts on.
 */
function useFloatingViewport(): boolean {
  const [floating, setFloating] = useState(readFloatingEligibility);
  useEffect(() => {
    const read = () => setFloating(readFloatingEligibility());
    const query = window.matchMedia?.(FLOATING_MEDIA_QUERY) ?? null;
    window.addEventListener('resize', read);
    query?.addEventListener?.('change', read);
    read();
    return () => {
      window.removeEventListener('resize', read);
      query?.removeEventListener?.('change', read);
    };
  }, []);
  return floating;
}

/**
 * UX-2A-ii-a density. One strip, one border, no nested Card and no label above
 * any control — the reference control strips read as a single dense object, and
 * a second surface or a stack of captions is what destroys that. The 28 px icon
 * geometry is the RELEASED one and is not retuned here; the strip height comes
 * from the padding around it.
 *
 * `flexWrap: wrap` is the narrow-width safety valve for the DOCKED strip, and is
 * load-bearing for the docked cap below: it keeps the strip's MIN-CONTENT width
 * down to a single control, so a narrow container makes the strip wrap rather
 * than overflow. Floating deliberately overrides it — see
 * `FLOATING_SINGLE_ROW`.
 */
const BASE: CSSProperties = {
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4,
  background: 'rgba(13,20,33,0.92)', border: `1px solid ${C.border}`,
  borderRadius: 8, padding: '4px 8px',
};

/**
 * UX-2A-ii-a acceptance fix — the DOCKED shrink-wrap cap.
 *
 * THE DEFECT: a docked strip is a BLOCK-LEVEL flex container in normal flow, and
 * a block box with `width: auto` fills its containing block by definition. The
 * strip therefore painted its border and background across the parent's full
 * content width (1215 px at a 1280 px viewport) while holding ~342 px of
 * controls — ~881 px of empty bordered surface. Floating never showed this,
 * because `position: fixed` makes the box absolutely positioned, where
 * `width: auto` already means shrink-to-fit.
 *
 * THE FIX: cap the width at the content's own `max-content` size. This changes
 * no sizing MODEL — width stays `auto` — it only stops the box growing past what
 * its contents need, so the surface shrink-wraps the strip:
 *
 *   available >= max-content   →   max-content   (the compact strip)
 *   available <  max-content   →   available     (never wider than the parent)
 *
 * The second case is why this cannot introduce horizontal overflow, and it is
 * strictly safer than `width: fit-content`, which would fall back to MIN-content
 * and overflow a container narrower than that. Wrapping still engages exactly as
 * before. No width is hardcoded: the value derives entirely from the contents.
 */
const DOCKED_SHRINK_WRAP: CSSProperties = { maxWidth: 'max-content' };

/**
 * UX-2A-ii-b2 780 px FIX — a floating strip is ALWAYS ONE ROW.
 *
 * ── THE DEFECT ─────────────────────────────────────────────────
 * Reproduced at a 780 px viewport carrying a position dragged near the right
 * edge (x = 596): the strip rendered 179 x 102 — three wrapped rows — instead of
 * sliding left to stay 328 x 38.
 *
 * The cause is an interaction between wrapping and shrink-to-fit, and the order
 * matters. `position: fixed` makes the box absolutely positioned, so its width
 * is shrink-to-fit:
 *
 *   used width = min(max(min-content, available), max-content)
 *
 * where `available` is `viewport - left` = 780 - 596 = 184. With `wrap`, the
 * strip's MIN-CONTENT is a single control, so the formula resolves to 184 and
 * the browser wraps. The clamp then measures the box that has ALREADY wrapped,
 * reads 179, computes `x_max = 780 - 179 - 4 = 597`, finds 596 <= 597, and
 * concludes the strip fits. It does fit — wrapped. So the clamp never corrects
 * the position, and the wrap becomes permanent.
 *
 * Measured in-browser at that exact geometry:
 *
 *   wrap     179 x 102   →  clamp x_max = 597  →  x stays 596   (three rows)
 *   nowrap   328 x  38   →  clamp x_max = 448  →  x moves to 448 (one row)
 *
 * ── THE FIX ────────────────────────────────────────────────────
 * `nowrap` makes min-content equal max-content for this strip, so shrink-to-fit
 * can only ever resolve to the compact 328, and the clamp measures the width the
 * strip actually wants. The position correction then happens for the right
 * reason: X slides left until the WHOLE row fits, and Y is untouched unless the
 * vertical clamp independently requires it.
 *
 * WHY NOT WIDEN THE CLAMP INSTEAD: measuring an intrinsic width the box is not
 * currently using would mean reading `max-content` separately and reasoning about
 * two widths at once. The real statement is simpler and belongs in the style:
 * wrapping is DOCKED behaviour. A floating desktop transport is a single compact
 * row by definition, and every eligible viewport has room for one: the shared
 * threshold is more than twice the compact strip width, so the margins still
 * leave several hundred pixels to spare at the narrowest floating viewport.
 */
const FLOATING_SINGLE_ROW: CSSProperties = { flexWrap: 'nowrap' };

/** Groups are spacing only; they carry no state and no behaviour. */
const GROUP: CSSProperties = { display: 'flex', alignItems: 'center', gap: 4 };

/**
 * A thin rule, not a control: `aria-hidden` keeps it out of the accessibility
 * tree so the strip still announces exactly six controls. The 4 px margin plus
 * the strip's own 4 px gap is what makes across-divider spacing read as 8.
 */
const DIVIDER: CSSProperties = {
  width: 1, height: 18, background: C.border, margin: '0 4px', flexShrink: 0,
};

/** Compact select face. The released `Select` already accepts both overrides. */
const COMPACT_SELECT: CSSProperties = {
  height: 28, padding: '0 6px', borderRadius: 6, fontSize: 11,
};
const COMPACT_SELECT_WIDTH = 64;

export function ReplayToolbar({
  snapshot, onPlay, onPause, onStep, onSpeed, onTimeframe,
  stepBackEnabled, onStepBackward, selectBarActive, onToggleSelectBar,
  chartAnchorRef, position, onPositionChange,
}: ReplayToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const dragOffset = useRef<{ x: number; y: number } | null>(null);
  /*
   * UX-2A-ii-b2 — the WHOLE mode decision, in one line. There is no prop to
   * reconcile with, no stored mode to force back, and therefore no window in
   * which a rendered mode and an owner's mode can disagree.
   */
  const floating = useFloatingViewport();

  /*
   * Until a position has been derived or dragged there is nothing to render at,
   * so the fallback stands in for exactly one frame — the layout effect below
   * publishes the real placement before the browser paints.
   */
  const placed = position ?? UNMEASURABLE_FALLBACK_POSITION;

  const clampToViewport = useCallback((x: number, y: number): ReplayToolbarPosition => {
    const rect = toolbarRef.current?.getBoundingClientRect();
    return clampReplayToolbarPosition(
      { x, y },
      { width: rect?.width ?? 0, height: rect?.height ?? 0 },
      { width: window.innerWidth, height: window.innerHeight },
    );
  }, []);

  /*
   * UX-2A-ii-b2 — THE FIRST PLACEMENT, and the only one.
   *
   * It runs when, and only when, a floating presentation finds NO stored
   * position. That single condition is what produces the whole required
   * lifecycle without any extra state to hold it:
   *
   *   first desktop presentation   position is null  → derive bottom-centre
   *   after a drag                 position is set   → never re-derives
   *   desktop resize               position is set   → clamp only, below
   *   desktop → narrow → desktop   position is kept  → restored, not re-centred
   *   Focus enter / exit           position is kept  → preserved, not reset
   *
   * A LAYOUT effect rather than a passive one because the alternative is a
   * visible jump: the strip would paint once at the fallback and again at its
   * derived home. `useLayoutEffect` measures and publishes between React's
   * commit and the browser's paint, so only the derived position is ever seen.
   * No timer, no ResizeObserver and no extra visibility state is involved —
   * placement happens once, synchronously, from two `getBoundingClientRect`
   * reads.
   *
   * When the chart region measures to nothing — no anchor supplied, or a
   * layout-free environment such as jsdom — the fallback is published rather
   * than a derived zero, so an unmeasurable page still gets a usable strip.
   */
  useLayoutEffect(() => {
    if (!floating || position !== null) return;
    const strip = toolbarRef.current?.getBoundingClientRect() ?? null;
    const chart = chartAnchorRef?.current?.getBoundingClientRect() ?? null;
    const measurable = strip !== null && strip.width > 0 && strip.height > 0
      && chart !== null && chart.width > 0 && chart.height > 0;
    onPositionChange(measurable
      ? deriveBottomCentreToolbarPosition(
        { left: chart.left, top: chart.top, width: chart.width, height: chart.height },
        { width: strip.width, height: strip.height },
        { width: window.innerWidth, height: window.innerHeight })
      : UNMEASURABLE_FALLBACK_POSITION);
  }, [floating, position, chartAnchorRef, onPositionChange]);

  /*
   * Re-clamp when the viewport shrinks under a floating toolbar. CLAMP ONLY:
   * a resize never re-centres, so a strip the user has dragged stays where they
   * put it and merely stops short of an edge that moved.
   */
  useEffect(() => {
    if (!floating || position === null) return;
    const onResize = () => onPositionChange(clampToViewport(position.x, position.y));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [floating, clampToViewport, onPositionChange, position]);

  /*
   * Drag moves the toolbar and nothing else — no cursor movement, no chart
   * coordinate, no execution, no session state. Only the explicit handle starts
   * it, so pressing Play, Step, a select or Select Bar never drags.
   */
  useEffect(() => {
    if (!floating) return;
    const onPointerMove = (event: PointerEvent) => {
      const offset = dragOffset.current;
      if (offset === null) return;
      onPositionChange(clampToViewport(event.clientX - offset.x, event.clientY - offset.y));
    };
    const stop = () => { dragOffset.current = null; };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      dragOffset.current = null;
    };
  }, [floating, clampToViewport, onPositionChange]);

  const beginDrag = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (!floating) return;
    const rect = toolbarRef.current?.getBoundingClientRect();
    dragOffset.current = {
      x: event.clientX - (rect?.left ?? placed.x),
      y: event.clientY - (rect?.top ?? placed.y),
    };
  };

  // Floating is deliberately NOT given the cap: `position: fixed` already
  // shrink-wraps, so the cap would be inert there and applying it anyway would
  // put a second sizing rule on a mode that already measures correctly.
  const style: CSSProperties = floating
    ? { ...BASE, ...FLOATING_SINGLE_ROW, position: 'fixed', left: placed.x, top: placed.y, zIndex: 15 }
    : { ...BASE, ...DOCKED_SHRINK_WRAP, marginTop: 14 };

  return <div ref={toolbarRef} aria-label="Replay toolbar" data-replay-toolbar=""
    data-replay-toolbar-mode={floating ? 'floating' : 'docked'} style={style}>
    {/* ── UX-2A-ii-b1 — FINAL FROZEN PHYSICAL ORDER ──────────────────────
        FAR LEFT  ⠿  ◀|  ▶/❚❚  ▶|  │  1m  1×  │  ✂  FAR RIGHT

        Manual Edge review made the FAR-LEFT grip the approved location, which
        supersedes the earlier far-right placement; the strip therefore reads
        drag-affordance first, then transport, then what the chart shows, then
        the selection tool.

        DOM ORDER IS THE PHYSICAL ORDER. No `direction: rtl`, no `row-reverse`
        and no `order:` property is used to achieve it, so what a sighted user
        sees, what the DOM says, what Tab visits and what a screen reader
        announces are all one sequence and cannot drift apart. Reversing this
        visually in CSS would run Tab against the layout, which is the specific
        outcome this ordering exists to avoid. */}

    {/* FAR LEFT — the drag affordance. Only a floating strip has anything to
        drag, so the handle only exists then; a docked strip would otherwise
        spend 20 px on a dead affordance. After UX-2A-ii-b2 that condition is
        purely the viewport, so the grip appears and disappears as the breakpoint
        is crossed and needs no user action either way. The drag SEMANTICS are
        the released ones, untouched: it moves the strip and performs no Replay
        navigation. Its FACE is the drawn six-dot grip that replaced the literal
        braille codepoint, and it is not redesigned here. */}
    {floating && <span data-replay-toolbar-handle="" role="presentation"
      title="Move Replay Controls" aria-label="Move Replay Controls"
      onPointerDown={beginDrag}
      style={{
        width: 20, height: 28, flexShrink: 0,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        cursor: 'grab', color: C.dim, userSelect: 'none',
      }}>{REPLAY_ICONS.dragGrip}</span>}

    {/* GROUP 1 — transport. The three controls a user presses per second. */}
    <div style={GROUP} data-replay-toolbar-group="transport">
      <ReplayIconButton label="Step Backward" icon={REPLAY_ICONS.stepBackward}
        disabled={!stepBackEnabled} onClick={onStepBackward} />

      {/* Replay UX Refresh UX-1 — ONE transport action control.
          ────────────────────────────────────────────────────────────
          MOVED VERBATIM from `ReplayControls` by UX-2A-ii-a. Not one character
          of this contract is reinterpreted by any later reordering; only its
          owner and its position on the strip ever changed.

          The released pair became a single button whose FACE, ACCESSIBLE NAME
          and HANDLER all follow the CURRENT ACTION, so the control can never
          name an action it will not perform. `snapshot.playState` is the only
          authority: no local boolean and no new replay state is introduced.

          ENABLEMENT IS THE EXACT MERGE, not a new rule. Play was disabled while
          `playState === 'playing' || loading`; that first half is structurally
          unreachable here, because a playing runtime renders Pause. Pause was
          disabled while `playState !== 'playing'`; likewise unreachable, because
          a non-playing runtime renders Play. What each branch keeps below is
          therefore the surviving half of its own released expression, and the
          net enablement is identical to v1.10.0.

          THE HANDLER ASYMMETRY IS LOAD-BEARING and is preserved exactly:
          `onPlay` is the page's history-aware wrapper, which captures the
          pre-play navigation checkpoint, while `onPause` is the RAW released
          action — so Pause still records no navigation-history frame.

          Both branches render the same primitive at the same child position, so
          React updates one button in place rather than swapping two. Keyboard
          focus therefore survives the transition: a user who activates Play with
          the keyboard still holds the control that has become Pause. */}
      {snapshot.playState === 'playing'
        ? <ReplayIconButton label="Pause" icon={REPLAY_ICONS.pause} onClick={onPause} />
        : <ReplayIconButton label="Play" accent icon={REPLAY_ICONS.play}
          onClick={onPlay} disabled={snapshot.loading} />}

      <ReplayIconButton label="Step Forward" icon={REPLAY_ICONS.stepForward}
        onClick={onStep} disabled={snapshot.loading || snapshot.importing} />
    </div>

    <span data-replay-toolbar-divider="" aria-hidden="true" style={DIVIDER} />

    {/* GROUP 2 — what the chart shows. Timeframe leads because it changes what a
        bar MEANS; speed only changes how fast the same bars arrive. Both are the
        released selects with their released handlers, narrowed to a compact face
        through the overrides `ui/Select` already supports. The captions live on
        the wrapper as native `title` tooltips: the strip has no room for visible
        labels, and putting the tooltip on the wrapper avoids widening the shared
        `ui/Select` for this one surface. */}
    <div style={GROUP} data-replay-toolbar-group="display">
      <span data-replay-primary-control="Timeframe" title="Timeframe" style={{ display: 'inline-flex' }}>
        <Select value={snapshot.timeframe} width={COMPACT_SELECT_WIDTH} style={COMPACT_SELECT}
          options={['1m', '5m', '15m', '1h']}
          onChange={(value) => onTimeframe(value as ReplayTimeframe)} />
      </span>
      <span data-replay-primary-control="Speed" title="Speed" style={{ display: 'inline-flex' }}>
        <Select value={String(snapshot.speed)} width={COMPACT_SELECT_WIDTH} style={COMPACT_SELECT}
          options={REPLAY_SPEEDS.map((speed) => ({ value: String(speed), label: `${speed}×` }))}
          onChange={(value) => onSpeed(Number(value) as ReplaySpeed)} />
      </span>
    </div>

    <span data-replay-toolbar-divider="" aria-hidden="true" style={DIVIDER} />

    {/* GROUP 3 — selection, FAR RIGHT. Icon-only since UX-2A-ii-b1: the armed
        fact still travels on the SAME released wrapper attributes, and the
        accessible name is still the words "Select Bar", so nothing that
        identifies or observes this control changed — only its face. The
        scissors POINTER over the chart is UX-2B and is not implemented here. */}
    <div style={GROUP} data-replay-toolbar-group="selection">
      <span data-replay-toggle="select-bar" data-replay-active={selectBarActive ? 'true' : 'false'}>
        <ReplayIconButton label="Select Bar" icon={REPLAY_ICONS.selectBar}
          active={selectBarActive} onClick={onToggleSelectBar} />
      </span>
    </div>
  </div>;
}
