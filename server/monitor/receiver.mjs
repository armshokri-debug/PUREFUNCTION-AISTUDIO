/*
 * Pure Function monitoring receiver
 *
 * A small, dependency-free Node server for the owner's Contabo host. It accepts
 * the anonymised failure batches the application sends, validates every field
 * against the same closed allowlists, rate-limits by client address, keeps a
 * bounded in-memory retention and exposes the result only to an administrator.
 *
 * It never stores a request body, an email address, a name, a note, a workout
 * value, a token or a credential: an event has ten fixed fields, all machine
 * values, and anything else is rejected with a fixed reason code.
 *
 * Deployment is an owner decision: nothing here is deployed, and no hostname,
 * secret or certificate is committed. See docs/MONITORING_RECEIVER_DEPLOYMENT.md.
 */
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { summarizeMonitor, renderMonitorReport } from './report.mjs';

export const MONITOR_VERSION = 3;

const CATEGORIES = new Set(['render', 'auth', 'sync', 'save', 'storage', 'network', 'unknown']);
const ROLES = new Set(['coach', 'client', 'unknown']);
const BUILDS = new Set(['cloud', 'demo']);
const KINDS = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'EvalError',
  'URIError',
  'DOMException',
  'AuthError',
  'Unknown'
]);
const SQL_CODES = new Set([
  '23502',
  '23503',
  '23505',
  '23514',
  '40001',
  '40P01',
  '42501',
  '57014',
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PT409',
  'PT429'
]);
const HTTP_CODES = new Set([
  'http-400',
  'http-401',
  'http-403',
  'http-404',
  'http-408',
  'http-409',
  'http-413',
  'http-422',
  'http-429',
  'http-500',
  'http-502',
  'http-503',
  'http-504',
  'http-4xx',
  'http-5xx',
  'http-error'
]);
const FIXED_CODES = new Set([
  'unknown',
  'network',
  'online',
  'offline',
  'invalid-credentials',
  'email-not-confirmed',
  'other',
  'profile-missing',
  'read-failed',
  'write-failed'
]);
const EVENT_KEYS = new Set([
  'release',
  'build',
  'role',
  'category',
  'code',
  'kind',
  'count',
  'total',
  'firstSeen',
  'lastSeen',
  'online'
]);
const RELEASE_PATTERN = /^(?:[0-9a-f]{7,40}|dev)$/;

const DEFAULTS = {
  maxBodyBytes: 64 * 1024,
  maxEventsPerBatch: 50,
  maxRequestsPerWindow: 60,
  maxEventsPerWindow: 1000,
  windowMs: 60_000,
  retentionMax: 2000,
  retentionMs: 24 * 60 * 60 * 1000
};

function isCode(value) {
  return SQL_CODES.has(value) || HTTP_CODES.has(value) || FIXED_CODES.has(value);
}

function isInteger(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Returns a fixed reason code, never a copy of the offending value. */
function validateEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return 'event-not-object';
  for (const key of Object.keys(event)) {
    if (!EVENT_KEYS.has(key)) return 'event-unknown-field';
  }
  for (const key of EVENT_KEYS) {
    if (!(key in event)) return 'event-missing-field';
  }
  if (typeof event.release !== 'string' || !RELEASE_PATTERN.test(event.release)) return 'event-bad-release';
  if (!BUILDS.has(event.build)) return 'event-bad-build';
  if (!ROLES.has(event.role)) return 'event-bad-role';
  if (!CATEGORIES.has(event.category)) return 'event-bad-category';
  if (!isCode(event.code)) return 'event-bad-code';
  if (!KINDS.has(event.kind)) return 'event-bad-kind';
  if (!isInteger(event.count, 1, 999)) return 'event-bad-count';
  if (!isInteger(event.total, 1, 999) || event.total < event.count) return 'event-bad-total';
  if (!isInteger(event.firstSeen, 0, Number.MAX_SAFE_INTEGER)) return 'event-bad-time';
  if (!isInteger(event.lastSeen, 0, Number.MAX_SAFE_INTEGER)) return 'event-bad-time';
  if (event.lastSeen < event.firstSeen) return 'event-bad-time';
  if (typeof event.online !== 'boolean') return 'event-bad-online';
  return null;
}

