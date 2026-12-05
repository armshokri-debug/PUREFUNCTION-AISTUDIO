import { afterEach, describe, expect, it } from 'vitest';
import { createMonitorReceiver, MONITOR_VERSION } from './receiver.mjs';

const ADMIN = 'admin-token-0123456789';
const INGEST = 'ingest-token-0123456789';

const running = [];

afterEach(async () => {
  while (running.length > 0) {
    const receiver = running.pop();
    if (receiver) await receiver.close();
  }
});

async function start(options = {}) {
  const receiver = createMonitorReceiver({ adminToken: ADMIN, ...options });
  const { url } = await receiver.listen(0, '127.0.0.1');
  running.push(receiver);
  return { receiver, url };
}

function event(overrides = {}) {
  const base = Date.now() - 2000;
  return {
    release: 'abcdef1',
    build: 'cloud',
    role: 'coach',
    category: 'sync',
    code: '42501',
    kind: 'Error',
    count: 1,
    total: 1,
    firstSeen: base,
    lastSeen: base + 1000,
    online: true,
    ...overrides
  };
}

async function post(url, body, token) {
  const response = await fetch(`${url}/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function admin(url, token = ADMIN) {
  const response = await fetch(`${url}/admin/events`, {
    headers: token ? { authorization: `Bearer ${token}` } : {}
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

describe('health and administrator access', () => {
  it('answers health without any data', async () => {
    const { url } = await start();
    const response = await fetch(`${url}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, version: MONITOR_VERSION });
  });

  it('protects the administrator view with its own token', async () => {
    const { url, receiver } = await start();
    await post(url, { version: MONITOR_VERSION, events: [event()] }, null);
    expect((await admin(url, '')).status).toBe(401);
    expect((await admin(url, 'wrong-token-0123456789')).status).toBe(401);
    expect((await admin(url, INGEST)).status).toBe(401);
    const ok = await admin(url);
    expect(ok.status).toBe(200);
    expect(ok.body.events).toHaveLength(1);
    expect(receiver.snapshot().counters.accepted).toBe(1);
  });

  it('refuses to start without an administrator token or with equal tokens', () => {
    expect(() => createMonitorReceiver({})).toThrow();
    expect(() => createMonitorReceiver({ adminToken: 'short' })).toThrow();
    expect(() => createMonitorReceiver({ adminToken: ADMIN, ingestToken: ADMIN })).toThrow();
    expect(() => createMonitorReceiver({ adminToken: ADMIN, ingestToken: 'short' })).toThrow();
  });

  it('requires the ingest token only when one is configured', async () => {
    const open = await start();
    expect((await post(open.url, { version: MONITOR_VERSION, events: [event()] }, null)).status).toBe(204);
    const closed = await start({ ingestToken: INGEST });
    expect((await post(closed.url, { version: MONITOR_VERSION, events: [event()] }, null)).status).toBe(401);
    expect((await post(closed.url, { version: MONITOR_VERSION, events: [event()] }, 'wrong-token-0123456789')).status).toBe(401);
    expect((await post(closed.url, { version: MONITOR_VERSION, events: [event()] }, INGEST)).status).toBe(204);
  });
});

describe('schema validation', () => {
  it('accepts a valid batch and keeps only the allowlisted fields', async () => {
    const { url } = await start();
    const response = await post(url, { version: MONITOR_VERSION, events: [event({ count: 3, total: 3 })] });
    expect(response.status).toBe(204);
    const view = await admin(url);
    expect(view.body.counters).toMatchObject({ accepted: 1, rejected: 0, rateLimited: 0 });
    expect(view.body.events).toHaveLength(1);
    expect(Object.keys(view.body.events[0]).sort()).toEqual([
      'build',
      'category',
      'code',
      'count',
      'firstSeen',
      'kind',
      'lastSeen',
      'online',
      'release',
      'role',
      'total'
    ]);
  });

  it('rejects every unknown field with a fixed reason', async () => {
    const { url } = await start();
    const extraTopLevel = await post(url, { version: MONITOR_VERSION, events: [event()], note: 'alex@example.com' });
    expect(extraTopLevel.status).toBe(400);
    expect(extraTopLevel.body.error).toBe('payload-unknown-field');

    const extraEventField = await post(url, {
      version: MONITOR_VERSION,
      events: [{ ...event(), email: 'alex@example.com' }]
    });
    expect(extraEventField.status).toBe(400);
    expect(extraEventField.body.error).toBe('event-unknown-field');

    const missing = await post(url, { version: MONITOR_VERSION, events: [{ ...event(), online: undefined }] });
    expect(missing.body.error).toBe('event-missing-field');

    const text = JSON.stringify(extraTopLevel) + JSON.stringify(extraEventField) + JSON.stringify(missing);
    expect(text).not.toContain('alex@example.com');
  });

  it('rejects values outside the allowlists without copying them', async () => {
    const { url } = await start();
    const cases = [
      [{ release: 'alex@example.com' }, 'event-bad-release'],
      [{ release: 'main' }, 'event-bad-release'],
      [{ build: 'local' }, 'event-bad-build'],
      [{ role: 'coach.a@qa.invalid' }, 'event-bad-role'],
      [{ category: 'sign-in' }, 'event-bad-category'],
      [{ code: 'XX000' }, 'event-bad-code'],
      [{ code: 'http-0' }, 'event-bad-code'],
      [{ code: 'alex@example.com' }, 'event-bad-code'],
      [{ kind: 'FancyError' }, 'event-bad-kind'],
      [{ count: 0 }, 'event-bad-count'],
      [{ count: 1000 }, 'event-bad-count'],
      [{ total: 1, count: 2 }, 'event-bad-total'],
      [{ firstSeen: -1 }, 'event-bad-time'],
      [{ lastSeen: 10, firstSeen: 20 }, 'event-bad-time'],
      [{ online: 'yes' }, 'event-bad-online']
    ];
    for (const [override, expected] of cases) {
      const response = await post(url, { version: MONITOR_VERSION, events: [event(override)] });
      expect(response.status).toBe(400);
      expect(response.body.error).toBe(expected);
      expect(JSON.stringify(response)).not.toContain('alex@example.com');
    }
    expect((await admin(url)).body.events).toHaveLength(0);
  });

  it('rejects a wrong version, an empty batch and too many events', async () => {
    const { url } = await start({ maxEventsPerBatch: 2 });
    expect((await post(url, { version: 2, events: [event()] })).body.error).toBe('payload-version');
    expect((await post(url, { version: MONITOR_VERSION, events: [] })).body.error).toBe('payload-empty');
    expect((await post(url, { version: MONITOR_VERSION, events: [event(), event(), event()] })).body.error).toBe(
      'payload-too-many-events'
    );
    expect((await post(url, { version: MONITOR_VERSION, events: [event(), event()] })).status).toBe(204);
  });

  it('rejects invalid JSON and an oversized body', async () => {
    const { url } = await start({ maxBodyBytes: 220 });
    const invalid = await post(url, 'not json');
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe('invalid-json');

    const padded = { version: MONITOR_VERSION, events: [event({ kind: 'Error' })], padding: 'x'.repeat(400) };
    let oversizedStatus = 0;
    try {
      oversizedStatus = (await post(url, padded)).status;
    } catch {
      // The server may close the socket after refusing an oversized upload.
      oversizedStatus = 413;
    }
    expect(oversizedStatus).toBe(413);
  });

  it('rejects an unknown path and method', async () => {
    const { url } = await start();
    const response = await fetch(`${url}/unknown`);
    expect(response.status).toBe(404);
    const write = await fetch(`${url}/admin/events`, { method: 'POST', body: '{}' });
    expect(write.status).toBe(404);
  });
});

