import { describe, expect, it } from 'vitest';
import { createAllLocalStores } from './syncStores.js';
import type { ScopedLocalDatabase } from './localDatabase.js';
import type { RawTrade } from '@apptypes/trade.js';
import type { Account } from '@apptypes/account.js';
import type { SingletonRecord } from '@sync/record.js';
import type { SyncTableName } from '@sync/scheduler.js';
import type { TableCursorRow } from '@sync/localStores.js';

function makeScopedDatabase(seed: RawTrade[]) {
  let trades = seed;
  let accounts: Account[] | null = null;
  let lists: SingletonRecord<Record<string, unknown>> | null = null;
  let settings: SingletonRecord<Record<string, unknown>> | null = null;
  const cursors: Record<string, TableCursorRow> = {};
  const database = {
    backend: 'localstorage' as const,
    async loadTrades() { return trades; },
    async saveTrades(value: RawTrade[]) { trades = value; },
    async loadAccounts() { return accounts; },
    async saveAccounts(value: Account[]) { accounts = value; },
    async loadLists() { return lists; },
    async saveLists(value: SingletonRecord<Record<string, unknown>>) { lists = value; },
    async removeLists() { lists = null; },
    async loadSettings() { return settings; },
    async saveSettings(value: SingletonRecord<Record<string, unknown>>) { settings = value; },
    async removeSettings() { settings = null; },
    cursors: {
      get(table: SyncTableName) {
        return cursors[table] ?? {
          cursorUpdatedAt: null, cursorId: null, lastServerObservedAt: null,
          lastAttemptAt: null, consecutiveFailures: 0,
        };
      },
      set(table: SyncTableName, patch: Partial<TableCursorRow>) {
        cursors[table] = { ...(cursors[table] ?? {
          cursorUpdatedAt: null, cursorId: null, lastServerObservedAt: null,
          lastAttemptAt: null, consecutiveFailures: 0,
        }), ...patch };
      },
    },
  };
  return { database: database as unknown as ScopedLocalDatabase, readTrades: () => trades };
}

function pendingTrade(syncId: string): RawTrade {
  return {
    _tid: 1,
    syncId,
    syncStatus: 'dirty',
    localUpdatedAt: '2026-01-01T00:00:00.000Z',
    baseUpdatedAt: null,
    deletedAt: null,
    consecutiveFailures: 0,
    nextEligibleAttemptAt: null,
    lastError: null,
    conflictResolutionLog: [],
  } as unknown as RawTrade;
}

describe('sync stores user scoping', () => {
  it('reads and writes only through the database instance supplied to each bundle', async () => {
    const first = makeScopedDatabase([pendingTrade('user-a-trade')]);
    const second = makeScopedDatabase([pendingTrade('user-b-trade')]);
    const firstStores = createAllLocalStores(first.database);
    const secondStores = createAllLocalStores(second.database);

    expect((await firstStores.trades.pushStore.getPendingRecords()).map((row) => row.syncId))
      .toEqual(['user-a-trade']);
    expect((await secondStores.trades.pushStore.getPendingRecords()).map((row) => row.syncId))
      .toEqual(['user-b-trade']);

    await firstStores.trades.pushStore.applyPatch('user-a-trade', {
      syncStatus: 'synced',
      baseUpdatedAt: '2026-01-02T00:00:00.000Z',
    });

    expect(first.readTrades()[0].syncStatus).toBe('synced');
    expect(second.readTrades()[0].syncStatus).toBe('dirty');
  });

  it('keeps cursor state isolated with the same scoped database', async () => {
    const first = makeScopedDatabase([]);
    const second = makeScopedDatabase([]);
    const firstStores = createAllLocalStores(first.database);
    const secondStores = createAllLocalStores(second.database);

    await firstStores.trades.pullStore.advanceCursor({
      updatedAt: '2026-02-01T00:00:00.000Z',
      id: 'cloud-a',
    });

    expect(await firstStores.trades.pullStore.getCursor()).toEqual({
      updatedAt: '2026-02-01T00:00:00.000Z',
      id: 'cloud-a',
    });
    expect(await secondStores.trades.pullStore.getCursor()).toEqual({
      updatedAt: null,
      id: null,
    });
  });
});