/** Validates a whole batch; the answer is a fixed reason code or the events. */
function validatePayload(payload, limits) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { reason: 'payload-not-object' };
  for (const key of Object.keys(payload)) {
    if (key !== 'version' && key !== 'events') return { reason: 'payload-unknown-field' };
  }
  if (payload.version !== MONITOR_VERSION) return { reason: 'payload-version' };
  if (!Array.isArray(payload.events)) return { reason: 'payload-events' };
  if (payload.events.length === 0) return { reason: 'payload-empty' };
  if (payload.events.length > limits.maxEventsPerBatch) return { reason: 'payload-too-many-events' };
  const events = [];
  for (let index = 0; index < payload.events.length; index += 1) {
    const event = payload.events[index];
    const reason = validateEvent(event);
    if (reason) return { reason: `${reason}` };
    events.push({
      release: event.release,
      build: event.build,
      role: event.role,
      category: event.category,
      code: event.code,
      kind: event.kind,
      count: event.count,
      total: event.total,
      firstSeen: event.firstSeen,
      lastSeen: event.lastSeen,
      online: event.online
    });
  }
  return { events };
}

function sameSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || expected.length === 0) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function bearer(request) {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(\S+)$/.exec(header);
  return match ? match[1] : '';
}

function send(response, status, body, headers) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...(headers ?? {})
  });
  response.end(payload);
}

function readBody(request, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // Stop collecting but keep the socket; the handler answers and closes.
        request.pause();
        finish({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => finish({ body: Buffer.concat(chunks).toString('utf8') }));
    request.on('error', () => finish({ failed: true }));
    request.on('aborted', () => finish({ failed: true }));
    request.on('close', () => finish({ failed: true }));
  });
}

/**
 * Creates the receiver. The administrator token is required; the ingest token is
 * optional, because the application ships to a public PWA and no shared secret
 * can be hidden in a browser bundle. Abuse is bounded instead by the per-address
 * window, the body cap, the batch cap and schema validation.
 */
