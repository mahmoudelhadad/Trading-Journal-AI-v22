// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { UserStorageProvider } from './UserStorageContext.js';
import { createUserStorageScope } from '@services/storageNamespace.js';
import { createSyncMetadata } from '@sync/record.js';
import { createEmptyTrade } from '@apptypes/trade.js';
import { useLists } from '@hooks/useLists.js';
import { useTrades } from '@hooks/useTrades.js';
import { journalKey, openJournal } from '@services/journalStorage.js';
import { notifyLocalMutation, startSyncEngine, stopSyncEngine } from '@sync/syncEngine.js';
import { buildSyncEngineDependencies } from '@services/syncEngineSetup.js';


const cycle = vi.fn();
vi.mock('@sync/syncEngine.js', () => ({ notifyLocalMutation: vi.fn(), getScheduler: () => ({ requestCycle: cycle }), startSyncEngine: vi.fn(), stopSyncEngine: vi.fn() }));
vi.mock('@services/syncEngineSetup.js', () => ({
  isSyncEngineEnabled: () => true,
  buildSyncEngineDependencies: vi.fn(() => ({})),
}));

it('starts cloud sync only for the verified journal and stops on unmount', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('crypto', { subtle: { digest: async () => new ArrayBuffer(32) } });
  const root = createRoot(document.createElement('div'));
  const owner = 'a1234567-89ab-4cde-8fab-0123456789ab';
  const original = createUserStorageScope(owner, localStorage);
  try {
    await act(async () => root.render(<UserStorageProvider scope={original}>Local</UserStorageProvider>));
    expect(startSyncEngine).not.toHaveBeenCalled();
    const active = await openJournal(original, localStorage, (_key, run) => run());
    await act(async () => root.render(<UserStorageProvider key="verified" scope={active}>Signed in</UserStorageProvider>));
    expect(buildSyncEngineDependencies).toHaveBeenCalledWith(expect.objectContaining({ backend: 'localstorage' }), owner);
    expect(startSyncEngine).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(stopSyncEngine).toHaveBeenCalledTimes(1);
});

it('refreshes both hooks from durable storage, ignores other users and never echoes a remote change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('crypto', { randomUUID: () => 'a1234567-89ab-4cde-8fab-0123456789ab', subtle: { digest: async () => new ArrayBuffer(32) } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const owner = 'c1234567-89ab-4cde-8fab-0123456789ab';
  const original = createUserStorageScope(owner, localStorage);
  const open = () => openJournal(original, localStorage, (_key, run) => run());
  const key = journalKey(original);
  const event = (k: string) => window.dispatchEvent(new StorageEvent('storage', { key: k, newValue: 'stale event payload' }));
  let append: () => void;
  function Probe() {
    const trades = useTrades([]);
    const { lists } = useLists();
    append = () => trades.importTrades([{ ...createEmptyTrade('a'), _tid: 3, symbol: 'MNQ', entryPrice: '12' }]);
    return <span>{trades.rawTrades.map(t => t._tid).join(',')} / {lists.Session.join(',')}</span>;
  }
  try {
    const leader = await open(), writer = await open();
    await act(async () => root.render(<UserStorageProvider scope={leader}><Probe /></UserStorageProvider>));
    const one = { ...createEmptyTrade('a'), ...createSyncMetadata(), syncId: 'one', _tid: 1 };
    const two = { ...one, syncId: 'two', _tid: 2 };
    await writer.journal.write({ trades: [one] });
    await writer.journal.write({ lists: { ...createSyncMetadata(), data: { Session: ['Tokyo'] } } });
    await act(async () => { event(key + '-other'); });
    expect(host.textContent).not.toContain('1 / Tokyo');
    await act(async () => { event(key); });
    expect(host.textContent).toBe('1 / Tokyo');
    expect(cycle).toHaveBeenCalledTimes(1);
    expect(notifyLocalMutation).not.toHaveBeenCalled();
    await writer.journal.write({ trades: [one, two] });
    await act(async () => { window.dispatchEvent(new Event('pageshow')); });
    expect(host.textContent).toBe('1,2 / Tokyo');
    await act(async () => { append(); });
    expect(host.textContent).toBe('1,2,3 / Tokyo');
    expect(notifyLocalMutation).toHaveBeenCalledTimes(1);
    expect(writer.journal.read().trades.map(t => t._tid)).toEqual([1,2,3]);
    await act(async () => root.unmount());
    const calls = cycle.mock.calls.length;
    event(key);
    expect(cycle.mock.calls.length).toBe(calls);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
