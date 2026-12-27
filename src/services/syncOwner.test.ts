import { expect, it, vi } from 'vitest';
import { createAllTransports } from './syncTransport.js';
import { supabase } from './supabaseClient.js';

vi.mock('./supabaseClient.js', () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: { id: 'new-owner' } }, error: null }) },
    from: vi.fn(),
  },
}));

it('rejects old-owner requests after switching accounts before querying any table', async () => {
  const transports = createAllTransports('old-owner');
  for (const { pushTransport, pullTransport } of Object.values(transports)) {
    const error = 'Sync paused because the signed-in account changed.';
    expect(await pushTransport.push([{ content: {}, cloudId: 'local', deletedAt: null }]))
      .toEqual({ kind: 'systemic_failure', error });
    expect(await pullTransport.fetchPage({ updatedAt: null, id: null }, 10))
      .toEqual({ kind: 'failure', error });
  }
  expect(supabase.from).not.toHaveBeenCalled();
});
