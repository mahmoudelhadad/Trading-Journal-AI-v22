/**
 * services/syncEngineSetup.ts
 *
 * Phase 5d — assembles the real `SyncEngineDependencies` (§5, syncEngine.ts)
 * from Phase 5a's local stores (syncStores.ts) and Phase 5b's transports
 * (syncTransport.ts), which have never been combined until now. Also
 * owns the §13 Step 5 rollout gate ("Recommended rollout control: gate
 * Step 5 behind a feature flag") — per the approved decision, the
 * simplest possible mechanism: a single environment variable, no
 * framework.
 *
 * SCOPE — exactly what Phase 5d covers, nothing from Scheduler/Push
 * Manager/Pull Manager/Conflict Detector/the LocalStore layer is
 * modified here; this file only wires already-built, already-approved
 * pieces together.
 */

import { supabase } from './supabaseClient.js';
import { createAllLocalStores } from './syncStores.js';
import type { ScopedLocalDatabase } from './localDatabase.js';
import { createAllTransports } from './syncTransport.js';
import { SYNC_TABLE_ORDER } from '@sync/scheduler.js';
import type { SyncTableName, ReconciliationStore, Tier2AdmissionStore } from '@sync/scheduler.js';
import type { SyncEngineDependencies } from '@sync/syncEngine.js';

/**
 * Combines the local-store bundle (per table: push/pull stores,
 * reconciliation store, Tier 2 admission store) with the transport
 * bundle (per table: push/pull transports) into the shape
 * `startSyncEngine()` requires.
 */
const failures = new WeakMap<ScopedLocalDatabase, Map<string, string>>();

export function getSyncFailure(database: ScopedLocalDatabase): string {
  const first = failures.get(database)?.entries().next().value;
  return first ? first.join(': ') : '';
}

export function buildSyncEngineDependencies(database: ScopedLocalDatabase, userId: string): SyncEngineDependencies {
  const errors = new Map<string, string>();
  failures.set(database, errors);
  const localStores = createAllLocalStores(database);
  const transports = createAllTransports(userId);

  const tables = {} as SyncEngineDependencies['tables'];
  const reconciliationStores = {} as Record<SyncTableName, ReconciliationStore>;
  const tier2AdmissionStores = {} as Record<SyncTableName, Tier2AdmissionStore>;

  for (const table of SYNC_TABLE_ORDER) {
    // Older clients could save a stale view after advancing the cursor.
    // On startup, recover only absent live rows. Never replace a local edit.
    let checkMissing = table === 'accounts' || table === 'trades';
    tables[table] = {
      pushStore: localStores[table].pushStore,
      pushTransport: {
        async push(rows) {
          const result = await transports[table].pushTransport.push(rows);
          const key = table + ' upload';
          if (result.kind === 'success') errors.delete(key);
          else errors.set(key, result.error);
          return result;
        },
      },
      pullStore: localStores[table].pullStore,
      pullTransport: {
        async fetchPage(cursor, size) {
          const transport = transports[table].pullTransport;
          if (checkMissing && cursor.updatedAt !== null) {
            let scan: { updatedAt: string | null; id: string | null } = { updatedAt: null, id: null };
            for (;;) {
              const page = await transport.fetchPage(scan, size);
              if (page.kind === 'failure') {
                errors.set(table + ' download', page.error);
                return page;
              }
              const { rows, isLastPage } = page.page;
              const local = table === 'accounts'
                ? (await database.loadAccounts()) ?? []
                : await database.loadTrades();
              const ids = new Set(local.map(row => row.syncId));
              const keys = new Set(local.map(row => String('_tid' in row ? row._tid : row.id)));
              for (const row of rows) {
                const key = String(table === 'accounts' ? row.content.id : row.content._tid);
                if (row.deletedAt || ids.has(row.id) || keys.has(key)) continue;
                await localStores[table].pullStore.upsertRecord(row.id, row.content, {
                  syncStatus: 'synced', baseUpdatedAt: row.updatedAt, deletedAt: null,
                });
                keys.add(key);
              }
              if (isLastPage || !rows.length) break;
              const last = rows[rows.length - 1];
              if (scan.id === last.id && scan.updatedAt === last.updatedAt) {
                return { kind: 'failure', error: 'Cloud pagination stalled' };
              }
              scan = { id: last.id, updatedAt: last.updatedAt };
            }
          }
          checkMissing = false;
          const result = await transport.fetchPage(cursor, size);
          const key = table + ' download';
          if (result.kind === 'success') errors.delete(key);
          else errors.set(key, result.error);
          return result;
        },
      },
    };
    reconciliationStores[table] = localStores[table].reconciliationStore;
    tier2AdmissionStores[table] = {
      ...localStores[table].tier2AdmissionStore,
      async checkFirstUpload() {
        // Scan before the first upsert so another device's records are never
        // overwritten just because this browser has no cursor yet.
        const pending = await localStores[table].pushStore.getPendingRecords();
        const keyOf = (content: Record<string, unknown>) =>
          table === 'accounts' ? String(content.id) : table === 'trades' ? String(content._tid) : table;
        const keys = new Set(pending.map(row => keyOf(row.content)));
        const ids = new Set(pending.map(row => row.syncId));
        let cursor: { id: string | null; updatedAt: string | null } = { id: null, updatedAt: null };
        const key = table + ' download';
        for (;;) {
          const result = await transports[table].pullTransport.fetchPage(cursor, 300);
          if (result.kind === 'failure') {
            errors.set(key, result.error);
            return 'retry';
          }
          const { rows, isLastPage } = result.page;
          if (rows.some(row => ids.has(row.id) || keys.has(keyOf(row.content)))) return 'conflict';
          if (isLastPage) {
            errors.delete(key);
            return 'safe';
          }
          const last = rows[rows.length - 1];
          if (!last || (last.id === cursor.id && last.updatedAt === cursor.updatedAt)) {
            errors.set(key, 'Cloud pagination stalled');
            return 'retry';
          }
          cursor = { id: last.id, updatedAt: last.updatedAt };
        }
      },
    };
  }

  function listenForChanges(wake: () => void) {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let channel: ReturnType<typeof supabase.channel> | undefined;
    // Notifications never apply row data. Limit bursts without postponing
    // the first pull indefinitely on busy accounts.
    const hint = () => {
      if (!active || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (active) wake();
      }, 100);
    };
    const close = () => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      if (channel) void supabase.removeChannel(channel).catch(() => {});
    };
    try {
      channel = supabase.channel('journal-' + crypto.randomUUID());
      for (const table of SYNC_TABLE_ORDER) {
        const scope = { schema: 'public', table, filter: 'user_id=eq.' + userId };
        channel.on('postgres_changes', { ...scope, event: 'INSERT' }, hint);
        // Includes soft deletion. No unfiltered DELETE subscription.
        channel.on('postgres_changes', { ...scope, event: 'UPDATE' }, hint);
      }
      channel.subscribe(status => {
        if (status === 'SUBSCRIBED') hint();
      });
    } catch {
      // Polling and online recovery remain independent of WebSockets.
      close();
    }
    return close;
  }

  return { tables, reconciliationStores, tier2AdmissionStores, listenForChanges };
}

