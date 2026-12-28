import { describe, expect, it } from 'vitest';
import { openJournal, journalKey } from './journalStorage.js';
import { createBackupService } from './backupService.js';
import { createStorageService } from './storage.js';
import { createScopedLocalDatabase } from './localDatabase.js';
import { createUserStorageScope, type RawStorage } from './storageNamespace.js';
import { createSyncMetadata } from '@sync/record.js';


const user = 'a1234567-89ab-4cde-8fab-0123456789ab';
const other = 'b1234567-89ab-4cde-8fab-0123456789ab';
const trade = { ...createSyncMetadata(), _tid: 7, date: '2026-01-12', symbol: 'US100', market: 'forex',
  accountId: 'a', direction: 'Long', entryPrice: '100', exitPrice: '102', stopLoss: '99', sl1: '0', tm6: '-3' };
const extended = { ...trade, listValues: { 'custom:Zone': 'North' } };
const lists = { ...createSyncMetadata(), data: { Session: [], 'custom:Zone': ['North'], _long: ['Buy'] } };
class Memory implements RawStorage {
  map = new Map<string, string>();
  full = false;
  ignore = false;
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (this.full) throw new Error('quota');
    if (!this.ignore) this.map.set(key, value);
  }
  removeItem(key: string) { this.map.delete(key); }
}
function fixture() {
  const raw = new Memory();
  const legacy = createUserStorageScope(user, raw);
  legacy.setRaw('fxj_v4_trades', JSON.stringify([trade]));
  legacy.setRaw('fxj_v4_lists', JSON.stringify(lists));
  legacy.setRaw('fxj_v4_accounts', JSON.stringify([{ ...createSyncMetadata(), id: 'a', name: 'A', color: '#fff', capital: 10000 }]));
  async function open(id = user) {
    const scope = await openJournal(createUserStorageScope(id, raw), raw, (_key, run) => run());
    const storage = createStorageService(scope);
    return createScopedLocalDatabase(storage);
  }
  return { raw, legacy, open };
}
describe('isolated journal generations', () => {
  it('preserves existing trade content, sync identity and intentionally empty lists', async () => {
    const db = await fixture().open();
    expect(await db.loadTrades()).toEqual([trade]);
    expect(await db.loadLists()).toEqual(lists);
  });
  it('retains the original for rollback, isolates users and rejects conflicting legacy edits', async () => {
    const { open, legacy, raw } = fixture();
    const db = await open();
    await db.saveTrades([extended] as never);
    expect(await (await open()).loadTrades()).toEqual([extended]);
    expect(await (await open(other)).loadTrades()).toEqual([]);
    expect(JSON.parse(legacy.getRaw('fxj_v4_trades')!)).toEqual([trade]);
    legacy.setRaw('fxj_v4_trades', JSON.stringify([{ ...trade, notes: 'old tab' }]));
    const before = new Map(raw.map);
    await expect(db.saveTrades([])).rejects.toThrow();
    await expect(open()).rejects.toThrow();
    expect(raw.map).toEqual(before);
    expect([...raw.map.values()].some(v => v.includes('North') && v.includes('listValues'))).toBe(true);
  });
  it('rejects stale snapshots from other tabs and keeps new trades and tombstones', async () => {
    const { open } = fixture();
    const first = await open();
    const stale = await open();
    const next = [extended, { ...trade, ...createSyncMetadata(), _tid: 8, deletedAt: '2026-02-01T00:00:00Z' }];
    await first.saveTrades(next as never);
    await expect(stale.saveTrades([])).rejects.toThrow();
    expect(await (await open()).loadTrades()).toEqual(next);
  });
  it('refuses unsupported versions, wrong owners and damaged records without falling back', async () => {
    const { legacy, raw, open } = fixture();
    await open();
    const key = journalKey(legacy);
    const valid = JSON.parse(raw.getItem(key)!);
    for (const data of [{ ...valid, version: 3 }, { ...valid, owner: other }, { ...valid, trades: null }, { ...valid, lists: {} }]) {
      raw.setItem(key, JSON.stringify(data));
      await expect(open()).rejects.toThrow();
      expect(raw.getItem(key)).toBe(JSON.stringify(data));
    }
  });
  it('refuses to downgrade when the active value is missing', async () => {
    const { open, legacy, raw } = fixture();
    const db = await open();
    await db.saveTrades([extended] as never);
    raw.removeItem(journalKey(legacy));
    await expect(open()).rejects.toThrow();
    expect(raw.getItem(journalKey(legacy))).toBeNull();
  });
  it('keeps a complete source if migration runs out of space and retries safely', async () => {
    const { open, raw } = fixture();
    const before = new Map(raw.map);
    raw.full = true;
    await expect(open()).rejects.toThrow('quota');
    expect(raw.map).toEqual(before);
    raw.full = false;
    expect(await (await open()).loadTrades()).toEqual([trade]);
  });
  it('preserves raw unstamped history and stamps only the new generation once', async () => {
    const { open, legacy } = fixture();
    const original = JSON.stringify([{ _tid: 1, notes: 'prior', sl1: '0' }]);
    legacy.setRaw('fxj_v4_trades', original);
    legacy.setRaw('fxj_v4_lists', JSON.stringify({ Direction: ['Existing'] }));
    const db = await open();
    const first = await db.loadTrades();
    expect(first[0]).toMatchObject({ _tid: 1, notes: 'prior', sl1: '0', syncStatus: 'dirty' });
    expect(await (await open()).loadTrades()).toEqual(first);
    expect((await db.loadLists())?.data).toEqual({ Direction: ['Existing'] });
    expect(legacy.getRaw('fxj_v4_trades')).toBe(original);
  });
  it('retains the active generation when an older build rewrites lists', async () => {
    const { open, raw, legacy } = fixture();
    const db = await open();
    const next = { ...lists, data: { ...lists.data, 'custom:More': ['A'] } };
    await db.saveLists(next);
    const current = raw.getItem(journalKey(legacy));
    legacy.setRaw('fxj_v4_lists', JSON.stringify({ ...lists, data: { Session: ['NY'] } }));
    await expect(db.saveLists(lists)).rejects.toThrow(/older app/);
    await expect(open()).rejects.toThrow(/older app/);
    expect(raw.getItem(journalKey(legacy))).toEqual(current);
  });
  it('restores a real JSON backup and restore point with custom fields and studies', async () => {
    const { raw, legacy, open } = fixture();
    const scoped = await openJournal(legacy, raw, (_key, run) => run());
    const storage = createStorageService(scoped);
    const db = createScopedLocalDatabase(storage);
    const backups = createBackupService(storage, db);
    await db.saveTrades([extended] as never);
    const json = JSON.stringify(await backups.buildBackup());
    expect(JSON.parse(json).data.trades).toEqual([extended]);
    const point = await backups.createRestorePoint('Before changes');
    await db.saveTrades([]);
    await db.saveLists({ ...lists, data: { Session: ['Other'] } });
    expect(await backups.restoreBackupFromJSON(json)).toMatchObject({ success: true });
    expect((await db.loadTrades())[0]).toMatchObject({ listValues: extended.listValues, sl1: '0', tm6: '-3' });
    expect((await db.loadLists())?.data).toEqual(lists.data);
    await db.saveTrades([]);
    expect(await backups.restoreFromPoint(point.id)).toMatchObject({ success: true });
    expect((await (await open()).loadTrades())[0]).toMatchObject({ listValues: extended.listValues });
    expect(JSON.parse(legacy.getRaw('fxj_v4_trades')!)).toEqual([trade]);
  });
  it('offers unsaved changes separately and clears only verified retries', async () => {
    const { raw, legacy } = fixture();
    const changes: unknown[] = [];
    const scope = await openJournal(legacy, raw, (_key, run) => run(), pending => changes.push(pending));
    const db = createScopedLocalDatabase(createStorageService(scope));
    raw.full = true;
    const updated = { ...lists, data: { ...lists.data, Session: ['NY'] } };
    await expect(db.saveTrades([extended] as never)).rejects.toThrow('quota');
    await expect(db.saveLists(updated)).rejects.toThrow('quota');
    expect(changes[1]).toEqual({ trades: [extended], lists: updated });
    expect(await db.loadTrades()).toEqual([trade]);
    raw.full = false;
    await db.saveTrades([extended] as never);
    expect(changes[2]).toEqual({ lists: updated });
    await db.saveLists(updated);
    expect(changes[3]).toEqual({});
  });
  it('never replaces unreadable data with defaults', async () => {
    const { legacy, open, raw } = fixture();
    legacy.setRaw('fxj_v4_lists', '{');
    const before = new Map(raw.map);
    await expect(open()).rejects.toThrow();
    expect(raw.map).toEqual(before);
  });
  it('does not claim success on quota failure or missing readback', async () => {
    const { open, raw } = fixture();
    const db = await open();
    raw.full = true;
    await expect(db.saveTrades([])).rejects.toThrow();
    raw.full = false;
    raw.ignore = true;
    await expect(db.saveTrades([])).rejects.toThrow();
    expect(await (await open()).loadTrades()).toEqual([trade]);
  });
});
