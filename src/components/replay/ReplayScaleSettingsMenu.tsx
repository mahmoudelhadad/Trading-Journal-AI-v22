import { useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  REPLAY_PRICE_SCALE_MODES, REPLAY_SCALE_DEFAULTS, resolveReplayPriceScaleMode,
  type ReplayPriceScaleMode, type ReplayScaleSettingKey,
} from '@calculations/replayScaleDisplay.js';
import { COLORS as C } from '@constants/lists.js';
import type { AppSettings } from '@hooks/useSettings.js';

/**
 * components/replay/ReplayScaleSettingsMenu.tsx
 *
 * Replay UX Refresh UX-5B — the CONTENT of the scale-corner Quick Menu.
 *
 * ── WHY THIS IS A SEPARATE COMPONENT ───────────────────────────
 * `ReplaySettings` owns the accepted UX-4R geometry: the corner cell measured
 * from the published price-scale width, the popover that opens upward and to the
 * left of the real axis, and the dismissal contract. None of that changed in
 * UX-5B, and none of it should have to be re-read to review a menu row. So the
 * geometry stays there, untouched, and everything INSIDE the popover lives here.
 *
 * ── WHAT REPLACED WHAT ─────────────────────────────────────────
 * UX-4 put six candle-colour swatches behind the gear. That was superseded by
 * explicit product decision: the gear now opens a price-scale menu, and the six
 * colours live at More settings… > Symbol, where a Full Settings category can
 * hold them properly. This is a MOVE, not a removal — nothing about the colours,
 * their storage, their resolver or their live application changed.
 *
 * ── ONLY WHAT IS REAL ──────────────────────────────────────────
 * Every row here maps to a public Lightweight Charts 5.2.1 option or command
 * that was verified against the installed typings. The reference menu's other
 * rows — lock price to bar ratio, scale price chart only, move scale left,
 * previous-day close, high/low, indicator labels, countdown to bar close, the
 * plus button — have no truthful implementation in this application today, so
 * they are absent rather than present-and-disabled. A control that cannot act is
 * not a preview of a feature.
 *
 * ── ONE SETTINGS AUTHORITY ─────────────────────────────────────
 * No hook, no storage, no draft. Values arrive as props and every edit leaves
 * through `onUpdateSettings` carrying EXACTLY ONE key, so the shallow top-level
 * merge in `useSettings` cannot lose a sibling field.
 */
export interface ReplayScaleSettingsMenuProps {
  /** The five stored scale-display values. Raw as persisted — resolved here for display. */
  settings: Pick<AppSettings, ReplayScaleSettingKey>;
  /** `useSettings().updateSettings`, threaded down. Never called with more than one key. */
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  /**
   * Runs the price scale's Auto command. An ACTION, never a setting: the library
   * turns auto-scaling off by itself when the user drags the axis and says
   * nothing about it, so a stored boolean would go stale and the menu row would
   * stop working. Nothing is persisted when this is invoked.
   */
  onAutoScale: () => void;
  /** Escalates to the Full Chart Settings dialog. The page owns the swap. */
  onOpenFullSettings: () => void;
}

/**
 * The Quick Menu surface's horizontal padding, in CSS px.
 *
 * OWNED HERE, applied by `ReplaySettings` to the popover box. That looks
 * backwards for one line and is deliberate: the flyout below is the only thing
 * that has to KNOW the number — it hangs off a row sitting inside this padding,
 * so it must clear exactly this much to land outside the menu — and putting it
 * in `ReplaySettings` instead would make the two modules import each other. A
 * cycle would leave whichever evaluated second reading the other's constant in
 * its temporal dead zone, which is a crash, not a style bug.
 */
export const REPLAY_QUICK_MENU_INLINE_PADDING_PX = 10;

/** Which flyout is open. One value, so Labels + Lines at once is unrepresentable. */
type Submenu = 'none' | 'labels' | 'lines';

/**
 * The two checkbox rows each submenu holds, as data.
 *
 * A list rather than hand-written JSX: the UX-5B targeted completion added three
 * of these rows by adding three entries, and the previous-day-close pair will
 * arrive the same way once a futures trading-session authority exists. What must
 * NOT happen is an entry with no real behaviour — the field has to exist and
 * reach the chart first, which is why there is still no previous-day-close,
 * indicator or countdown row here.
 */
const SUBMENU_ITEMS: Record<Exclude<Submenu, 'none'>, ReadonlyArray<{
  key: Exclude<ReplayScaleSettingKey, 'replayPriceScaleMode' | 'replayInvertScale'>;
  label: string;
}>> = {
  labels: [
    { key: 'replaySymbolNameLabelVisible', label: 'Symbol name label' },
    { key: 'replayLastValueVisible',       label: 'Symbol last price label' },
    { key: 'replayHighLowLabelsVisible',   label: 'High and low price labels' },
    { key: 'replayAlignLabels',            label: 'No overlapping labels' },
  ],
  lines: [
    { key: 'replayPriceLineVisible',      label: 'Price line' },
    { key: 'replayHighLowLinesVisible',   label: 'High and low price lines' },
  ],
};

