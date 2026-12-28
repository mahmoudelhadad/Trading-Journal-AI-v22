import type { ScopedLocalDatabase } from './localDatabase.js';

type Collections = {
  lists: NonNullable<Awaited<ReturnType<ScopedLocalDatabase['loadLists']>>>;
  settings: NonNullable<Awaited<ReturnType<ScopedLocalDatabase['loadSettings']>>>;
  trades: Awaited<ReturnType<ScopedLocalDatabase['loadTrades']>>;
  accounts: NonNullable<Awaited<ReturnType<ScopedLocalDatabase['loadAccounts']>>>;
};

function channel<T>() {
  const listeners = new WeakMap<ScopedLocalDatabase, Set<(rows: T) => void>>();
  return {
    subscribe(db: ScopedLocalDatabase, receive: (rows: T) => void) {
      const group = listeners.get(db) ?? new Set<(rows: T) => void>();
      listeners.set(db, group);
      group.add(receive);
      return () => { group.delete(receive); };
    },
    publish(db: ScopedLocalDatabase, rows: T) {
      listeners.get(db)?.forEach(receive => receive(rows));
    },
  };
}

export const journalChanges = {
  lists: channel<Collections['lists']>(),
  settings: channel<Collections['settings']>(),
  accounts: channel<Collections['accounts']>(),
  trades: channel<Collections['trades']>(),
};
