// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { UserStorageProvider } from './UserStorageContext.js';
import { createUserStorageScope } from '@services/storageNamespace.js';
import { openJournal } from '@services/journalStorage.js';
import { startSyncEngine, stopSyncEngine } from '@sync/syncEngine.js';
import { buildSyncEngineDependencies } from '@services/syncEngineSetup.js';


vi.mock('@sync/syncEngine.js', () => ({ startSyncEngine: vi.fn(), stopSyncEngine: vi.fn() }));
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
