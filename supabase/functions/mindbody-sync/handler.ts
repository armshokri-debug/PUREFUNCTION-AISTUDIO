// Mindbody read-only prototype. Pure logic, injected deps, unit-testable.
// Safety: feature-flagged OFF by default, coach-only, GET-equivalent reads only.
// No Mindbody writes exist in this file. Secrets come from server env only and
// are never returned to the caller.

export type MindbodyAction = 'status' | 'clients' | 'classes' | 'appointments' | 'sales';

export interface MindbodyConfig {
  enabled: boolean;
  mode: 'mock' | 'sandbox' | 'live';
  apiKey?: string;
  siteId?: string;
  username?: string;
  password?: string;
}

export interface MindbodyDeps {
  config: MindbodyConfig;
  getUserByToken: (token: string) => Promise<{ id: string } | null>;
  getOwnProfile: (uid: string) => Promise<{ data: { role: string | null } | null; error: unknown }>;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

const BASE = 'https://api.mindbodyonline.com/public/v6';
const MAX_LIMIT = 200;

const ENDPOINTS: Record<Exclude<MindbodyAction, 'status'>, string> = {
  clients: '/client/clients',
  classes: '/class/classes',
  appointments: '/appointment/staffappointments',
  sales: '/sale/sales'
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export function configFromEnv(env: (k: string) => string | undefined): MindbodyConfig {
  const modeRaw = (env('MINDBODY_MODE') ?? 'mock').toLowerCase();
  return {
    enabled: env('MINDBODY_SYNC_ENABLED') === 'true',
    mode: modeRaw === 'live' ? 'live' : modeRaw === 'sandbox' ? 'sandbox' : 'mock',
    apiKey: env('MINDBODY_API_KEY') || undefined,
    siteId: env('MINDBODY_SITE_ID') || undefined,
    username: env('MINDBODY_USERNAME') || undefined,
    password: env('MINDBODY_PASSWORD') || undefined
  };
}

/** Live mode is refused unless every server secret is present. Sandbox forces site -99. */
export function validateConfig(c: MindbodyConfig): string | null {
  if (c.mode === 'mock') return null;
  if (!c.apiKey) return 'MINDBODY_API_KEY is not set on the server.';
  if (c.mode === 'live' && !c.siteId) return 'MINDBODY_SITE_ID is not set on the server.';
  if (c.mode === 'live' && c.siteId === '-99') return 'Live mode cannot use the sandbox site -99.';
  if (!c.username || !c.password) return 'MINDBODY_USERNAME / MINDBODY_PASSWORD are not set on the server.';
  return null;
}

export function effectiveSiteId(c: MindbodyConfig): string {
  return c.mode === 'sandbox' ? '-99' : (c.siteId ?? '');
}

const MOCK: Record<Exclude<MindbodyAction, 'status'>, unknown> = {
  clients: {
    Clients: [
      { Id: 'mock-1', FirstName: 'Sample', LastName: 'Client', Email: 'sample@example.com', MobilePhone: null }
    ],
    PaginationResponse: { RequestedLimit: 100, RequestedOffset: 0, PageSize: 1, TotalResults: 1 }
  },
  classes: {
    Classes: [
      {
        Id: 9001,
        ClassDescription: { Name: 'Pure Strength (mock)' },
        StartDateTime: '2027-01-02T06:00:00',
        EndDateTime: '2027-01-02T07:00:00',
        Staff: { Name: 'Mock Coach' },
        MaxCapacity: 10,
        TotalBooked: 4
      }
    ]
  },
  appointments: { StaffAppointments: [] },
  sales: { Sales: [] }
};

async function issueToken(c: MindbodyConfig, fetchFn: typeof fetch): Promise<string> {
  const res = await fetchFn(`${BASE}/usertoken/issue`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Api-Key': c.apiKey!,
      SiteId: effectiveSiteId(c),
      'User-Agent': 'PureFunctionTrainingApp'
    },
    body: JSON.stringify({ Username: c.username, Password: c.password })
  });
  if (!res.ok) throw new Error(`Mindbody token issue failed (${res.status})`);
  const data = (await res.json()) as { AccessToken?: string };
  if (!data.AccessToken) throw new Error('Mindbody token issue returned no AccessToken');
  return data.AccessToken;
}

export async function handleMindbodySync(req: Request, deps: MindbodyDeps): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });
  const c = deps.config;
  // Flag off = function does not exist. This is the production default.
  if (!c.enabled) return json(404, { error: 'Not found' });

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json(401, { error: 'Sign in again.' });
  const user = await deps.getUserByToken(token);
  if (!user?.id) return json(401, { error: 'Sign in again.' });
  const profile = await deps.getOwnProfile(user.id);
  if (profile.error || profile.data?.role !== 'coach') {
    return json(403, { error: 'Coach access only.' });
  }

  const body = (await req.json().catch(() => null)) as {
    action?: unknown;
    limit?: unknown;
    offset?: unknown;
    startDateTime?: unknown;
    endDateTime?: unknown;
  } | null;
  const action = body?.action as MindbodyAction | undefined;
  if (!action || !['status', 'clients', 'classes', 'appointments', 'sales'].includes(action)) {
    return json(400, { error: 'action must be status|clients|classes|appointments|sales (read-only).' });
  }

  const configError = validateConfig(c);
  if (action === 'status') {
    return json(200, {
      enabled: true,
      mode: c.mode,
      siteId: c.mode === 'mock' ? null : effectiveSiteId(c),
      configured: configError === null,
      configError,
      readOnly: true,
      checkedAt: (deps.now?.() ?? new Date()).toISOString()
    });
  }
  if (configError) return json(503, { error: configError });
  if (c.mode === 'mock') return json(200, { mode: 'mock', action, data: MOCK[action] });

  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(body?.limit) || 100));
  const offset = Math.max(0, Number(body?.offset) || 0);
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (typeof body?.startDateTime === 'string') params.set('StartDateTime', body.startDateTime);
  if (typeof body?.endDateTime === 'string') params.set('EndDateTime', body.endDateTime);

  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const accessToken = await issueToken(c, fetchFn);
    const res = await fetchFn(`${BASE}${ENDPOINTS[action]}?${params}`, {
      headers: {
        'Api-Key': c.apiKey!,
        SiteId: effectiveSiteId(c),
        Authorization: accessToken,
        'User-Agent': 'PureFunctionTrainingApp'
      }
    });
    if (!res.ok) return json(502, { error: `Mindbody ${action} read failed (${res.status})` });
    return json(200, { mode: c.mode, action, data: await res.json() });
  } catch (e) {
    return json(502, { error: e instanceof Error ? e.message : 'Mindbody read failed' });
  }
}
