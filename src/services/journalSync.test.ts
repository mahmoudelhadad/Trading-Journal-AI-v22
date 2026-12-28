import { expect, it, vi } from 'vitest';
import { createUserStorageScope } from './storageNamespace.js';
import { createStorageService } from './storage.js';
import { createScopedLocalDatabase } from './localDatabase.js';
import { openJournal } from './journalStorage.js';
import { createSchedulerCore } from '@sync/scheduler.js';
import { createSyncMetadata } from '@sync/record.js';
import { createEmptyTrade } from '@apptypes/trade.js';
import { buildSyncEngineDependencies } from './syncEngineSetup.js';

const owner = 'a1234567-89ab-4cde-8fab-0123456789ab';
const rows = new Map<string, Record<string, unknown>[]>();
vi.mock('./supabaseClient.js', () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: { id: owner } }, error: null }) },
    from(table: string) {
      const store = rows.get(table) ?? [];
      rows.set(table, store);
      return {
        upsert(batch: Record<string, unknown>[]) {
          const accepted = batch.map(row => {
            const id = row.id;
            if (row.user_id !== owner || !id) throw new Error('Unexpected insert');
            const updated_at = '2026-12-28T01:30:00.123456Z';
            store.push(structuredClone({ ...row, updated_at }));
            return { id, updated_at };
          });
          return { select: async () => ({ data: accepted, error: null }) };
        },
        select() { return this; },
        eq() { return this; },
        order() { return this; },
        limit() { return { data: structuredClone(store), error: null, or: () => ({ data: [], error: null }) }; },
      };
    },
  },
}));

async function device(map = new Map<string, string>()) {
  const raw = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
  const scope = await openJournal(createUserStorageScope(owner, raw), raw, (_key, run) => run());
  const db = createScopedLocalDatabase(createStorageService(scope));
  const scheduler = createSchedulerCore({ ...buildSyncEngineDependencies(db, owner), isLeader: () => true });
  return { db, scheduler, map };
}

it('syncs labels and selections through the scheduler, both mappers and a fresh journal', async () => {
  const source = await device();
  const data = { Direction: ['Short', 'Sell'], _short: ['Sell'], 'custom:Zone': ['North'], _hidden: ['Broker'] };
  const fields = { _tid: 777, symbol: 'US100', direction: 'Short', personalRating: 'A+', planFollowed: 'Partial',
    listValues: { direction: 'Sell', 'custom:Zone': 'North' }, sl1: '0', tm6: '-3' };
  await source.db.saveTrades([{ ...createEmptyTrade('a'), ...createSyncMetadata(), ...fields }]);
  await source.db.saveLists({ ...createSyncMetadata(), data });
  await source.scheduler.requestCycle();
  expect(rows.get('trades')).toHaveLength(1);
  expect(rows.get('lists')).toHaveLength(1);
  expect((await source.db.loadTrades())[0].syncStatus).toBe('synced');
  const destination = await device();
  await destination.scheduler.requestCycle();
  const reloaded = await device(destination.map);
  expect(await reloaded.db.loadTrades()).toMatchObject([{ ...fields, syncStatus: 'synced' }]);
  expect((await reloaded.db.loadLists())?.data).toEqual(data);
  expect((await reloaded.db.loadLists())?.syncStatus).toBe('synced');
});
