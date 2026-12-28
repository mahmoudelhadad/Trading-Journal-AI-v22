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
const rt = vi.hoisted(() => ({ channel: vi.fn(), removeChannel: vi.fn() }));
const rows = new Map<string, Record<string, unknown>[]>();
vi.mock('./supabaseClient.js', () => ({
  supabase: {
    ...rt,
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

it('lets an already open leader push a follower batch and return acknowledgements without reopening', async () => {
  rows.clear();
  const leader = await device();
  const follower = await device(leader.map);
  await leader.scheduler.requestCycle();
  const batch = Array.from({ length: 8 }, (_, i) => ({
    ...createEmptyTrade('a'), ...createSyncMetadata(), _tid: 200 + i, symbol: 'MNQ', entryPrice: String(100 + i),
  }));
  await follower.db.saveTrades(batch);
  await follower.db.saveLists({ ...createSyncMetadata(), data: { Session: ['London'] } });
  expect((await leader.db.loadTrades()).map(t => t._tid)).toEqual([200,201,202,203,204,205,206,207]);
  await leader.scheduler.requestCycle();
  await leader.scheduler.requestCycle();
  expect(rows.get('trades')).toHaveLength(8);
  expect(rows.get('lists')).toHaveLength(1);
  expect((await follower.db.loadTrades()).filter(t => t.syncStatus === 'synced')).toHaveLength(8);
  expect((await follower.db.loadLists())?.syncStatus).toBe('synced');
});

it('does not acknowledge a later edit as uploaded when an earlier push returns', async () => {
  const { db } = await device();
  const first = { ...createEmptyTrade('a'), ...createSyncMetadata(), _tid: 91, notes: 'initial' };
  await db.saveTrades([first]);
  const store = buildSyncEngineDependencies(db, owner).tables.trades.pushStore;
  await store.getPendingRecords();
  await db.saveTrades([{ ...first, notes: 'newer' }]);
  await store.applyPatch(first.syncId, { syncStatus: 'synced', baseUpdatedAt: '2026-12-28T01:00:00Z' });
  expect(await db.loadTrades()).toMatchObject([{ notes: 'newer', syncStatus: 'dirty', baseUpdatedAt: '2026-12-28T01:00:00Z' }]);
});

it('retired lock waiters yield leadership to the next live tab', async () => {
  const coordinator = await import('@sync/crossTabCoordinator.js');
  const queue: Array<() => Promise<void>> = [];
  const lockProvider = { request: async (_: string, hold: () => Promise<void>) => { queue.push(hold); } };
  const broadcastChannelProvider = { open: () => ({ onMessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }) };
  const retired = vi.fn();
  try {
    coordinator.start({ lockProvider, broadcastChannelProvider, onBecameLeader: retired });
    coordinator.stop();
    coordinator.start({ lockProvider, broadcastChannelProvider });
    const stale = queue[0]();
    expect(retired).not.toHaveBeenCalled();
    await stale;
    const active = queue[1]();
    expect(coordinator.isLeader()).toBe(true);
    coordinator.stop();
    await active;
  } finally { coordinator.stop(); }
});

it('does not resend a successful upload when another tab appends during acknowledgement', async () => {
  rows.clear();
  const map = new Map<string, string>();
  const writer = await device(map);
  const first = { ...createEmptyTrade('a'), ...createSyncMetadata(), _tid: 10, symbol: 'MNQ', entryPrice: '10' };
  const second = { ...first, ...createSyncMetadata(), _tid: 11, entryPrice: '11' };
  await writer.db.saveTrades([first]);
  const raw = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
  let race = false;
  const scope = await openJournal(createUserStorageScope(owner, raw), raw, async (_key, run) => {
    if (race) {
      race = false;
      await writer.db.saveTrades([first, second], [first]);
    }
    return run();
  });
  const db = createScopedLocalDatabase(createStorageService(scope));
  const leader = createSchedulerCore({ ...buildSyncEngineDependencies(db, owner), isLeader: () => true });
  race = true;
  await leader.requestCycle();
  await leader.requestCycle();
  expect(rows.get('trades')?.map(row => row.tid)).toEqual([10,11]);
  expect((await writer.db.loadTrades()).map(t => t.syncStatus)).toEqual(['synced','synced']);
});

it('uses scoped realtime hints, coalesces bursts and catches up after reconnect without trusting payloads', async () => {
  const { db } = await device();
  const deps = buildSyncEngineDependencies(db, owner);
  const wake = vi.fn();
  const handlers: Array<{ table: string; event: string; filter: string; fire: () => void }> = [];
  let status!: (state: string) => void;
  const channel = {
    on(_: string, options: Omit<typeof handlers[number], 'fire'>, fire: () => void) {
      handlers.push({ ...options, fire });
      return this;
    },
    subscribe(fn: typeof status) { status = fn; return this; },
  };
  rt.channel.mockReturnValue(channel);
  rt.removeChannel.mockResolvedValue('ok');
  vi.useFakeTimers();
  try {
    const close = deps.listenForChanges!(wake);
    expect(handlers.map(h => h.table + h.event).sort()).toEqual(
      ['accounts', 'lists', 'settings', 'trades'].flatMap(t => [t + 'INSERT', t + 'UPDATE']));
    expect(handlers.every(h => h.filter === 'user_id=eq.' + owner)).toBe(true);
    handlers.forEach(h => h.fire());
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(150);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await db.loadTrades()).toEqual([]);
    status('CHANNEL_ERROR');
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(150);
    expect(wake).toHaveBeenCalledTimes(2);
    handlers[0].fire();
    close();
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(300);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(rt.removeChannel).toHaveBeenCalledWith(channel);
  } finally { vi.useRealTimers(); }
});

it('keeps ordinary sync usable when realtime creation fails', async () => {
  const { db, scheduler } = await device();
  rt.channel.mockImplementationOnce(() => { throw new Error('unavailable'); });
  const close = buildSyncEngineDependencies(db, owner).listenForChanges!(vi.fn());
  expect(await scheduler.requestCycle()).toBeTruthy();
  close();
});
