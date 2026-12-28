/**
 * hooks/useSettings.ts
 *
 * Phase 2A hook — manages application-level settings.
 *
 * Settings are stored under key 'fxj_v4_settings' (new in Phase 2A).
 * This key did not exist in the original single-file app, so there
 * is no existing data to migrate or break.
 *
 * Backward compatibility: PRESERVED
 * - No existing LocalStorage keys touched
 * - No existing calculations affected
 * - Settings are entirely additive
 *
 * Sync architecture rewrite (SYNC_ARCHITECTURE_SPEC.md §13 Step 2): the
 * Phase 4 cloud write-through layer (services/cloudSync.ts) and its
 * hydrate-once-after-migration logic have been removed. This hook is
 * pure local-storage read/write again — no network calls, no auth
 * dependency. Cross-device sync is offline until the new Sync Engine
 * is wired in (§13 Step 5); this is an explicitly sanctioned
 * intermediate state, not a regression.
 *
 * §13 Step 3: internal state is now a `SingletonRecord<AppSettings>` —
 * sync metadata plus the settings content under `.data` — per
 * §3.1/§3.2. This is the PERMANENT local record model; Phase 5 only
 * changes what values a mutation writes into the metadata fields
 * (`syncStatus`, `localUpdatedAt`), never this shape or the
 * `loadSettings`/`saveSettings` contract. `settings` (the value
 * returned to callers) is unchanged — every existing consumer of this
 * hook is unaffected.
 */

import { journalChanges } from '@services/journalChanges.js';
import { useRef, useState, useEffect, useCallback } from 'react';
import { useUserStorage } from '@contexts/UserStorageContext.js';
import { createSyncMetadata, refreshForLocalWrite } from '@sync/record.js';
import type { SingletonRecord } from '@sync/record.js';
import { notifyLocalMutation } from '@sync/syncEngine.js';
import { reportLocalPersistenceFailure } from '@services/localPersistenceEvents.js';
import { REPLAY_CANDLE_DEFAULTS } from '@calculations/replayAppearance.js';
import { REPLAY_SCALE_DEFAULTS, type ReplayPriceScaleMode } from '@calculations/replayScaleDisplay.js';
import { REPLAY_CANVAS_DEFAULTS } from '@calculations/replayCanvas.js';
import { REPLAY_STATUS_DEFAULTS } from '@calculations/replayStatusLine.js';

// ─── Types ───────────────────────────────────────────────────

