import { createSyncMetadata, isStamped, type SingletonRecord } from '@sync/record.js';
import type { RawTrade } from '@apptypes/trade.js';
import type { RawStorage, UserStorageScope, UserStorageLogicalKey } from './storageNamespace.js';
import { validateUserStorageId } from './storageNamespace.js';

type Lists = SingletonRecord<Record<string, unknown>>;
export type PendingJournal = { trades?: RawTrade[]; lists?: Lists | null };
type Snapshot = {
  version: 2;
  owner: string;
  source: string;
  trades: RawTrade[];
  lists: Lists | null;
};
export type JournalScope = UserStorageScope & {
  journal: {
    read(): Snapshot;
    write(change: { trades: RawTrade[] } | { lists: Lists | null }): Promise<void>;
  };
};
type Exclusive = <T>(name: string, run: () => Promise<T>) => Promise<T>;
async function exclusive<T>(name: string, run: () => Promise<T>): Promise<T> {
  return await navigator.locks.request(name, { mode: 'exclusive' }, run);
}
const conflict = 'Journal changed in another tab. Save a copy of your pending edits and reload.';
const legacyConflict = 'An older app changed the previous journal. Both copies are retained. Close older tabs and review both copies before continuing.';
const invalid = 'Journal data is incomplete or unsupported. No automatic reset was attempted.';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function checkTrades(value: unknown) {
  if (!Array.isArray(value) || !value.every(t => object(t)
    && (t.listValues === undefined || (object(t.listValues) && Object.values(t.listValues).every(x => typeof x === 'string'))))) {
    throw new Error(invalid);
  }
}
function checkLists(value: unknown) {
  if (!object(value) || !Object.values(value).every(items => Array.isArray(items)
    && items.every(item => typeof item === 'string'))) throw new Error(invalid);
}
function check(data: Snapshot, owner: string) {
  if (!object(data) || data.version !== 2 || data.owner !== owner || typeof data.source !== 'string') throw new Error(invalid);
  checkTrades(data.trades);
  if (!data.trades.every(isStamped)) throw new Error(invalid);
  if (data.lists !== null) {
    if (!isStamped(data.lists)) throw new Error(invalid);
    checkLists(data.lists.data);
  }
}
function capture(scope: UserStorageScope) {
  return { trades: scope.getRaw('fxj_v4_trades'), lists: scope.getRaw('fxj_v4_lists') };
}
function same(a: ReturnType<typeof capture>, b: ReturnType<typeof capture>) {
  return a.trades === b.trades && a.lists === b.lists;
}

function migrate(owner: string, source: string, legacy: ReturnType<typeof capture>): Snapshot {
  const trades = legacy.trades === null ? [] : JSON.parse(legacy.trades);
  const lists = legacy.lists === null ? null : JSON.parse(legacy.lists);
  checkTrades(trades);
  if (legacy.lists !== null) checkLists(isStamped(lists) ? (lists as Lists).data : lists);
  return {
    version: 2, owner, source,
    trades: trades.map((t: Record<string, unknown>) => isStamped(t) ? t : { ...createSyncMetadata(), ...t }),
    lists: lists === null || isStamped(lists) ? lists : { ...createSyncMetadata(), data: lists },
  };
}

export function journalKey(scope: UserStorageScope) {
  return 'fxj:user:v2:' + encodeURIComponent(validateUserStorageId(scope.userId)) + ':journal';
}

// One atomic LocalStorage value. The old keys stay intact and are never a fallback
// for an unreadable new record. All cooperating writers compare inside one Web Lock.
export function openJournal(
  scope: UserStorageScope, raw: RawStorage, lock: Exclusive = exclusive,
  onPending?: (changes: PendingJournal) => void,
): Promise<JournalScope> {
  const key = journalKey(scope);
  const owner = scope.userId;
  return lock(key, async () => {
    const legacy = capture(scope);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(legacy)));
    const source = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    const verifyLegacy = () => {
      if (!same(legacy, capture(scope))) throw new Error(legacyConflict);
    };
    verifyLegacy();
    const initial = raw.getItem(key);
    const marker = key + ':active';
    const active = raw.getItem(marker);
    if (active !== null && (active !== '2' || initial === null)) throw new Error(invalid);
    const snapshot: Snapshot = initial === null ? migrate(owner, source, legacy) : JSON.parse(initial);
    check(snapshot, owner);
    if (snapshot.source !== source) throw new Error(legacyConflict);
    let expected = initial;
    const verify = () => {
      verifyLegacy();
      if (raw.getItem(key) !== expected) throw new Error(conflict);
    };
    function commit(next: Snapshot) {
      check(next, owner);
      const encoded = JSON.stringify(next);
      verify();
      if (expected === encoded) return;
      raw.setItem(key, encoded);
      if (raw.getItem(key) !== encoded) throw new Error('Journal write could not be verified. Reload before continuing.');
      expected = encoded;
      verifyLegacy();
    }
    if (initial === null) commit(snapshot);
    if (active === null) {
      raw.setItem(marker, '2');
      if (raw.getItem(marker) !== '2') throw new Error(invalid);
    }
    verify();
    function read(): Snapshot {
      verify();
      if (raw.getItem(marker) !== '2') throw new Error(invalid);
      return JSON.parse(expected!);
    }
    const pending: PendingJournal = {};
    const journal = {
      read,
      write(change: { trades: RawTrade[] } | { lists: Lists | null }) {
        const patch = structuredClone(change);
        return lock(key, async () => commit({ ...read(), ...patch })).then(() => {
          const field = 'trades' in patch ? 'trades' : 'lists';
          if (field in pending) {
            delete pending[field];
            onPending?.({ ...pending });
          }
        }, error => {
          Object.assign(pending, patch);
          onPending?.({ ...pending });
          throw error;
        });
      },
    };
    const protectedKey = (k: UserStorageLogicalKey) => k === 'fxj_v4_trades' || k === 'fxj_v4_lists';
    return Object.freeze({
      ...scope, journal,
      physicalKey: (k: UserStorageLogicalKey) => protectedKey(k) ? key : scope.physicalKey(k),
      getRaw(k: UserStorageLogicalKey) {
        if (!protectedKey(k)) return scope.getRaw(k);
        const state = read();
        const value = k === 'fxj_v4_trades' ? state.trades : state.lists;
        return value === null ? null : JSON.stringify(value);
      },
      setRaw(k: UserStorageLogicalKey, value: string) {
        if (protectedKey(k)) throw new Error('Journal writes require the scoped database.');
        scope.setRaw(k, value);
      },
      remove(k: UserStorageLogicalKey) {
        if (protectedKey(k)) throw new Error('Journal removal requires the scoped database.');
        scope.remove(k);
      },
    });
  });
}
