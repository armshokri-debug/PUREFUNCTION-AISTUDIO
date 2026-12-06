import { describe, expect, it, vi } from 'vitest';
import {
  authStorageKey,
  cloudConfigured,
  configUrl,
  getActiveTenant,
  loadTenantConfig,
  parseTenantConfig,
  setActiveTenant,
  type CloudTenant
} from '../tenantConfig';

const TENANT_A = '10000000-0000-4000-8000-000000000001';
const TENANT_B = '10000000-0000-4000-8000-000000000002';

const cloud = (over: Record<string, unknown> = {}) => ({
  mode: 'cloud',
  supabaseUrl: 'https://mock.supabase.co',
  supabaseKey: 'sb_publishable_test_anon',
  ...over
});

/** A JWT-shaped key whose payload claims a role, as the real service key does. */
function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
}

describe('parseTenantConfig', () => {
  it('accepts local mode on its own', () => {
    expect(parseTenantConfig({ mode: 'local' })).toEqual({ mode: 'local' });
  });

  it('accepts a complete cloud document and normalises it', () => {
    expect(parseTenantConfig(cloud({
      tenantId: TENANT_A.toUpperCase(),
      name: '  Alpha Club  ',
      accent: '#AABBCC',
      useBaselineMark: false
    }))).toEqual({
      mode: 'cloud',
      supabaseUrl: 'https://mock.supabase.co',
      supabaseKey: 'sb_publishable_test_anon',
      tenantId: TENANT_A,
      name: 'Alpha Club',
      accent: '#aabbcc',
      useBaselineMark: false
    });
  });

  it('accepts a cloud document without a tenant id, as the legacy pilot has none', () => {
    const parsed = parseTenantConfig(cloud()) as CloudTenant;
    expect(parsed.tenantId).toBeUndefined();
    expect(parsed.useBaselineMark).toBe(false);
  });

  it('rejects a document that is not an object', () => {
    for (const value of [null, undefined, [], 'cloud', 3]) {
      expect(() => parseTenantConfig(value)).toThrow(/Invalid tenant configuration/);
    }
  });

  it('rejects an unknown or missing mode', () => {
    expect(() => parseTenantConfig({ mode: 'demo' })).toThrow();
    expect(() => parseTenantConfig({})).toThrow();
  });

  it('rejects any unknown field, so a typo cannot silently disable a setting', () => {
    expect(() => parseTenantConfig(cloud({ supabaseURL: 'https://other.example' }))).toThrow(/unknown field/);
    expect(() => parseTenantConfig({ mode: 'local', supabaseUrl: 'https://x.example' })).toThrow();
  });

  it('rejects a malformed tenant id', () => {
    expect(() => parseTenantConfig(cloud({ tenantId: 'tenant-a' }))).toThrow(/tenantId/);
  });

  it('rejects an insecure or ambiguous URL', () => {
    expect(() => parseTenantConfig(cloud({ supabaseUrl: 'http://mock.supabase.co' }))).toThrow(/supabaseUrl/);
    expect(() => parseTenantConfig(cloud({ supabaseUrl: 'https://mock.supabase.co/rest/v1' }))).toThrow(/supabaseUrl/);
    expect(() => parseTenantConfig(cloud({ supabaseUrl: 'https://user:pw@mock.supabase.co' }))).toThrow(/supabaseUrl/);
    expect(() => parseTenantConfig(cloud({ supabaseUrl: 'https://mock.supabase.co/?a=1' }))).toThrow(/supabaseUrl/);
    expect(() => parseTenantConfig(cloud({ supabaseUrl: 'not a url' }))).toThrow(/supabaseUrl/);
  });

  it('allows plain http only for a loopback stack', () => {
    expect(parseTenantConfig(cloud({ supabaseUrl: 'http://127.0.0.1:54321' })).mode).toBe('cloud');
    expect(parseTenantConfig(cloud({ supabaseUrl: 'http://localhost:54321' })).mode).toBe('cloud');
  });

  it('refuses a privileged key, so a service-role credential can never reach a browser', () => {
    expect(() => parseTenantConfig(cloud({ supabaseKey: 'sb_secret_abcdefgh' }))).toThrow(/publishable/);
    expect(() => parseTenantConfig(cloud({ supabaseKey: jwt({ role: 'service_role' }) }))).toThrow(/publishable/);
  });

  it('accepts a publishable JWT and rejects a blank or oversized key', () => {
    expect(parseTenantConfig(cloud({ supabaseKey: jwt({ role: 'anon' }) })).mode).toBe('cloud');
    expect(() => parseTenantConfig(cloud({ supabaseKey: '   ' }))).toThrow(/supabaseKey/);
    expect(() => parseTenantConfig(cloud({ supabaseKey: `k${'x'.repeat(4096)}` }))).toThrow(/supabaseKey/);
  });

  it('rejects a brand value that is not a six-digit hex colour', () => {
    expect(() => parseTenantConfig(cloud({ accent: 'green' }))).toThrow(/accent/);
    expect(() => parseTenantConfig(cloud({ name: '   ' }))).toThrow(/name/);
    expect(() => parseTenantConfig(cloud({ useBaselineMark: 'true' }))).toThrow(/useBaselineMark/);
  });
});

