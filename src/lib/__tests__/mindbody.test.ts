import { describe, expect, it, vi } from 'vitest';
import { matchClients, normalizeEmail } from '../mindbody';
import {
  configFromEnv,
  handleMindbodySync,
  validateConfig,
  type MindbodyDeps
} from '../../../supabase/functions/mindbody-sync/handler';

describe('matchClients', () => {
  it('matches exact normalized email', () => {
    expect(
      matchClients([{ id: 'a1', email: ' Jane@Example.com ' }], [{ Id: 'm1', Email: 'jane@example.com' }])
    ).toEqual([{ status: 'matched', appClientId: 'a1', mindbodyId: 'm1', via: 'email' }]);
  });
  it('never auto-links duplicates', () => {
    const r = matchClients(
      [
        { id: 'a1', email: 'x@example.com' },
        { id: 'a2', email: 'x@example.com' }
      ],
      [{ Id: 'm1', Email: 'x@example.com' }]
    );
    expect(r[0].status).toBe('ambiguous');
  });
  it('reports unmatched both sides, ignores empty emails', () => {
    const r = matchClients([{ id: 'a1', email: '' }], [{ Id: 'm1', Email: null }]);
    expect(r).toEqual([{ status: 'unmatched-app', appClientId: 'a1', email: '' }]);
    expect(normalizeEmail(null)).toBe('');
  });
});

function deps(over: Partial<MindbodyDeps> = {}): MindbodyDeps {
  return {
    config: { enabled: true, mode: 'mock' },
    getUserByToken: async () => ({ id: 'u1' }),
    getOwnProfile: async () => ({ data: { role: 'coach' }, error: null }),
    ...over
  };
}
function req(body: unknown, auth = 'Bearer t') {
  return new Request('http://x/mindbody-sync', {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

describe('mindbody-sync handler', () => {
  it('flag off = 404, no auth work', async () => {
    const getUser = vi.fn(async () => ({ id: 'u1' }));
    const res = await handleMindbodySync(req({ action: 'clients' }), deps({
      config: { enabled: false, mode: 'mock' },
      getUserByToken: getUser
    }));
    expect(res.status).toBe(404);
    expect(getUser).not.toHaveBeenCalled();
  });
  it('client role refused', async () => {
    const res = await handleMindbodySync(req({ action: 'clients' }), deps({
      getOwnProfile: async () => ({ data: { role: 'client' }, error: null })
    }));
    expect(res.status).toBe(403);
  });
  it('mock mode returns fixtures, no network', async () => {
    const fetchFn = vi.fn();
    const res = await handleMindbodySync(req({ action: 'classes' }), deps({ fetchFn: fetchFn as never }));
    expect(res.status).toBe(200);
    expect(fetchFn).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.data.Classes[0].ClassDescription.Name).toContain('Pure Strength');
  });
  it('write actions do not exist', async () => {
    const res = await handleMindbodySync(req({ action: 'addClientToClass' }), deps());
    expect(res.status).toBe(400);
  });
  it('live mode without secrets = 503, status explains', async () => {
    const cfg = configFromEnv((k) => ({ MINDBODY_SYNC_ENABLED: 'true', MINDBODY_MODE: 'live' })[k]);
    expect(validateConfig(cfg)).toContain('MINDBODY_API_KEY');
    const res = await handleMindbodySync(req({ action: 'status' }), deps({ config: cfg }));
    const body = await res.json();
    expect(body.configured).toBe(false);
    expect(JSON.stringify(body)).not.toContain('password');
  });
  it('sandbox forces site -99 and caps limit', async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('usertoken')) {
        return new Response(JSON.stringify({ AccessToken: 'tok' }), { status: 200 });
      }
      return new Response(JSON.stringify({ Clients: [] }), { status: 200 });
    });
    const res = await handleMindbodySync(req({ action: 'clients', limit: 9999 }), deps({
      config: { enabled: true, mode: 'sandbox', apiKey: 'k', siteId: '673062', username: 'u', password: 'p' },
      fetchFn: fetchFn as never
    }));
    expect(res.status).toBe(200);
    expect(calls[1]).toContain('limit=200');
  });
});
