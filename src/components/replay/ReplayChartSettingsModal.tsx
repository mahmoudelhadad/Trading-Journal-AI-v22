import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Button } from '@components/ui/Button.js';
import { Modal } from '@components/ui/Modal.js';
import { REPLAY_CANDLE_CONTROLS } from './ReplaySettings.js';
import {
  REPLAY_CANDLE_DEFAULTS, resolveReplayCandleColor, type ReplayCandleColorKey,
} from '@calculations/replayAppearance.js';
import { COLORS as C } from '@constants/lists.js';
import type { AppSettings } from '@hooks/useSettings.js';

/**
 * components/replay/ReplayChartSettingsModal.tsx
 *
 * Replay UX Refresh UX-5A — the FULL CHART SETTINGS shell.
 *
 * ── WHAT THIS COMPONENT IS ─────────────────────────────────────
 * A second VIEW onto the settings UX-4 already owns, never a second store. It
 * holds no hook, no key, no context and no draft: `settings` arrives as a prop
 * and every edit leaves through `onUpdateSettings`, which is
 * `useSettings().updateSettings` threaded down from `App.jsx` exactly as it is
 * for the Quick Settings popover. That is what makes the two surfaces agree
 * without a line of synchronisation code — they are rendering one value.
 *
 * ── ONE CATEGORY, BECAUSE ONE IS IMPLEMENTED ───────────────────
 * The navigation is a real tablist rather than a heading, so a later phase adds
 * a tab by adding an entry to `CATEGORIES` and a branch to the panel. What it
 * deliberately does NOT contain is a disabled or placeholder tab for Canvas,
 * Scales, Status line, Trading, Replay, Timezone or Templates. A control that
 * cannot act is not a preview of a feature, it is a lie about one, so those tabs
 * appear when their phase implements them and not one commit earlier.
 *
 * ── LIVE, LIKE EVERY OTHER SETTING IN THIS APPLICATION ─────────
 * Immediate-save. No OK, no Apply, no Cancel, no preview state, no
 * revert-on-close. `useSettings` persists on write and the Quick Settings
 * popover already applies instantly; a draft model here would give ONE field two
 * different commit semantics depending on which surface the user opened it from.
 * Closing this dialog therefore means exactly one thing: the dialog closed.
 *
 * ── WHAT IT REUSES RATHER THAN RESTATES ────────────────────────
 *   the six labels and their frozen order   `REPLAY_CANDLE_CONTROLS`
 *   validation and per-field fallback       `resolveReplayCandleColor`
 *   the released defaults for Reset         `REPLAY_CANDLE_DEFAULTS`
 *   the backdrop, click-to-close and layer  `ui/Modal`
 * No colour literal, no default and no field name is written down here.
 */
export interface ReplayChartSettingsModalProps {
  open: boolean;
  /**
   * Closes the dialog. The CALLER also owns returning focus to the scale-corner
   * gear, because the caller is the only one that can see the gear: this
   * component is rendered at page level, not inside the corner cell, so it has
   * no reference to it. See `focusChartSettingsGear`.
   */
  onClose: () => void;
  /** The six stored colours. Raw as persisted — this surface resolves for display. */
  settings: Pick<AppSettings, ReplayCandleColorKey>;
  /** `useSettings().updateSettings`, threaded down. One key per control edit. */
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

/**
 * The implemented categories, in navigation order. UX-5A ships exactly one.
 * A list of one rather than a hardcoded heading because the SHELL is the
 * deliverable of this phase and the next category must cost a data entry.
 */
const CATEGORIES = [{ id: 'symbol', label: 'Symbol' }] as const;

type CategoryId = (typeof CATEGORIES)[number]['id'];

const TITLE_ID = 'replay-chart-settings-title';
const tabId = (id: CategoryId) => `replay-chart-settings-tab-${id}`;
const panelId = (id: CategoryId) => `replay-chart-settings-panel-${id}`;
/**
 * Distinct from the popover's `replay-settings-*` ids on purpose. The two
 * surfaces are mutually exclusive today, so no collision can occur in practice —
 * but a duplicated DOM id is the kind of latent defect that only shows up once
 * someone changes something unrelated, and `htmlFor` is what makes these
 * controls accessible at all.
 */
const inputId = (key: ReplayCandleColorKey) => `replay-chart-settings-${key}`;

/**
 * THE PANEL, and the whole of its responsive behaviour.
 *
 * `ui/Modal` supplies the fixed backdrop, the 300 layer, the outside-click close
 * and `overflowY: auto`, so this is only the bounded card inside it. `maxHeight`
 * keeps a tall category inside the viewport; the content column below scrolls
 * rather than the page.
 */
const PANEL: CSSProperties = {
  background: C.card, border: `1px solid ${C.border}`, borderRadius: 12,
  width: '100%', maxWidth: 640, marginTop: 16, marginBottom: 20,
  display: 'flex', flexDirection: 'column', maxHeight: '85vh',
};

const HEADER: CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  gap: 8, padding: '10px 12px', borderBottom: `1px solid ${C.border}`, flexShrink: 0,
};

