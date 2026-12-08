/**
 * Runtime tenant configuration.
 *
 * One built artifact serves every organisation. The only per-origin input is
 * tenant.json beside index.html, written when that origin is provisioned.
 * No tenant URL, key or identity is compiled into the bundle, so a build can
 * never carry another organisation's connection details.
 *
 * Fail closed: every rejected value throws, and the caller renders the
 * unavailable screen. There is no silent fallback to demo mode.
 */

export interface CloudTenant {
  mode: 'cloud';
  supabaseUrl: string;
  supabaseKey: string;
  /**
   * Optional. Required for a provisioned organisation: when present the brand
   * returned by the database must match it. The legacy pilot has no tenant id.
   */
  tenantId?: string;
  useBaselineMark: boolean;
  name?: string;
  accent?: string;
}

export interface LocalTenant {
  mode: 'local';
}

export type RuntimeTenant = CloudTenant | LocalTenant;

const FIELDS = ['mode', 'supabaseUrl', 'supabaseKey', 'tenantId', 'useBaselineMark', 'name', 'accent'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACCENT = /^#[0-9a-f]{6}$/;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

function fail(reason: string): never {
  throw new Error(`Invalid tenant configuration: ${reason}`);
}

/** A service-role key must never reach a browser; refuse it even by mistake. */
function looksPrivileged(key: string): boolean {
  if (key.startsWith('sb_secret_')) return true;
  const parts = key.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as { role?: unknown };
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}

function readUrl(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 2048) fail('supabaseUrl');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail('supabaseUrl');
  }
  // Credentials, a path, a query or a fragment would let the config point the
  // client somewhere other than a plain API origin.
  if (url.username || url.password || url.search || url.hash) fail('supabaseUrl');
  if (url.pathname !== '/' && url.pathname !== '') fail('supabaseUrl');
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) fail('supabaseUrl');
  if (!url.hostname) fail('supabaseUrl');
  return url.origin;
}

function readKey(value: unknown): string {
  if (typeof value !== 'string') fail('supabaseKey');
  const key = value.trim();
  if (key.length < 8 || key.length > 4096 || /\s/.test(key)) fail('supabaseKey');
  if (looksPrivileged(key)) fail('supabaseKey must be a publishable key');
  return key;
}

/** Parse and validate one tenant.json document. Throws on anything unexpected. */
export function parseTenantConfig(value: unknown): RuntimeTenant {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('document');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!FIELDS.includes(key)) fail(`unknown field ${key}`);
  }
  if (record.mode === 'local') {
    if (Object.keys(record).length !== 1) fail('local mode takes no other field');
    return { mode: 'local' };
  }
  if (record.mode !== 'cloud') fail('mode');
  const config: CloudTenant = {
    mode: 'cloud',
    supabaseUrl: readUrl(record.supabaseUrl),
    supabaseKey: readKey(record.supabaseKey),
    useBaselineMark: record.useBaselineMark === true
  };
  if (record.tenantId !== undefined) {
    const tenantId = typeof record.tenantId === 'string' ? record.tenantId.trim().toLowerCase() : '';
    if (!UUID.test(tenantId)) fail('tenantId');
    config.tenantId = tenantId;
  }
  if (record.useBaselineMark !== undefined && typeof record.useBaselineMark !== 'boolean') fail('useBaselineMark');
  if (record.name !== undefined) {
    if (typeof record.name !== 'string' || !record.name.trim() || record.name.trim().length > 100) fail('name');
    config.name = record.name.trim();
  }
  if (record.accent !== undefined) {
    const accent = typeof record.accent === 'string' ? record.accent.trim().toLowerCase() : '';
    if (!ACCENT.test(accent)) fail('accent');
    config.accent = accent;
  }
  return config;
}

let active: RuntimeTenant | null = null;

/** Set once, by the bootstrap, before the application modules are imported. */
export function setActiveTenant(tenant: RuntimeTenant): void {
  active = tenant;
}

export function getActiveTenant(): RuntimeTenant | null {
  return active;
}

/** True only when this origin is configured against a cloud backend. */
export function cloudConfigured(): boolean {
  return active?.mode === 'cloud';
}

export function activeSupabaseUrl(): string | undefined {
  return active?.mode === 'cloud' ? active.supabaseUrl : undefined;
}

/**
 * The Auth storage key is bound to the tenant. A session created for one
 * organisation can never be reused by another configuration on the same origin.
 * The legacy pilot, which has no tenant id, keeps the default key so its
 * existing sessions survive this change.
 */
export function authStorageKey(tenantId?: string): string {
  return tenantId ? `pf.auth.${tenantId}` : 'pf.auth.default';
}

const cacheKey = (origin: string) => `pf.tenant.${origin}`;

export function configUrl(base: string = import.meta.env.BASE_URL): string {
  return `${base}tenant.json`;
}

function readCache(origin: string): RuntimeTenant | null {
  try {
    const raw = localStorage.getItem(cacheKey(origin));
    if (!raw) return null;
    return parseTenantConfig((JSON.parse(raw) as { config?: unknown })?.config);
  } catch {
    // A cached document that no longer validates is not trusted.
    return null;
  }
}

function writeCache(origin: string, config: RuntimeTenant): boolean {
  try {
    localStorage.setItem(cacheKey(origin), JSON.stringify({ config }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop everything that belonged to a different organisation on this origin:
 * cached brand identities, cached Auth sessions and the service-worker caches.
 */
async function discardForeignState(previous: RuntimeTenant | null, next: RuntimeTenant): Promise<void> {
  const before = previous?.mode === 'cloud' ? previous.tenantId : '';
  const after = next.mode === 'cloud' ? next.tenantId : '';
  if (before === after) return;
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('pf.brand.') || key.startsWith('pf.auth.') || key.startsWith('sb-')) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    /* private browsing */
  }
  try {
    if (typeof caches !== 'undefined') {
      for (const name of await caches.keys()) await caches.delete(name);
    }
  } catch {
    /* no Cache Storage */
  }
}

/**
 * Read this origin's configuration.
 *
 * A network failure may reuse the last verified document so an installed app
 * still starts offline. Any HTTP error, unparsable body or invalid field fails
 * closed: the caller shows the unavailable screen.
 */
export async function loadTenantConfig(
  fetchImpl: typeof fetch = fetch,
  origin: string = window.location.origin
): Promise<RuntimeTenant> {
  const cached = readCache(origin);
  let response: Response;
  try {
    response = await fetchImpl(configUrl(), {
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(6000)
    });
  } catch {
    if (cached) return cached;
    throw new Error('Tenant configuration is unavailable.');
  }
  if (!response.ok) throw new Error('Tenant configuration is unavailable.');
  let document: unknown;
  try {
    document = await response.json();
  } catch {
    throw new Error('Tenant configuration is invalid.');
  }
  const config = parseTenantConfig(document);
  await discardForeignState(cached, config);
  writeCache(origin, config);
  return config;
}