export function createMonitorReceiver(options) {
  const adminToken = options?.adminToken;
  if (typeof adminToken !== 'string' || adminToken.length < 16) {
    throw new Error('adminToken is required (16 characters or more)');
  }
  const ingestToken =
    typeof options?.ingestToken === 'string' && options.ingestToken.length > 0 ? options.ingestToken : null;
  if (ingestToken !== null && ingestToken.length < 16) {
    throw new Error('ingestToken must be 16 characters or more when set');
  }
  if (ingestToken !== null && ingestToken === adminToken) {
    throw new Error('ingest and admin tokens must differ');
  }

  const limits = {
    maxBodyBytes: options?.maxBodyBytes ?? DEFAULTS.maxBodyBytes,
    maxEventsPerBatch: options?.maxEventsPerBatch ?? DEFAULTS.maxEventsPerBatch,
    maxRequestsPerWindow: options?.maxRequestsPerWindow ?? DEFAULTS.maxRequestsPerWindow,
    maxEventsPerWindow: options?.maxEventsPerWindow ?? DEFAULTS.maxEventsPerWindow,
    windowMs: options?.windowMs ?? DEFAULTS.windowMs,
    retentionMax: Math.min(options?.retentionMax ?? DEFAULTS.retentionMax, 5000),
    retentionMs: options?.retentionMs ?? DEFAULTS.retentionMs
  };
  const now = typeof options?.now === 'function' ? options.now : () => Date.now();
  const allowedOrigins = new Set(options?.allowedOrigins ?? []);
  for (const origin of allowedOrigins) {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || !['https:', 'http:'].includes(parsed.protocol)) throw new Error('invalid allowed origin');
    if (parsed.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) throw new Error('insecure allowed origin');
  }

  const events = [];
  const buckets = new Map();
  const counters = { accepted: 0, rejected: 0, rateLimited: 0, dropped: 0 };

  function bucketFor(key) {
    const current = buckets.get(key);
    if (!current || now() - current.start >= limits.windowMs) {
      const fresh = { start: now(), requests: 0, events: 0 };
      buckets.set(key, fresh);
      if (buckets.size > 2000) {
        const oldest = buckets.keys().next().value;
        if (typeof oldest === 'string') buckets.delete(oldest);
      }
      return fresh;
    }
    return current;
  }

  /** One request is counted once, whatever its event volume. */
  function allowRequest(key) {
    const bucket = bucketFor(key);
    if (bucket.requests + 1 > limits.maxRequestsPerWindow) return false;
    bucket.requests += 1;
    return true;
  }

  /** The event volume has its own window, so a large batch cannot slip through. */
  function allowEvents(key, count) {
    const bucket = bucketFor(key);
    if (bucket.events + count > limits.maxEventsPerWindow) return false;
    bucket.events += count;
    return true;
  }

  function prune() {
    const cutoff = now() - limits.retentionMs;
    while (events.length > 0 && events[0].receivedAt <= cutoff) {
      events.shift();
      counters.dropped += 1;
    }
    while (events.length > limits.retentionMax) {
      events.shift();
      counters.dropped += 1;
    }
  }

  const handler = async (request, response) => {
    const address = request.socket.remoteAddress ?? 'unknown';
    const path = (request.url ?? '/').split('?')[0];
    if (request.method === 'GET' && path === '/healthz') {
      send(response, 200, { ok: true, version: MONITOR_VERSION });
      return;
    }
    if (request.method === 'GET' && ['/admin/summary', '/admin/report'].includes(path)) {
      if (!sameSecret(bearer(request), adminToken)) {
        send(response, 401, { error: 'unauthorized' });
        return;
      }
      // Never enable CORS on reporting routes. The public TLS proxy denies both.
      prune();
      const summary = summarizeMonitor(events, counters, limits, now());
      if (path === '/admin/summary') {
        send(response, 200, summary);
      } else {
        const html = renderMonitorReport(summary);
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
          'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="pure-function-monitor-report.html"',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff'
        });
        response.end(html);
      }
      return;
    }
    if (request.method === 'GET' && path === '/admin/events') {
      if (!sameSecret(bearer(request), adminToken)) {
        send(response, 401, { error: 'unauthorized' });
        return;
      }
      prune();
      send(response, 200, {
        version: MONITOR_VERSION,
        counters: { ...counters, retained: events.length },
        events: events.map((item) => item.event)
      });
      return;
    }
    if (path === '/events') {
      const origin = request.headers.origin;
      if (origin !== undefined) {
        if (typeof origin !== 'string' || !allowedOrigins.has(origin)) {
          counters.rejected += 1;
          send(response, 403, { error: 'origin-not-allowed' });
          return;
        }
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('vary', 'Origin');
      }
      if (request.method === 'OPTIONS') {
        if (origin === undefined || request.headers['access-control-request-method'] !== 'POST') {
          send(response, 403, { error: 'preflight-not-allowed' });
          return;
        }
        response.writeHead(204, {
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '300',
          'cache-control': 'no-store'
        });
        response.end();
        return;
      }
    }
    if (request.method !== 'POST' || path !== '/events') {
      send(response, 404, { error: 'not-found' });
      return;
    }
    if (ingestToken !== null && !sameSecret(bearer(request), ingestToken)) {
      counters.rejected += 1;
      send(response, 401, { error: 'unauthorized' });
      return;
    }
    if (!allowRequest(address)) {
      counters.rateLimited += 1;
      send(response, 429, { error: 'rate-limited' }, { 'retry-after': '60' });
      return;
    }
    const read = await readBody(request, limits.maxBodyBytes);
    if (read.tooLarge) {
      // Refuse the rest of an oversized upload, answer, then close the socket.
      counters.rejected += 1;
      request.pause();
      response.on('finish', () => request.destroy());
      send(response, 413, { error: 'too-large' }, { connection: 'close' });
      return;
    }
    if (!read.body) {
      counters.rejected += 1;
      send(response, 400, { error: 'body-unreadable' });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(read.body);
    } catch {
      counters.rejected += 1;
      send(response, 400, { error: 'invalid-json' });
      return;
    }
    const validated = validatePayload(payload, limits);
    if (validated.reason || !validated.events) {
      counters.rejected += 1;
      send(response, 400, { error: validated.reason ?? 'invalid-payload' });
      return;
    }
    if (!allowEvents(address, validated.events.length)) {
      counters.rateLimited += 1;
      send(response, 429, { error: 'rate-limited' }, { 'retry-after': '60' });
      return;
    }
    const receivedAt = now();
    for (const event of validated.events) events.push({ event, receivedAt });
    counters.accepted += validated.events.length;
    prune();
    response.writeHead(204, { 'cache-control': 'no-store' });
    response.end();
  };

  const server = http.createServer((request, response) => {
    void handler(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'internal' });
      else response.end();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  const retentionTimer = setInterval(prune, Math.min(limits.retentionMs, 60_000));
  retentionTimer.unref();
  server.once('close', () => clearInterval(retentionTimer));

  return {
    server,
    limits,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const address = server.address();
          const actualPort = address && typeof address === 'object' ? address.port : port;
          resolve({ url: `http://${host}:${actualPort}`, port: actualPort });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
    snapshot() {
      prune();
      return { version: MONITOR_VERSION, counters: { ...counters, retained: events.length }, events: events.map((item) => ({ ...item.event })) };
    }
  };
}
