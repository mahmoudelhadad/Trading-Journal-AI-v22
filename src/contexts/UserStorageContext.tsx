import React, { createContext, useContext, useEffect, useState } from 'react';
import { createStorageService } from '@services/storage.js';
import { createScopedLocalDatabase } from '@services/localDatabase.js';
import { runSyncMetadataStampingPass } from '@sync/stamp.js';
import { buildSyncEngineDependencies, isSyncEngineEnabled } from '@services/syncEngineSetup.js';
import { journalKey, type JournalScope } from '@services/journalStorage.js';
import { journalChanges } from '@services/journalChanges.js';
import { reportLocalPersistenceFailure } from '@services/localPersistenceEvents.js';
import { getScheduler, startSyncEngine, stopSyncEngine } from '@sync/syncEngine.js';
import type { UserStorageScope } from '@services/storageNamespace.js';

export interface UserStorageContextValue {
  scope: UserStorageScope;
  storage: ReturnType<typeof createStorageService>;
  database: ReturnType<typeof createScopedLocalDatabase>;
}

const UserStorageContext = createContext<UserStorageContextValue | undefined>(undefined);

export function UserStorageProvider({ scope, children }: { scope: UserStorageScope; children: React.ReactNode }) {
  const [value] = useState<UserStorageContextValue>(() => {
    const storage = createStorageService(scope);
    runSyncMetadataStampingPass(storage);
    return Object.freeze({
      scope,
      storage,
      database: createScopedLocalDatabase(storage),
    });
  });

  useEffect(() => {
    // Only the verified journal owns the active trade and list generation.
    // A legacy scope must never start a competing cloud writer.
    if (!isSyncEngineEnabled() || !('journal' in value.scope)) return;
    startSyncEngine(buildSyncEngineDependencies(value.database, value.scope.userId));
    return () => stopSyncEngine();
  }, [value.database, value.scope]);

  useEffect(() => {
    const { scope, database } = value;
    const journal = (scope as Partial<JournalScope>).journal;
    if (!journal) return;
    const key = journalKey(scope);
    const refresh = () => {
      try {
        // Storage events can be delayed, coalesced or out of order. Never
        // apply event.newValue or promote a stale UI to a whole-store writer.
        const { trades, lists } = journal.fresh();
        journalChanges.trades.publish(database, trades);
        if (lists) journalChanges.lists.publish(database, lists);
        if (isSyncEngineEnabled() && (trades.some(t => t.syncStatus === 'dirty' || t.syncStatus === 'pending_delete')
          || lists?.syncStatus === 'dirty')) {
          // requestCycle already coalesces calls and ignores non-leaders.
          void getScheduler()?.requestCycle();
        }
      } catch (error) {
        reportLocalPersistenceFailure('journal', error);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === key || event.key === key + ':active' || event.key === null) refresh();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [value]);

  return <UserStorageContext.Provider value={value}>{children}</UserStorageContext.Provider>;
}

export function useUserStorage(): UserStorageContextValue {
  const value = useContext(UserStorageContext);
  if (!value) throw new Error('useUserStorage must be used within UserStorageProvider.');
  return value;
}