const TITLE: CSSProperties = {
  color: C.white, fontSize: 13, fontWeight: 700, margin: 0,
};

const CLOSE_BUTTON: CSSProperties = {
  background: 'none', border: 'none', color: C.dim, fontSize: 18,
  lineHeight: 1, cursor: 'pointer', padding: '0 4px',
};

/**
 * NAVIGATION LEFT, CONTENT RIGHT — and the reason there is no media query.
 *
 * The two columns are flex items with basis values that cannot both fit in a
 * narrow dialog, and `flexWrap` does the rest: on a desktop dialog the rail sits
 * to the left of the content, and below roughly 470 px of inner width the
 * content wraps beneath the rail, which then spans the full width as a compact
 * strip. No breakpoint constant, no `matchMedia`, no viewport listener and no
 * second layout mode to keep in sync — the layout answers the question the box
 * is actually asking, which is "do these two fit side by side".
 */
const BODY: CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: 10, padding: 12,
  overflowY: 'auto', minHeight: 0,
};

/**
 * The rail reads as a distinct surface through its own background rather than
 * through a right border: a border would be drawn on the wrong edge the moment
 * the columns wrap, and detecting that in CSS would need a container query for a
 * purely decorative line.
 */
const NAV: CSSProperties = {
  flex: '1 1 148px', minWidth: 132, alignSelf: 'flex-start',
  background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, padding: 6,
  display: 'flex', flexDirection: 'column', gap: 2,
};

const navItem = (active: boolean): CSSProperties => ({
  display: 'block', width: '100%', textAlign: 'left',
  background: active ? '#1A3A6B' : 'none', color: active ? C.blue : C.dim,
  border: 'none', borderRadius: 6, padding: '7px 9px',
  fontSize: 11, fontWeight: 600, cursor: 'pointer',
});

const CONTENT: CSSProperties = {
  flex: '999 1 300px', minWidth: 240, display: 'grid', gap: 8, alignContent: 'start',
};

const GROUP_LABEL: CSSProperties = {
  color: C.dim, fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4,
};

const ROW: CSSProperties = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
};

const LABEL: CSSProperties = { color: C.text, fontSize: 11 };

/**
 * The same native `<input type="color">` the Quick Settings popover uses, at
 * this surface's slightly roomier density. Native for the same reasons stated
 * there: it brings the platform picker, the keyboard behaviour and `#rrggbb`
 * normalisation, and the shared `ui/Input` atom has no `color` type and the
 * wrong metrics for a swatch.
 */
const SWATCH: CSSProperties = {
  width: 56, height: 26, padding: 0,
  background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 5,
  cursor: 'pointer', flexShrink: 0,
};

const FOOTER: CSSProperties = { marginTop: 4 };

/** Everything inside the panel a Tab press may land on. */
const FOCUSABLE = 'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])';

function focusableItems(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((element) => !element.hasAttribute('disabled'));
}

