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
type Patch = { trades: RawTrade[] } | { lists: Lists | null };
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function indexRows(rows: RawTrade[]) {
  const byId = new Map(rows.map(row => [row.syncId, row]));
  if (byId.size !== rows.length || new Set(rows.map(t => Math.trunc(t._tid))).size !== rows.length) {
    throw new Error('Duplicate journal identity. Keep a recovery copy and review the conflicting trades.');
  }
  return byId;
}

// Allow an acknowledgement to advance the server version without rolling it
// back when an editor started before that acknowledgement.
function reconcile<T extends RawTrade | Lists>(base: T, edit: T, current: T): T {
  if (base.syncId !== edit.syncId || current.syncId !== base.syncId) throw new Error(conflict);
  if (equal(base, current) || equal(edit, current)) return edit;
  const metadata = {
    baseUpdatedAt: current.baseUpdatedAt, syncStatus: current.syncStatus,
    consecutiveFailures: current.consecutiveFailures, lastError: current.lastError,
    nextEligibleAttemptAt: current.nextEligibleAttemptAt,
  };
  if (!equal({ ...base, ...metadata }, current)) throw new Error(conflict);
  return { ...edit, ...metadata, syncStatus: edit.syncStatus };
}

// Only the UI supplies a baseline. Replacement/restore and cloud writers
// cannot turn a stale whole collection into a deletion of unseen records.
function mergeEdits(base: Patch, edit: Patch, current: Snapshot): Patch {
  if ('lists' in base && 'lists' in edit) {
    if (equal(current.lists, base.lists)) return edit;
    if (!base.lists || !edit.lists || !current.lists) throw new Error(conflict);
    return { lists: reconcile(base.lists, edit.lists, current.lists) };
  }
  if (!('trades' in base && 'trades' in edit)) throw new Error(conflict);
  const before = indexRows(base.trades);
  const after = indexRows(edit.trades);
  const live = indexRows(current.trades);
  for (const [id, old] of before) {
    const next = after.get(id);
    if (equal(next, old)) continue;
    const latest = live.get(id);
    if (!next) {
      if (latest && !equal(latest, old)) throw new Error(conflict);
      live.delete(id);
    } else {
      if (!latest || latest._tid !== next._tid || old._tid !== next._tid) throw new Error(conflict);
      live.set(id, reconcile(old, next, latest));
    }
  }
  const unseen = current.trades.filter(t => !before.has(t.syncId));
  for (const [id, added] of after) {
    if (before.has(id)) continue;
    if (live.has(id)) {
      if (!equal(live.get(id), added)) throw new Error(conflict);
      continue;
    }
    if (unseen.some(t => !t.deletedAt && t.accountId === added.accountId && t.date === added.date
      && t.symbol === added.symbol && t.direction === added.direction && Number(t.entryPrice) === Number(added.entryPrice))) {
      throw new Error('Possible duplicate added in another tab. Review the saved trade before retrying.');
    }
    live.set(id, added);
  }
  const trades = [...live.values()];
  indexRows(trades);
  return { trades };
}

export type JournalScope = UserStorageScope & {
  journal: {
    read(): Snapshot;
    fresh(): Snapshot;
    write(change: Patch, baseline?: Patch): Promise<void>;
  };
};
type Exclusive = <T>(name: string, run: () => Promise<T>) => Promise<T>;
// Chromium may grant a Web Lock before the previous renderer's storage
// notification arrives. Publish a temporary checksum under the same lock.
// No journal content or additional persistent keys are needed.
async function checksum(value: string | null) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function exclusive<T>(name: string, run: () => Promise<T>): Promise<T> {
  return navigator.locks.request(name, { mode: 'exclusive' }, async () => {
    const prefix = name + ':recent:';
    const held = (await navigator.locks.query()).held ?? [];
    let sequence = 0;
    let digest = '';
    for (const lock of held) {
      if (!lock.name?.startsWith(prefix)) continue;
      const [version, hash] = lock.name.slice(prefix.length).split(':');
      if (Number(version) > sequence) {
        sequence = Number(version);
        digest = hash;
      }
    }
    const read = () => localStorage.getItem(name);
    // Each async digest yields to queued storage events. Fail closed if
    // visibility still lags instead of writing from a stale renderer.
    for (let i = 0; digest; i++) {
      const seen = read();
      if (await checksum(seen) === digest && read() === seen) break;
      if (i >= 15) throw new Error(conflict);
    }
    const before = read();
    const result = await run();
    const after = read();
    if (after !== before) {
      const witness = prefix + (sequence + 1) + ':' + await checksum(after);
      await new Promise<void>((resolve, reject) => {
        // This lock carries only the checksum. It never protects work.
        // It ends when superseded by the next writer or its tab closes.
        void navigator.locks.request(witness, () => new Promise<void>(() => {
          resolve();
        })).catch(reject);
      });
      // Retire only this journal's obsolete checksum markers while still
      // holding the exclusive journal lock. Otherwise closing the newest
      // writer could expose an older checksum and block the next save.
      for (const lock of held) {
        if (lock.name?.startsWith(prefix)) {
          await navigator.locks.request(lock.name, { steal: true }, () => {});
        }
      }
    }
    return result;
  });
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
    function fresh(): Snapshot {
      verifyLegacy();
      if (raw.getItem(marker) !== '2') throw new Error(invalid);
      const encoded = raw.getItem(key);
      if (encoded === null) throw new Error(invalid);
      const data: Snapshot = JSON.parse(encoded);
      check(data, owner);
      if (data.source !== source) throw new Error(legacyConflict);
      return data;
    }
    function read(): Snapshot {
      const data = fresh();
      expected = JSON.stringify(data);
      return data;
    }
    const pending: PendingJournal = {};
    const failedBase: Partial<Record<keyof PendingJournal, Patch>> = {};
    const journal = {
      read, fresh,
      write(change: Patch, baseline?: Patch) {
        const patch = structuredClone(change);
        const base = baseline && structuredClone(baseline);
        const observed = expected;
        const field = 'trades' in patch ? 'trades' : 'lists';
        // A subsequent optimistic render may already include an unsaved edit.
        // Diff it from the last durable baseline, not the failed render.
        const attempt = () => base ? failedBase[field] ?? base : undefined;
        return lock(key, async () => {
          const current = fresh();
          if (!base && raw.getItem(key) !== observed) {
            const stale = new Error(conflict);
            stale.name = 'JournalWriteConflict';
            throw stale;
          }
          const original = attempt();
          const delta = original ? mergeEdits(original, patch, current) : patch;
          expected = JSON.stringify(current);
          commit({ ...current, ...delta });
        }).then(() => {
          if (field in pending && (base || equal(pending[field], (patch as PendingJournal)[field]))) {
            delete failedBase[field];
            delete pending[field];
            onPending?.({ ...pending });
          }
        }, error => {
          if (!base && error instanceof Error && error.name === 'JournalWriteConflict') throw error;
          if (base) failedBase[field] ??= base;
          if (!base && failedBase[field]) throw error;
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