/**
 * §13 Step 5 rollout gate. Reads `VITE_SYNC_ENGINE_ENABLED` — unset or
 * anything other than the literal string `'true'` means disabled. No
 * feature-flag framework, per the approved decision — this is the
 * entire mechanism. Defaults to OFF: §13 Step 5 explicitly recommends
 * "small cohort first," and an unset flag should never silently start
 * pushing/pulling real user data.
 */
export function isSyncEngineEnabled(): boolean {
  return import.meta.env.VITE_SYNC_ENGINE_ENABLED === 'true';
}

/**
 * §13 Step 6 rollout gate — Phase 6g. Deliberately INDEPENDENT of
 * `isSyncEngineEnabled()` above.
 *
 * WHY A SEPARATE FLAG, AND WHY THAT IS SPEC-COMPLIANT: §13 Step 6
 * sub-step 0 requires only that the cutover be "elected by **the same
 * Web Lock** that governs ongoing sync" — it constrains the LOCK, not
 * the rollout control. The one feature-flag recommendation in the whole
 * document is scoped to Step 5 ("gate **Step 5** behind a feature
 * flag"), and §15.8 assigns Step 6 a different mitigation entirely
 * ("explicit completion-marker/verify/restart-from-scratch protocol for
 * Step 6"). So nothing here ties the two rollouts together.
 *
 * Keeping them separate matters practically: the LocalStorage ->
 * IndexedDB cutover is a local-storage scalability change, whereas the
 * sync engine performs real network I/O against the user's cloud
 * project. Reusing one flag would have made it impossible to roll out
 * the former without also enabling the latter — a coupling invented by
 * our Phase 5d wiring (leader election living inside
 * `startSyncEngine`), not by the specification. Phase 6g removes that
 * coupling via `startLeaderElection()` (src/sync/syncEngine.ts), which
 * shares the exact same Web Lock.
 *
 * Defaults to OFF for the same reason as the Step 5 gate: an unset flag
 * must never silently begin rewriting where a user's data lives.
 */
export function isStorageCutoverEnabled(): boolean {
  return import.meta.env.VITE_STORAGE_CUTOVER_ENABLED === 'true';
}