export function ReplayChartSettingsModal({
  open, onClose, settings, onUpdateSettings,
}: ReplayChartSettingsModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [category, setCategory] = useState<CategoryId>('symbol');

  /*
   * Escape and the focus trap, in one listener for one reason: both are only
   * meaningful while the dialog is mounted, and a single effect cannot leave one
   * of them attached after the other is gone.
   *
   * ESCAPE DOES NOT STOP PROPAGATION. The page's Focus handler defers to this
   * dialog through STATE, not through event order — it stands down for any key
   * event during which this surface is open — so swallowing the event would buy
   * nothing and would silently break the moment another surface needed to see
   * it. One Escape closes this dialog; the next one leaves Focus.
   *
   * The trap is a wrap, not a cage on `focusin`: it moves focus only when Tab
   * would otherwise leave the panel, so a user's own click inside the dialog and
   * the browser's native colour picker are both left completely alone.
   */
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel === null) return;
    // Initial focus on the FIRST category: the top of the dialog's own tab
    // order, so a keyboard user's next Tab walks INTO the settings rather than
    // starting somewhere in the middle of them. Deliberately the first tab
    // rather than the selected one, which keeps this effect independent of
    // `category` — depending on it would re-run the whole listener and steal
    // focus back to the rail every time a later phase's tab is chosen.
    panel.querySelector<HTMLElement>('[role="tab"]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { onClose(); return; }
      if (event.key !== 'Tab') return;
      const items = focusableItems(panel);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return <Modal onClose={onClose}>
    <div ref={panelRef} data-replay-chart-settings-dialog=""
      role="dialog" aria-modal="true" aria-labelledby={TITLE_ID} style={PANEL}>
      <div style={HEADER}>
        <h2 id={TITLE_ID} style={TITLE}>Chart settings</h2>
        <button type="button" aria-label="Close chart settings" title="Close chart settings"
          onClick={onClose} style={CLOSE_BUTTON}>×</button>
      </div>

      <div style={BODY}>
        <div role="tablist" aria-label="Chart settings categories" aria-orientation="vertical" style={NAV}>
          {CATEGORIES.map((item) => (
            <button key={item.id} type="button" id={tabId(item.id)}
              data-replay-chart-settings-tab={item.id}
              role="tab" aria-selected={category === item.id} aria-controls={panelId(item.id)}
              onClick={() => setCategory(item.id)} style={navItem(category === item.id)}>
              {item.label}
            </button>
          ))}
        </div>

        <div id={panelId(category)} role="tabpanel" aria-labelledby={tabId(category)}
          data-replay-chart-settings-panel={category} style={CONTENT}>
          <div style={GROUP_LABEL}>Candles</div>
          {REPLAY_CANDLE_CONTROLS.map(({ key, label }) => (
            <div key={key} style={ROW}>
              {/* A REAL associated label, for the same reason the popover does
                  not use `FormField` here: its label is a styled <div> with no
                  `htmlFor`, which would leave every swatch anonymous. */}
              <label htmlFor={inputId(key)} style={LABEL}>{label}</label>
              <input id={inputId(key)} type="color" style={SWATCH}
                // The RESOLVED value, so a malformed persisted colour shows as
                // its released default here exactly as the chart draws it and
                // exactly as the popover shows it.
                value={resolveReplayCandleColor(key, settings[key])}
                onChange={(event) => onUpdateSettings({ [key]: event.target.value })} />
            </div>
          ))}
          {/* SCOPED to this category's own fields. Deliberately not
              `resetSettings()`, which is the global authority and would also
              clear currency and default risk %. It resolves to the same six
              released defaults the popover's "Reset candle colours" does,
              because both spread the one `REPLAY_CANDLE_DEFAULTS`. */}
          <div style={FOOTER}>
            <Button size="sm" variant="secondary" fullWidth
              onClick={() => onUpdateSettings({ ...REPLAY_CANDLE_DEFAULTS })}>
              Reset this section
            </Button>
          </div>
        </div>
      </div>
    </div>
  </Modal>;
}