describe('active tenant', () => {
  it('reports cloud mode only after a cloud configuration is active', () => {
    expect(getActiveTenant()).toBeNull();
    expect(cloudConfigured()).toBe(false);
    setActiveTenant({ mode: 'local' });
    expect(cloudConfigured()).toBe(false);
    setActiveTenant({ mode: 'cloud', supabaseUrl: 'https://mock.supabase.co', supabaseKey: 'sb_publishable_anon', useBaselineMark: false });
    expect(cloudConfigured()).toBe(true);
  });

  it('binds the Auth storage key to the tenant, and keeps the default key for the legacy pilot', () => {
    expect(authStorageKey(TENANT_A)).not.toBe(authStorageKey(TENANT_B));
    expect(authStorageKey(TENANT_A)).toBe(`pf.auth.${TENANT_A}`);
    expect(authStorageKey(undefined)).toBe('pf.auth.default');
  });

  it('reads the configuration beside index.html', () => {
    expect(configUrl('/')).toBe('/tenant.json');
    expect(configUrl('/PF/')).toBe('/PF/tenant.json');
  });
});

const response = (body: unknown, init: { ok?: boolean; json?: () => Promise<unknown> } = {}) => ({
  ok: init.ok ?? true,
  json: init.json ?? (async () => body)
}) as unknown as Response;

describe('loadTenantConfig', () => {
  it('accepts a valid document from the origin', async () => {
    const fetchImpl = vi.fn(async () => response(cloud({ tenantId: TENANT_A })));
    await expect(loadTenantConfig(fetchImpl as unknown as typeof fetch, 'http://127.0.0.1:1'))
      .resolves.toMatchObject({ mode: 'cloud', tenantId: TENANT_A });
    expect(fetchImpl).toHaveBeenCalledWith('/tenant.json', expect.objectContaining({ redirect: 'error' }));
  });

  it('fails closed on an HTTP error, an unparsable body or an invalid document', async () => {
    const notFound = vi.fn(async () => response(null, { ok: false }));
    await expect(loadTenantConfig(notFound as unknown as typeof fetch, 'http://127.0.0.1:2')).rejects.toThrow();
    const broken = vi.fn(async () => response(null, { json: async () => { throw new SyntaxError('x'); } }));
    await expect(loadTenantConfig(broken as unknown as typeof fetch, 'http://127.0.0.1:3')).rejects.toThrow();
    const insecure = vi.fn(async () => response(cloud({ supabaseUrl: 'http://evil.example' })));
    await expect(loadTenantConfig(insecure as unknown as typeof fetch, 'http://127.0.0.1:4')).rejects.toThrow();
  });

  it('fails closed on a network error when nothing was verified before', async () => {
    const offline = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    await expect(loadTenantConfig(offline as unknown as typeof fetch, 'http://127.0.0.1:5')).rejects.toThrow();
  });
});
