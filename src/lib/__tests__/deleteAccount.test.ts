import { describe, expect, it, vi } from 'vitest';
import {
  handleDeleteAccount,
  type DeleteAccountDeps
} from '../../../supabase/functions/delete-account/handler';

function post(body: unknown, token?: string): Request {
  return new Request('https://example.supabase.co/functions/v1/delete-account', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  });
}

function harness(overrides: Partial<DeleteAccountDeps> = {}) {
  const events: string[] = [];
  const deps: DeleteAccountDeps = {
    getUserByToken: vi.fn(async (token) => (token === 'user-jwt' ? { id: 'user-1' } : null)),
    getOwnProfile: vi.fn(async () => ({ data: { role: 'client', client_id: 'client-1' }, error: null })),
    countOwnedClients: vi.fn(async () => ({ count: 0, error: null })),
    listClientStoragePaths: vi.fn(async (bucket) => ({
      paths: bucket === 'client-videos' ? ['client-1/clip.mp4'] : [],
      error: null
    })),
    removeStoragePaths: vi.fn(async (bucket) => { events.push(`storage:${bucket}`); return { error: null }; }),
    setAuthUserBanned: vi.fn(async (_uid, banned) => { events.push(banned ? 'ban' : 'unban'); return { error: null }; }),
    deleteClientRow: vi.fn(async () => { events.push('row'); return { error: null }; }),
    deleteAuthUser: vi.fn(async () => { events.push('auth'); return { error: null }; }),
    ...overrides
  };
  return { deps, events };
}

describe('handleDeleteAccount', () => {
  it('rejects unauthenticated and unconfirmed requests without deleting', async () => {
    const { deps, events } = harness();
    expect((await handleDeleteAccount(post({ confirm: true }), deps)).status).toBe(401);
    expect((await handleDeleteAccount(post({}, 'user-jwt'), deps)).status).toBe(400);
    expect(events).toEqual([]);
  });

  it('deletes a client account in safe order: ban, row, storage, auth last', async () => {
    const { deps, events } = harness();
    const res = await handleDeleteAccount(post({ confirm: true }, 'user-jwt'), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: 'completed' });
    expect(events).toEqual(['ban', 'row', 'storage:client-videos', 'auth']);
  });

  it('restores sign-in and deletes nothing permanent when row deletion fails', async () => {
    const { deps, events } = harness({
      deleteClientRow: vi.fn(async () => { events.push('row'); return { error: new Error('db down') }; })
    });
    const res = await handleDeleteAccount(post({ confirm: true }, 'user-jwt'), deps);
    expect(res.status).toBe(503);
    expect(events).toEqual(['ban', 'row', 'unban']);
  });

  it('refuses a coach who still owns client records', async () => {
    const { deps, events } = harness({
      getOwnProfile: vi.fn(async () => ({ data: { role: 'coach', client_id: null }, error: null })),
      countOwnedClients: vi.fn(async () => ({ count: 3, error: null }))
    });
    const res = await handleDeleteAccount(post({ confirm: true }, 'user-jwt'), deps);
    expect(res.status).toBe(409);
    expect(events).toEqual([]);
  });

  it('deletes a coach with no clients and an account with no profile', async () => {
    for (const profile of [{ role: 'coach', client_id: null }, null]) {
      const { deps, events } = harness({
        getOwnProfile: vi.fn(async () => ({ data: profile, error: null }))
      });
      const res = await handleDeleteAccount(post({ confirm: true }, 'user-jwt'), deps);
      expect(res.status).toBe(200);
      expect(events).toEqual(['ban', 'auth']);
    }
  });

  it('fails closed when stored files cannot be verified', async () => {
    const { deps, events } = harness({
      listClientStoragePaths: vi.fn(async () => ({ paths: [], error: new Error('storage down') }))
    });
    const res = await handleDeleteAccount(post({ confirm: true }, 'user-jwt'), deps);
    expect(res.status).toBe(503);
    expect(events).toEqual([]);
  });
});
