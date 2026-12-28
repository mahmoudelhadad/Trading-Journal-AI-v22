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

it('passes the observed cloud version only to journal updates without mutating caller data', async () => {
  const select = vi.fn(async () => ({ data: [{ id: 'a', updated_at: '2026-12-28T01:23:46Z' }], error: null }));
  const upsert = vi.fn((_payload: Record<string, unknown>[]) => ({ select }));
  vi.mocked(supabase.from).mockReturnValue({ upsert } as never);
  const transports = createAllTransports('new-owner');
  const baseUpdatedAt = '2026-12-28T01:23:45.123456Z';
  const row = { content: { Session: ['NY'] }, cloudId: null, deletedAt: null, baseUpdatedAt };
  for (const table of ['trades', 'lists', 'settings'] as const) {
    upsert.mockClear();
    await transports[table].pushTransport.push([row]);
    const body = upsert.mock.calls[0][0][0];
    const payload = body[table === 'trades' ? 'extra' : 'data'] as Record<string, unknown>;
    expect(payload.__journalBase).toEqual(table === 'settings' ? undefined : baseUpdatedAt);
    expect(row.content).toEqual({ Session: ['NY'] });
  }
});