const SUBMENU_LABEL: Record<Exclude<Submenu, 'none'>, string> = {
  labels: 'Labels',
  lines:  'Lines',
};

const ROOT: CSSProperties = { display: 'grid', gap: 1 };

/**
 * One menu row. The check column is reserved on EVERY row, including the ones
 * that carry no state, so the labels align in a single column instead of
 * shifting left and right as options are toggled.
 */
const ROW: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6,
  width: '100%', textAlign: 'left',
  background: 'none', border: 'none', borderRadius: 4,
  padding: '4px 4px', color: C.text, fontSize: 10.5,
  cursor: 'pointer', lineHeight: 1.35,
};

const CHECK: CSSProperties = {
  width: 10, flexShrink: 0, color: C.blue, fontSize: 9, textAlign: 'center',
};

/** The `>` affordance on a row that opens a flyout. */
const CHEVRON: CSSProperties = { marginLeft: 'auto', color: C.dim, fontSize: 9 };

const SEPARATOR: CSSProperties = {
  height: 1, background: C.border, margin: '3px 0', border: 'none',
};

/**
 * THE FLYOUT, and why it needs no measurement.
 *
 * It opens LEFTWARD, because the popover it belongs to is already pinned to the
 * inside edge of the right price scale — anything opening rightward would cross
 * the axis it is describing. `right: 100%` is relative to this row's own
 * wrapper, so the surface is positioned against the menu rather than against the
 * viewport, the chart or a guessed price-scale width. The published scale width
 * is not consulted here at all: UX-4R already spent it once, on the popover, and
 * everything inside inherits that placement for free.
 *
 * The offset out is the menu's own inline padding plus a clearance, because the
 * row this hangs off sits inside that padding: without it the flyout would
 * overlap the menu's left edge by exactly the padding. Both surfaces read the
 * one constant above, so re-padding the menu moves the flyout with it.
 *
 * `top: -6px` lifts the first flyout row level with the parent row rather than
 * with the wrapper's padding box, so the two read as one horizontal line.
 */
const FLYOUT_CLEARANCE_PX = 6;

const FLYOUT: CSSProperties = {
  position: 'absolute', right: '100%', top: -6,
  marginRight: REPLAY_QUICK_MENU_INLINE_PADDING_PX + FLYOUT_CLEARANCE_PX,
  width: 178, maxWidth: '60vw',
  background: 'rgba(13, 20, 33, 0.94)', border: `1px solid ${C.border}`,
  borderRadius: 8, padding: '6px 8px',
  display: 'grid', gap: 1,
  zIndex: 1,
};

const PARENT_ROW_WRAPPER: CSSProperties = { position: 'relative' };

/** Moves focus within one menu level. Wraps, like a real menu. */
function focusSibling(container: HTMLElement | null, current: EventTarget | null, step: 1 | -1): void {
  if (container === null) return;
  const items = Array.from(container.querySelectorAll<HTMLElement>('[data-replay-menu-item]'));
  if (items.length === 0) return;
  const index = items.findIndex((item) => item === current);
  const next = index === -1 ? 0 : (index + step + items.length) % items.length;
  items[next].focus();
}