// Declared as a type alias rather than an `interface` (Phase 6f): the
// resolver's `saveSettings` takes the opaque `SingletonRecord<Record<
// string, unknown>>` that src/sync/ uses everywhere for singleton
// content, and TypeScript only gives object *type aliases* an implicit
// index signature — an `interface` is not assignable to
// `Record<string, unknown>` even when its fields match. Structurally
// identical for every consumer; purely a type-level change with no
// runtime effect.
export type AppSettings = {
  /** Currency symbol shown in the UI.  Default: '$' */
  currency: string;
  /** Default risk % used in the Position Calculator.  Default: 1 */
  riskPercent: number;
  /*
   * Replay UX Refresh UX-4 — the six Replay candlestick colours.
   *
   * FLAT AND TOP-LEVEL, deliberately, rather than one nested
   * `replayAppearance` object. Both halves of this hook merge SHALLOWLY:
   * hydration is `{ ...DEFAULT_SETTINGS, ...saved.data }` and an update is
   * `{ ...r.data, ...patch }`. Under a nested object a caller patching one
   * colour would overwrite the other five, and a record persisted with fewer
   * sub-fields would hydrate them as `undefined` with no defaulting. Flat
   * keys make both failures structurally impossible without changing one line
   * of the merge behaviour above.
   *
   * Values are `#RRGGBB` strings. NOTHING VALIDATES THEM HERE — this hook
   * performs no value validation for any field and UX-4 does not widen that.
   * Validation and per-field fallback live at the consumption boundary, in
   * `@calculations/replayAppearance.js`.
   */
  replayUpColor: string;
  replayDownColor: string;
  replayBorderUpColor: string;
  replayBorderDownColor: string;
  replayWickUpColor: string;
  replayWickDownColor: string;
  /*
   * Replay UX Refresh UX-5B — the five Replay price-scale DISPLAY preferences.
   *
   * Flat and top-level for exactly the reasons spelled out above; the shallow
   * merge that makes that necessary has not changed. Nothing validates them
   * here either — validation and per-field fallback live at the consumption
   * boundary, in `@calculations/replayScaleDisplay.js`.
   *
   * Every one of these is a RENDERING option. None is read by any calculation,
   * none transforms a bar, a fill or an execution price, and the relative modes
   * leave `coordinateToPrice` returning absolute canonical prices.
   */
  replayPriceScaleMode: ReplayPriceScaleMode;
  replayInvertScale: boolean;
  replayAlignLabels: boolean;
  replayLastValueVisible: boolean;
  replayPriceLineVisible: boolean;
  /*
   * UX-5B targeted completion — the symbol-name label and the visible-range
   * high/low reference lines. Flat, additive, and defaulting to `false`: they
   * draw furniture the released chart never had, so an existing record must not
   * gain it silently. Validation still lives in the resolver, not here.
   */
  replaySymbolNameLabelVisible: boolean;
  replayHighLowLinesVisible: boolean;
  replayHighLowLabelsVisible: boolean;
  /*
   * Replay UX Refresh UX-5C-a — the six Replay CANVAS preferences.
   *
   * Flat and top-level for exactly the reasons spelled out above; the shallow
   * merge that makes that necessary has not changed. Nothing validates them here
   * either — validation and per-field fallback live at the consumption boundary,
   * in `@calculations/replayCanvas.js`.
   *
   * Every one of these describes the PLOT SURFACE — the background, the axis
   * text and the two grids. None is read by any calculation, none transforms a
   * bar, a fill or an execution price, and none can reach a candle colour, an
   * execution marker, AVG, STOP or the H/L reference lines: those are series
   * options and chart primitives painted from a separate hardcoded palette.
   *
   * Unlike the three UX-5B reference fields, every default here reproduces what
   * the released chart already drew, so a stored record written before these
   * existed renders pixel-identically.
   */
  replayCanvasBackground: string;
  replayCanvasTextColor: string;
  replayCanvasVertGridColor: string;
  replayCanvasVertGridVisible: boolean;
  replayCanvasHorzGridColor: string;
  replayCanvasHorzGridVisible: boolean;
  /*
   * Replay UX Refresh UX-5C-b — the one Replay STATUS LINE preference.
   *
   * Flat and top-level for exactly the reasons spelled out above, and validated
   * nowhere here: per-field fallback lives at the consumption boundary, in
   * `@calculations/replayStatusLine.js`.
   *
   * It governs one thing — whether the chart status row carries the OHLC of the
   * bar already on screen. It reads no bar, transforms no price and cannot reach
   * an execution: the values it shows are advisory chart-bar text.
   *
   * Unlike the six Canvas fields, its default does NOT reproduce the released
   * chart. The released status row carried only the Replay time, so a record
   * written before this field gains the OHLC group — which is the decision this
   * phase made, not a side effect of the default.
   */
  replayStatusOhlcVisible: boolean;
  /**
   * Future fields go here (theme, dateFormat, timezone, etc.).
   * Defined here so Phase 8+ can extend without touching storage keys.
   */
};

// ─── Defaults ────────────────────────────────────────────────

export const DEFAULT_SETTINGS: AppSettings = {
  currency:    '$',
  riskPercent: 1,
  // SPREAD, never restated. The released candle colours have exactly one
  // authority (UX-4), and a literal here could silently drift from the one the
  // chart and the Quick Settings Reset both read.
  ...REPLAY_CANDLE_DEFAULTS,
  // SPREAD for the same reason: UX-5B's released scale-display values have one
  // authority, and the chart and the Quick Menu both read it.
  ...REPLAY_SCALE_DEFAULTS,
  // SPREAD for the same reason a third time: UX-5C-a's released canvas values
  // have one authority, and the chart and the Canvas category's Reset both read
  // it. These four colours are no longer written down inside `ReplayChart`.
  ...REPLAY_CANVAS_DEFAULTS,
  // SPREAD for the same reason a fourth time: UX-5C-b’s one status-line value
  // has one authority, and the Status line category’s Reset reads the same one.
  ...REPLAY_STATUS_DEFAULTS,
};

// ─── Hook ────────────────────────────────────────────────────

export interface UseSettingsReturn {
  /** Current settings object */
  settings: AppSettings;
  /** Update one or more settings fields */
  updateSettings: (patch: Partial<AppSettings>) => void;
  /** Reset all settings to DEFAULT_SETTINGS */
  resetSettings: () => void;
  /** False until the initial async load has completed (Phase 6f). See the hook body. */
  hydrated: boolean;
}

/**
 * useSettings
 *
 * Provides app-level settings with LocalStorage persistence.
 *
 * Usage:
 *   const { settings, updateSettings } = useSettings();
 *   updateSettings({ currency: '€' });
 */
