import { journalChanges } from './journalChanges.js';
/**
 * services/syncStores.ts
 *
 * Phase 5a — SYNC_ARCHITECTURE_SPEC.md §13 Step 5 / §3.3.
 *
 * The concrete wiring for src/sync/localStores.ts's generic factories:
 * this is where the real per-table read/write functions actually get
 * injected. Mirrors the layering already established across this
 * codebase — services/ is where every other piece of "real" I/O lives
 * (storage.js, supabaseClient.ts) — so that src/sync/ itself stays
 * exactly as free of concrete-module imports as it was at the end of
 * Phase 4.
 *
 * PHASE 6f — READS AND WRITES NOW GO THROUGH THE RESOLVER: every
 * `load`/`save`/`remove` injected below comes from
 * services/localDatabase.ts instead of services/storage.js directly, so
 * the Sync Engine's store layer reads and writes whichever local backend
 * is currently authoritative (§13 Step 6 sub-step 5) rather than being
 * hard-wired to LocalStorage. Nothing else about this file changed:
 * the factory calls, the bundle shapes, and the exported function names
 * are all exactly as Phases 5a/5e left them.
 *
 * NO BEHAVIORAL CHANGE WHILE THE MARKER IS ABSENT: the resolver routes
 * to LocalStorage until the cutover completion marker exists, and the
 * cutover is still never executed (it has no caller anywhere). So on
 * every real installation these functions read and write exactly the
 * same LocalStorage keys, with exactly the same contents, as before.
 *
 * `localStorageCursors` MOVED OUT: it now lives in
 * services/localDatabase.ts. It had to, because this file importing the
 * resolver while the resolver imported the cursor accessor from here
 * would have formed a genuine circular dependency — see that module's
 * note on the relocation. The resolver is its only consumer now.
 */

import type { ScopedLocalDatabase } from '@services/localDatabase.js';
import {
  createCollectionStores,
  createSingletonStores,
  createCollectionTier2ResolutionStore,
  createSingletonTier2ResolutionStore,
  type LocalStoreBundle,
  type Tier2ResolutionStore,
} from '@sync/localStores.js';
import type { SyncTableName } from '@sync/scheduler.js';
import type { SingletonRecord } from '@sync/record.js';
import type { RawTrade } from '@apptypes/trade.js';
import type { Account } from '@apptypes/account.js';

// ─── Per-table store bundles ──────────────────────────────────────────

export function createTradesStores(database: ScopedLocalDatabase): LocalStoreBundle {
  return createCollectionStores<RawTrade>(
    'trades',
    () => database.loadTrades(),
    async (items) => {
      await database.saveTrades(items);
      journalChanges.trades.publish(database, items);
    },
    database.cursors,
  );
}

export function createAccountsStores(database: ScopedLocalDatabase): LocalStoreBundle {
  return createCollectionStores<Account>(
    'accounts',
    // `loadAccounts()` returns null for "nothing saved yet" (unchanged
    // contract, both backends) — normalized to [] here exactly as before.
    async () => (await database.loadAccounts()) ?? [],
    async (items) => {
      await database.saveAccounts(items);
      journalChanges.accounts.publish(database, items);
    },
    database.cursors,
  );
}

export function createListsStores(database: ScopedLocalDatabase): LocalStoreBundle {
  return createSingletonStores(
    'lists',
    () => database.loadLists() as Promise<SingletonRecord<Record<string, unknown>> | null>,
    async (record) => {
      await database.saveLists(record);
      journalChanges.lists.publish(database, record);
    },
    database.cursors,
  );
}

export function createSettingsStores(database: ScopedLocalDatabase): LocalStoreBundle {
  return createSingletonStores(
    'settings',
    () => database.loadSettings() as Promise<SingletonRecord<Record<string, unknown>> | null>,
    async (record) => {
      await database.saveSettings(record);
      journalChanges.settings.publish(database, record);
    },
    database.cursors,
  );
}

/** All four tables' store bundles, in §6.3's fixed table order. Convenience for Phase 5d's `SyncEngineDependencies` assembly. */
export function createAllLocalStores(database: ScopedLocalDatabase): Record<SyncTableName, LocalStoreBundle> {
  return {
    trades: createTradesStores(database),
    accounts: createAccountsStores(database),
    lists: createListsStores(database),
    settings: createSettingsStores(database),
  };
}

// ─── Tier 2 resolution stores (§8.2) — Phase 5e ───────────────────────
// Independent of `LocalStoreBundle` above (see localStores.ts's own
// header for why) — the concrete wiring for `Tier2ResolutionStore`,
// same layering as everything else in this file: real `load`/`save`
// (and, for singletons, `remove`) functions from the resolver
// (services/localDatabase.ts, Phase 6f), injected into src/sync/'s
// generic factories.

export function createTradesTier2ResolutionStore(database: ScopedLocalDatabase): Tier2ResolutionStore {
  return createCollectionTier2ResolutionStore<RawTrade>(
    () => database.loadTrades(),
    async (items) => {
      await database.saveTrades(items);
      journalChanges.trades.publish(database, items);
    },
  );
}

export function createAccountsTier2ResolutionStore(database: ScopedLocalDatabase): Tier2ResolutionStore {
  return createCollectionTier2ResolutionStore<Account>(
    async () => (await database.loadAccounts()) ?? [],
    async (items) => {
      await database.saveAccounts(items);
      journalChanges.accounts.publish(database, items);
    },
  );
}

export function createListsTier2ResolutionStore(database: ScopedLocalDatabase): Tier2ResolutionStore {
  return createSingletonTier2ResolutionStore(
    () => database.loadLists() as Promise<SingletonRecord<Record<string, unknown>> | null>,
    async (record) => {
      await database.saveLists(record);
      journalChanges.lists.publish(database, record);
    },
    () => database.removeLists(),
  );
}

export function createSettingsTier2ResolutionStore(database: ScopedLocalDatabase): Tier2ResolutionStore {
  return createSingletonTier2ResolutionStore(
    () => database.loadSettings() as Promise<SingletonRecord<Record<string, unknown>> | null>,
    async (record) => {
      await database.saveSettings(record);
      journalChanges.settings.publish(database, record);
    },
    () => database.removeSettings(),
  );
}

/** All four tables' Tier 2 resolution stores, in §6.3's fixed table order. */
export function createAllTier2ResolutionStores(database: ScopedLocalDatabase): Record<SyncTableName, Tier2ResolutionStore> {
  return {
    trades: createTradesTier2ResolutionStore(database),
    accounts: createAccountsTier2ResolutionStore(database),
    lists: createListsTier2ResolutionStore(database),
    settings: createSettingsTier2ResolutionStore(database),
  };
}
