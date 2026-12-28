import { journalChanges } from './journalChanges.js';
import { describe, expect, it, vi } from 'vitest';
import { createSchedulerCore } from '@sync/scheduler.js';
import { getScheduler, startSyncEngine, stopSyncEngine } from '@sync/syncEngine.js';
import type { PulledRow } from '@sync/pullManager.js';
import type { WirePushRow } from '@sync/pushManager.js';
import { createAllTransports } from './syncTransport.js';
import { buildSyncEngineDependencies } from './syncEngineSetup.js';
import { createAllLocalStores } from './syncStores.js';
import type { ScopedLocalDatabase } from './localDatabase.js';
import type { RawTrade } from '@apptypes/trade.js';
import type { Account } from '@apptypes/account.js';
import type { SingletonRecord } from '@sync/record.js';
import type { SyncTableName } from '@sync/scheduler.js';
import type { TableCursorRow } from '@sync/localStores.js';

vi.mock('./syncTransport.js', () => ({ createAllTransports: vi.fn() }));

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

function mockCloud() {
  const trades: PulledRow[] = [];
  const updatedAt = '2026-01-02T00:00:00.000Z';
  const transport = (rows: PulledRow[]) => ({
    pushTransport: {
      async push(batch: WirePushRow[]) {
        const accepted = batch.map(({ cloudId, content, deletedAt }) => {
          if (!cloudId) throw new Error('Expected a new trade');
          rows.push({ id: cloudId, updatedAt, content, deletedAt });
          return { syncId: cloudId, updatedAt };
        });
        return { kind: 'success' as const, rows: accepted };
      },
    },
    pullTransport: {
      async fetchPage() {
        return { kind: 'success' as const, page: { rows: structuredClone(rows), isLastPage: true } };
      },
    },
  });
  vi.mocked(createAllTransports).mockReturnValue({
    trades: transport(trades), accounts: transport([]), lists: transport([]), settings: transport([]),
  });
  return trades;
}

describe('scoped sync engine', () => {
  it('keeps conflicting local history pending when a device has no cursor', async () => {
    const cloud = mockCloud();
    cloud.push({ id: 'existing', updatedAt: '2026-01-02T00:00:00.000Z', deletedAt: null, content: { _tid: 1 } });
    const first = makeScopedDatabase([pendingTrade('local')]);
    const source = createSchedulerCore({ ...buildSyncEngineDependencies(first.database, 'account-a'), isLeader: () => true });
    await source.requestCycle();
    expect(source.getTablesNeedingReview()).toContainEqual({ table: 'trades', rule: 1 });
    expect(source.requestImmediatePush('trades')).toBeNull();
    expect(cloud).toHaveLength(1);
    expect(first.readTrades()[0].syncId).toBe('local');
  });

  it('uploads automatically and pulls on a clean device without confirmation', async () => {
    const cloud = mockCloud();
    const first = makeScopedDatabase([pendingTrade('reviewed-trade')]);
    const second = makeScopedDatabase([]);
    const scheduler = (database: ScopedLocalDatabase) =>
      createSchedulerCore({ ...buildSyncEngineDependencies(database, 'account-a'), isLeader: () => true });
    const source = scheduler(first.database);
    await source.requestCycle();
    expect(source.getTablesNeedingReview()).toEqual([]);
    expect(cloud).toHaveLength(1);
    expect(first.readTrades()[0].syncStatus).toBe('synced');
    expect(second.readTrades()).toEqual([]);
    const display = vi.fn();
    const otherDisplay = vi.fn();
    const unsubscribe = journalChanges.trades.subscribe(second.database, display);
    const stop = journalChanges.trades.subscribe(first.database, otherDisplay);
    await scheduler(second.database).requestCycle();
    expect(display).toHaveBeenCalledWith(second.readTrades());
    expect(otherDisplay).not.toHaveBeenCalled();
    unsubscribe();
    stop();
    expect(second.readTrades()).toMatchObject([
      { syncId: 'reviewed-trade', syncStatus: 'synced', _tid: 1 },
    ]);
    expect(cloud).toHaveLength(1);
  });

  it('recovers missing history behind a saved cursor without replacing local rows', async () => {
    const cloud = mockCloud();
    const updatedAt = '2026-01-02T00:00:00.000Z';
    cloud.push({ id: 'missing', updatedAt, content: { _tid: 2 }, deletedAt: null });
    cloud.push({ id: 'other-id', updatedAt, content: { _tid: 1 }, deletedAt: null });
    const device = makeScopedDatabase([pendingTrade('local')]);
    const cursor = { id: 'later', updatedAt: '2026-01-03T00:00:00.000Z' };
    const deps = buildSyncEngineDependencies(device.database, 'account-a');
    await deps.tables.trades.pullStore.advanceCursor(cursor);
    await deps.tables.trades.pullTransport.fetchPage(cursor, 100);
    expect(device.readTrades().map(t => t.syncId)).toEqual(['local', 'missing']);
    expect(device.readTrades()[0].syncStatus).toBe('dirty');
    expect(await deps.tables.trades.pullStore.getCursor()).toEqual(cursor);
  });

  it('drops the scheduler on logout and creates a fresh one for the next account', () => {
    mockCloud();
    const start = () => startSyncEngine({
      ...buildSyncEngineDependencies(makeScopedDatabase([]).database, 'account-a'),
      lockProvider: { request: async () => {} },
      broadcastChannelProvider: {
        open: () => ({ postMessage: () => {}, onMessage: () => () => {}, close: () => {} }),
      },
    });
    try {
      start();
      const previous = getScheduler();
      expect(previous).not.toBeNull();
      stopSyncEngine();
      expect(getScheduler()).toBeNull();
      start();
      expect(getScheduler()).not.toBeNull();
      expect(getScheduler()).not.toBe(previous);
    } finally {
      stopSyncEngine();
    }
  });
});