describe('abuse prevention and retention', () => {
  it('rate-limits an address inside the window', async () => {
    const { url, receiver } = await start({ maxRequestsPerWindow: 2 });
    expect((await post(url, { version: MONITOR_VERSION, events: [event()] })).status).toBe(204);
    expect((await post(url, { version: MONITOR_VERSION, events: [event()] })).status).toBe(204);
    const limited = await post(url, { version: MONITOR_VERSION, events: [event()] });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('rate-limited');
    expect(receiver.snapshot().counters.rateLimited).toBe(1);
    expect(receiver.snapshot().events).toHaveLength(2);
  });

  it('rate-limits by event volume as well as by request', async () => {
    const { url } = await start({ maxEventsPerWindow: 2, maxEventsPerBatch: 10 });
    expect((await post(url, { version: MONITOR_VERSION, events: [event(), event()] })).status).toBe(204);
    expect((await post(url, { version: MONITOR_VERSION, events: [event()] })).status).toBe(429);
  });

  it('keeps retention bounded and counts what it drops', async () => {
    const { url, receiver } = await start({ retentionMax: 2 });
    const base = Date.now() - 2000;
    for (let index = 0; index < 4; index += 1) {
      const accepted = await post(url, {
        version: MONITOR_VERSION,
        events: [event({ firstSeen: base, lastSeen: base + index })]
      });
      expect(accepted.status).toBe(204);
    }
    const snapshot = receiver.snapshot();
    expect(snapshot.events).toHaveLength(2);
    expect(snapshot.counters.dropped).toBe(2);
    expect(snapshot.counters.accepted).toBe(4);
    const view = await admin(url);
    expect(view.body.events).toHaveLength(2);
  });

  it('stores no personal value from an accepted batch', async () => {
    const { url } = await start();
    await post(url, { version: MONITOR_VERSION, events: [event({ category: 'save', code: 'write-failed' })] });
    const view = await admin(url);
    const text = JSON.stringify(view.body);
    expect(text).not.toContain('@');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('authorization');
  });
});

describe('browser delivery and trusted retention clock', () => {
  it('allows only explicitly approved browser origins and never exposes admin CORS', async () => {
    const origin = 'https://app.example.test';
    const { url } = await start({ allowedOrigins: [origin] });
    const preflight = await fetch(url + '/events', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    const accepted = await fetch(url + '/events', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ version: MONITOR_VERSION, events: [event()] }) });
    expect(accepted.status).toBe(204);
    expect(accepted.headers.get('access-control-allow-origin')).toBe(origin);
    const denied = await fetch(url + '/events', { method: 'POST', headers: { origin: 'https://other.example.test', 'content-type': 'application/json' }, body: JSON.stringify({ version: MONITOR_VERSION, events: [event()] }) });
    expect(denied.status).toBe(403);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    const adminView = await fetch(url + '/admin/events', { headers: { origin, authorization: 'Bearer ' + ADMIN } });
    expect(adminView.headers.get('access-control-allow-origin')).toBeNull();
  });
  it('expires retained records by receipt time even if a client supplies a future timestamp', async () => {
    let clock = 100_000;
    const { receiver, url } = await start({ now: () => clock, retentionMs: 1000 });
    expect((await post(url, { version: MONITOR_VERSION, events: [event({ firstSeen: 999999999, lastSeen: 999999999 })] })).status).toBe(204);
    clock += 500;
    expect((await post(url, { version: MONITOR_VERSION, events: [event({ firstSeen: 1, lastSeen: 2 })] })).status).toBe(204);
    clock += 500;
    expect(receiver.snapshot().events).toHaveLength(1);
    clock += 500;
    expect(receiver.snapshot().events).toHaveLength(0);
  });
});