export function useSettings(): UseSettingsReturn {
  const { database } = useUserStorage();
  // PHASE 6f — ASYNC HYDRATION. Reads now go through the resolver
  // (services/localDatabase.ts), whose API is asynchronous because
  // IndexedDB is (§3.4). The initial state is therefore the
  // "nothing saved yet" branch of what the old synchronous initializer
  // computed; if storage actually held a record, the hydration effect
  // below replaces it. Net result once hydrated is identical to before.
  const [record, setRecord] = useState<SingletonRecord<AppSettings>>(
    () => ({ ...createSyncMetadata(), data: DEFAULT_SETTINGS }),
  );
  const persisted = useRef(record);
  const acceptSaved = useCallback((saved: NonNullable<Awaited<ReturnType<typeof database.loadSettings>>>) => {
    const next = { ...saved, data: { ...DEFAULT_SETTINGS, ...(saved.data as Partial<AppSettings>) } };
    persisted.current = next;
    setRecord(next);
  }, []);
  useEffect(() => journalChanges.settings.subscribe(database, acceptSaved), [database, acceptSaved]);
  const [hydrated, setHydrated] = useState(false);
  // Phase 6g-2 prerequisite (audit Issue #1). Tracks that the initial
  // READ failed, which is a different condition from "not yet loaded":
  // hydration still completes (so the app is never stuck), but this
  // hook's state is now only the placeholder above, NOT the user's
  // stored data — so persisting it would overwrite real records with
  // defaults. See the persist effect below.
  const [loadFailed, setLoadFailed] = useState(false);

  // Cancellation only — deliberately NO "already started" ref guard.
  // <React.StrictMode> runs this effect, then its cleanup, then the
  // effect again in development. A ref guard would let the first run
  // start the load, the cleanup would cancel it, and the second run
  // would return early — leaving the hook permanently unhydrated and
  // the app stuck on its loading gate. Cancellation alone is correct:
  // the re-run starts a fresh load whose own `cancelled` flag is false.
  // Running twice is harmless because nothing is minted in here —
  // `createSyncMetadata()` lives in the useState initializer above, so
  // this effect only ever reads and applies.
  //
  // READ-FAILURE HANDLING (audit Issue #1): a rejected load must not
  // become an unhandled rejection, and must not leave `hydrated` false
  // forever — App.jsx's gate has no timeout, so that would strand the
  // user on the loading spinner permanently with no explanation. The
  // failure is reported through the same §3.4 layer BD-1 uses for write
  // failures, and hydration is completed via `finally` so the UI is
  // always released. Unreachable while the cutover marker is absent:
  // the resolver routes to LocalStorage, whose `storageGet` swallows
  // every error and cannot reject (services/storage.js).
  useEffect(() => {
    let cancelled = false;
    database.loadSettings()
      .then((saved) => {
        if (cancelled) return;
        if (saved) {
          acceptSaved(saved);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadFailed(true);
        reportLocalPersistenceFailure('settings', err);
      })
      .finally(() => {
        if (!cancelled) setHydrated(true);
      });
    return () => { cancelled = true; };
  }, [database, acceptSaved]);

  // Persist whenever the record changes — but NEVER before hydration
  // finishes, which would write the placeholder above over real stored
  // data on every app start. The write that fires when `hydrated` flips
  // true is the same redundant write-back the synchronous version
  // performed on mount, so this is behaviour-preserving.
  //
  // `loadFailed` suppresses persistence for the same reason, in the one
  // case where hydration completed WITHOUT the stored data: writing the
  // placeholder then would silently replace the user's real settings
  // with defaults — turning a transient read error into permanent data
  // loss (Principle 1). Releasing the UI gate while refusing to write
  // is the only combination that is both non-blocking and non-destructive.
  useEffect(() => {
    if (!hydrated || loadFailed) return;
    // Phase 6g-1 (BD-1): see useTrades.ts for the full rationale.
    // Hydration, defaults and cloud updates are not local edits.
    if (persisted.current === record) return;
    persisted.current = record;
    database.saveSettings(record).then(() => notifyLocalMutation('settings')).catch((err) => reportLocalPersistenceFailure('settings', err));
  }, [database, record, hydrated, loadFailed]);

  const settings = record.data;

  // §5.1/§6.1/§9.1: an ordinary edit -> `dirty` — never a tombstone;
  // Settings is a singleton, never deleted (same reasoning as
  // useLists.ts's updateList/resetList/resetAllLists).
  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setRecord((r) => {
      const withData = { ...r, data: { ...r.data, ...patch } };
      return { ...withData, ...refreshForLocalWrite(withData) };
    });
  }, []);

  const resetSettings = useCallback(() => {
    setRecord((r) => {
      const withData = { ...r, data: DEFAULT_SETTINGS };
      return { ...withData, ...refreshForLocalWrite(withData) };
    });
  }, []);

  return { settings, updateSettings, resetSettings, hydrated };
}