export function ReplayScaleSettingsMenu({
  settings, onUpdateSettings, onAutoScale, onOpenFullSettings,
}: ReplayScaleSettingsMenuProps) {
  /*
   * Submenu state is LOCAL, and that is the whole design.
   *
   * The page's `chartSettingsSurface` already says which settings surface owns
   * the screen; which flyout is open inside one of them is not a third surface
   * and must not become page state. Because the popover unmounts this component
   * when Quick Settings closes, this value resets to 'none' by construction —
   * closing the menu, opening Full Settings and pressing Escape all clear it
   * without a single line of code saying so.
   */
  const [submenu, setSubmenu] = useState<Submenu>('none');
  const rootRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  /** The row a flyout was opened from, so ArrowLeft can put focus back on it. */
  const parentRowRef = useRef<HTMLButtonElement | null>(null);

  const mode = resolveReplayPriceScaleMode(settings.replayPriceScaleMode);

  const openSubmenu = (next: Exclude<Submenu, 'none'>, row: HTMLButtonElement | null) => {
    parentRowRef.current = row;
    setSubmenu(next);
    // The flyout is rendered in the same commit, so focusing its first row has
    // to wait for it to exist. A frame is enough and needs no layout effect.
    requestAnimationFrame(() => {
      flyoutRef.current?.querySelector<HTMLElement>('[data-replay-menu-item]')?.focus();
    });
  };

  const closeSubmenu = () => {
    setSubmenu('none');
    parentRowRef.current?.focus();
  };

  /*
   * Root-level keys. ESCAPE IS DELIBERATELY NOT HANDLED HERE: `ReplaySettings`
   * already owns one document-level Escape listener that closes the whole Quick
   * Settings surface and returns focus to the gear, and the accepted contract is
   * that ONE Escape closes settings entirely however deep the user is. Adding a
   * handler here would make a submenu cost an extra Escape and would put a
   * second listener in competition with the accepted one.
   */
  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); focusSibling(rootRef.current, event.target, 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusSibling(rootRef.current, event.target, -1); }
  };

  const onFlyoutKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); closeSubmenu(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); focusSibling(flyoutRef.current, event.target, 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusSibling(flyoutRef.current, event.target, -1); }
  };

  const parentRow = (id: Exclude<Submenu, 'none'>) => {
    const open = submenu === id;
    return <div key={id} style={PARENT_ROW_WRAPPER}>
      <button type="button" data-replay-menu-item="" data-replay-submenu-parent={id}
        role="menuitem" aria-haspopup="menu" aria-expanded={open} style={ROW}
        onClick={(event) => open ? closeSubmenu() : openSubmenu(id, event.currentTarget)}
        onKeyDown={(event) => {
          // ArrowRight opens; Enter and Space are the button's own activation and
          // already reach the click handler above, so they are not re-handled.
          if (event.key !== 'ArrowRight') return;
          event.preventDefault();
          if (!open) openSubmenu(id, event.currentTarget);
        }}>
        <span style={CHECK} aria-hidden="true"></span>
        {SUBMENU_LABEL[id]}
        <span style={CHEVRON} aria-hidden="true">›</span>
      </button>

      {open && <div ref={flyoutRef} data-replay-scale-menu-flyout={id}
        role="menu" aria-label={SUBMENU_LABEL[id]} style={FLYOUT} onKeyDown={onFlyoutKeyDown}>
        {SUBMENU_ITEMS[id].map(({ key, label }) => {
          // The stored value, defaulting to this field's own released state.
          // Reading the default rather than assuming "on" is what lets the two
          // new opt-in rows sit beside the three that ship enabled.
          const stored = settings[key];
          const checked = typeof stored === 'boolean' ? stored : REPLAY_SCALE_DEFAULTS[key];
          return <button key={key} type="button" data-replay-menu-item=""
            data-replay-menu-key={key}
            role="menuitemcheckbox" aria-checked={checked} style={ROW}
            onClick={() => onUpdateSettings({ [key]: !checked })}>
            <span style={CHECK} aria-hidden="true">{checked ? '✓' : ''}</span>
            {label}
          </button>;
        })}
      </div>}
    </div>;
  };

  return <div ref={rootRef} data-replay-scale-menu="" style={ROOT} onKeyDown={onRootKeyDown}>
    {/* An ACTION, so no check column state and nothing persisted. */}
    <button type="button" data-replay-menu-item="" data-replay-menu-action="auto"
      role="menuitem" style={ROW} onClick={onAutoScale}>
      <span style={CHECK} aria-hidden="true"></span>
      Auto (fits data to screen)
    </button>

    <button type="button" data-replay-menu-item="" data-replay-menu-key="replayInvertScale"
      role="menuitemcheckbox" aria-checked={settings.replayInvertScale === true} style={ROW}
      onClick={() => onUpdateSettings({ replayInvertScale: !(settings.replayInvertScale === true) })}>
      <span style={CHECK} aria-hidden="true">{settings.replayInvertScale === true ? '✓' : ''}</span>
      Invert scale
    </button>

    <hr style={SEPARATOR} />

    {/* The four modes, in the frozen presentation order held by the resolver.
        Radio semantics, because exactly one mode is active and selecting one
        deselects the rest — which the single stored value already guarantees. */}
    {REPLAY_PRICE_SCALE_MODES.map(({ key, label }) => (
      <button key={key} type="button" data-replay-menu-item="" data-replay-menu-mode={key}
        role="menuitemradio" aria-checked={mode === key} style={ROW}
        onClick={() => onUpdateSettings({ replayPriceScaleMode: key as ReplayPriceScaleMode })}>
        <span style={CHECK} aria-hidden="true">{mode === key ? '✓' : ''}</span>
        {label}
      </button>
    ))}

    <hr style={SEPARATOR} />

    {parentRow('labels')}
    {parentRow('lines')}

    <hr style={SEPARATOR} />

    {/* UX-5A's escalation, unchanged: the page closes this surface and opens the
        Full Chart Settings dialog, where the six candle colours now live. */}
    <button type="button" data-replay-menu-item="" data-replay-menu-action="more-settings"
      role="menuitem" style={ROW} onClick={onOpenFullSettings}>
      <span style={CHECK} aria-hidden="true"></span>
      More settings…
    </button>
  </div>;
}
