/* ===========================================================================
 * Central failure monitoring
 *
 * One place records *what failed* and never *what it contained*. Every field is
 * a closed, allowlisted machine value, so an email address, a client name, a
 * coach note, a workout value, a token or a password has no value it can become
 * even inside a thrown object's code.
 *
 * Delivery is bounded on every path, manual flushes and account transitions
 * included: one attempt per second, 20 per minute, one request in flight with an
 * 8-second timeout, and a receiver that fails three times is paused for the
 * session instead of being retried.
 *
 * Counts stay honest: attempted, delivered, failed and dropped occurrences are
 * separate numbers, and a delivery carries deltas that add up to the session
 * total.
 *
 * Sessions are isolated: a workspace or account change flushes under the same
 * limits, aborts the request in flight, drops anything still pending and makes
 * every older response stale, so nothing from one account reaches another.
 *
 * No network by default. Events stay in memory until a receiver is installed
 * explicitly through `setMonitorSink`, or the https-only `enableEndpointSink`
 * which only starts when the owner sets `VITE_ERROR_ENDPOINT`.
 * ======================================================================== */

/** Bumped whenever the event shape or a code changes. */
export const MONITOR_VERSION = 3;

/* ---------------- closed allowlists ---------------- */

/** Known PostgreSQL/PostgREST machine codes. Anything else becomes "unknown". */
const SQL_BY_STATE = {
  '23502': '23502',
  '23503': '23503',
  '23505': '23505',
  '23514': '23514',
  '40001': '40001',
  '40P01': '40P01',
  '42501': '42501',
  '57014': '57014',
  PGRST000: 'PGRST000',
  PGRST001: 'PGRST001',
  PGRST002: 'PGRST002',
  PT409: 'PT409',
  PT429: 'PT429'
} as const;

/** Known failure statuses. Status 0 is not one of them: it means no response. */
const HTTP_BY_STATUS = {
  400: 'http-400',
  401: 'http-401',
  403: 'http-403',
  404: 'http-404',
  408: 'http-408',
  409: 'http-409',
  413: 'http-413',
  422: 'http-422',
  429: 'http-429',
  500: 'http-500',
  502: 'http-502',
  503: 'http-503',
  504: 'http-504'
} as const;

const FIXED_CODES = [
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
] as const;

export type MonitorSqlCode = (typeof SQL_BY_STATE)[keyof typeof SQL_BY_STATE];
export type MonitorHttpCode =
  | (typeof HTTP_BY_STATUS)[keyof typeof HTTP_BY_STATUS]
  | 'http-4xx'
  | 'http-5xx'
  | 'http-error';
export type MonitorFixedCode = (typeof FIXED_CODES)[number];
export type MonitorCode = MonitorSqlCode | MonitorHttpCode | MonitorFixedCode;

const CATEGORIES = ['render', 'auth', 'sync', 'save', 'storage', 'network', 'unknown'] as const;
export type MonitorCategory = (typeof CATEGORIES)[number];

const ROLES = ['coach', 'client', 'unknown'] as const;
export type MonitorRole = (typeof ROLES)[number];

const BUILDS = ['cloud', 'demo'] as const;
export type MonitorBuild = (typeof BUILDS)[number];

const KINDS = [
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
] as const;
export type MonitorKind = (typeof KINDS)[number];

const CODE_SET: ReadonlySet<string> = new Set<string>([
  ...Object.values(SQL_BY_STATE),
  ...Object.values(HTTP_BY_STATUS),
  'http-4xx',
  'http-5xx',
  'http-error',
  ...FIXED_CODES
]);
const CATEGORY_SET: ReadonlySet<string> = new Set<string>(CATEGORIES);
const ROLE_SET: ReadonlySet<string> = new Set<string>(ROLES);
const BUILD_SET: ReadonlySet<string> = new Set<string>(BUILDS);
const KIND_SET: ReadonlySet<string> = new Set<string>(KINDS);

/** Every code monitoring can hold; anything else becomes "unknown". */
export const MONITOR_CODES: readonly MonitorCode[] = [
  ...Object.values(SQL_BY_STATE),
  ...Object.values(HTTP_BY_STATUS),
  'http-4xx',
  'http-5xx',
  'http-error',
  ...FIXED_CODES
];

/** A release is a short or full commit hash, or the literal "dev". */
const RELEASE_PATTERN = /^(?:[0-9a-f]{7,40}|dev)$/;

export function isMonitorCode(value: unknown): value is MonitorCode {
  return typeof value === 'string' && CODE_SET.has(value);
}
function isMonitorCategory(value: unknown): value is MonitorCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value);
}
function isMonitorRole(value: unknown): value is MonitorRole {
  return typeof value === 'string' && ROLE_SET.has(value);
}
function isMonitorBuild(value: unknown): value is MonitorBuild {
  return typeof value === 'string' && BUILD_SET.has(value);
}
function isMonitorKind(value: unknown): value is MonitorKind {
  return typeof value === 'string' && KIND_SET.has(value);
}

function resolveCode(value: unknown): MonitorCode {
  return isMonitorCode(value) ? value : 'unknown';
}
function resolveCategory(value: unknown): MonitorCategory {
  return isMonitorCategory(value) ? value : 'unknown';
}
function resolveKind(value: unknown): MonitorKind {
  return isMonitorKind(value) ? value : 'Unknown';
}

/** Recognises a known SQLSTATE/PostgREST code; everything else is discarded. */
export function monitorCodeFromSql(value: unknown): MonitorSqlCode | 'unknown' {
  if (typeof value === 'string') {
    for (const [state, code] of Object.entries(SQL_BY_STATE)) {
      if (state === value) return code;
    }
  }
  return 'unknown';
}

/**
 * Recognises a known failure status. Status 0 is a missing response, so it is a
 * network failure rather than an HTTP code; 2xx/3xx is not a failure at all.
 */
export function monitorCodeFromHttp(status: unknown): MonitorHttpCode | 'network' | 'unknown' {
  if (typeof status !== 'number' && (typeof status !== 'string' || !/^\d{1,3}$/.test(status))) return 'unknown';
  const value = Number(status);
  if (!Number.isInteger(value)) return 'unknown';
  if (value === 0) return 'network';
  if (value < 100 || value >= 600) return 'unknown';
  for (const [raw, code] of Object.entries(HTTP_BY_STATUS)) {
    if (Number(raw) === value) return code;
  }
  if (value >= 400 && value < 500) return 'http-4xx';
  if (value >= 500) return 'http-5xx';
  return 'unknown';
}

/** Classifies a thrown value from its machine code, status or class only. */
export function monitorCodeFromError(error: unknown): MonitorCode {
  if (!error || typeof error !== 'object') return 'unknown';
  const fields = error as { code?: unknown; status?: unknown };
  if (fields.code !== undefined && fields.code !== null) {
    const sql = monitorCodeFromSql(fields.code);
    if (sql !== 'unknown') return sql;
  }
  if (fields.status !== undefined && fields.status !== null) {
    const http = monitorCodeFromHttp(fields.status);
    if (http !== 'unknown') return http;
  }
  return 'unknown';
}

/* ---------------- shapes ---------------- */

/** Stored, one per fingerprint for the workspace session. */
export interface MonitorRecord {
  /** commit hash or "dev" */
  release: string;
  build: MonitorBuild;
  role: MonitorRole;
  category: MonitorCategory;
  /** allowlisted machine code only */
  code: MonitorCode;
  /** allowlisted error class only */
  kind: MonitorKind;
  /** total occurrences in this workspace session */
  count: number;
  firstSeen: number;
  lastSeen: number;
  online: boolean;
}

/** What a receiver gets: `count` is the delta since the previous delivery. */
export interface MonitorDelivery extends MonitorRecord {
  total: number;
}

export type MonitorSink = (events: readonly MonitorDelivery[]) => void;

interface Stored extends MonitorRecord {
  /** occurrences already handed to a receiver */
  sent: number;
}

/* ---------------- bounds ---------------- */

/** Most distinct failures kept at once; the oldest is dropped beyond this. */
export const MAX_MONITOR_RECORDS = 25;
/** Highest count a single failure reports, so a loop cannot inflate it. */
export const MAX_MONITOR_COUNT = 999;
/** At most one delivery attempt per second, manual flushes included. */
export const DELIVERY_INTERVAL_MS = 1000;
/** Hard cap on delivery attempts inside one minute. */
export const DELIVERY_LIMIT_PER_WINDOW = 20;
export const DELIVERY_WINDOW_MS = 60_000;
/** One attempt in flight, aborted after this long. */
export const DELIVERY_TIMEOUT_MS = 8000;
/** A receiver that fails this many times in a row is paused for the session. */
export const DELIVERY_FAILURE_LIMIT = 3;

/* ---------------- state ---------------- */

const records = new Map<string, Stored>();
const pending = new Set<string>();
let sink: MonitorSink | null = null;
let release = defaultRelease();
let build: MonitorBuild = 'demo';
let role: MonitorRole = 'unknown';
let generation = 0;
let installed: (() => void) | null = null;

let timer: ReturnType<typeof setTimeout> | null = null;
const attemptTimes: number[] = [];
let lastAttemptAt = -Infinity;
let inFlight: { controller: AbortController; generation: number; cancel: () => void } | null = null;

let paused = false;
let consecutiveFailures = 0;
let attemptedEvents = 0;
let deliveredEvents = 0;
let failedEvents = 0;
let droppedEvents = 0;
let skippedBatches = 0;

function resolveRelease(value: unknown): string {
  if (typeof value !== 'string') return 'dev';
  const text = value.trim().toLowerCase();
  return RELEASE_PATTERN.test(text) ? text : 'dev';
}

function defaultRelease(): string {
  try {
    return resolveRelease(__PF_BUILD__);
  } catch {
    return 'dev';
  }
}

function isOnline(): boolean {
  try {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  } catch {
    return true;
  }
}

/** Reads the message to classify a connection failure; it is never stored. */
function isNetworkFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const fields = error as { name?: unknown; message?: unknown };
  if (fields.name === 'TimeoutError') return true;
  return (
    fields.name === 'TypeError' &&
    /failed to fetch|network|offline|load failed|timed out|timeout|err_internet|err_network/i.test(
      typeof fields.message === 'string' ? fields.message : ''
    )
  );
}

function kindFromError(error: unknown): MonitorKind {
  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name;
    if (isMonitorKind(name)) return name;
  }
  return 'Unknown';
}

/* ---------------- recording ---------------- */

function fingerprint(values: {
  release: string;
  build: MonitorBuild;
  role: MonitorRole;
  category: MonitorCategory;
  code: MonitorCode;
  kind: MonitorKind;
}): string {
  return `${values.release}|${values.build}|${values.role}|${values.category}|${values.code}|${values.kind}`;
}

function schedule(): void {
  if (!sink || paused || inFlight || timer !== null || !pending.size) return;
  timer = setTimeout(() => {
    timer = null;
    flush();
  }, DELIVERY_INTERVAL_MS);
}

function record(category: MonitorCategory, code: MonitorCode, kind: MonitorKind): void {
  const now = Date.now();
  const key = fingerprint({ release, build, role, category, code, kind });
  const existing = records.get(key);
  if (existing) {
    if (existing.count < MAX_MONITOR_COUNT) existing.count += 1;
    else droppedEvents += 1;
    existing.lastSeen = now;
    existing.online = isOnline();
  } else {
    if (records.size >= MAX_MONITOR_RECORDS) {
      let oldestKey: string | null = null;
      let oldest = Number.POSITIVE_INFINITY;
      for (const [candidate, stored] of records) {
        if (stored.lastSeen < oldest) {
          oldest = stored.lastSeen;
          oldestKey = candidate;
        }
      }
      if (oldestKey !== null) {
        const dropped = records.get(oldestKey);
        if (dropped) {
          const left = dropped.count - dropped.sent;
          if (left > 0) droppedEvents += left;
        }
        records.delete(oldestKey);
        pending.delete(oldestKey);
      }
    }
    records.set(key, {
      release,
      build,
      role,
      category,
      code,
      kind,
      count: 1,
      sent: 0,
      firstSeen: now,
      lastSeen: now,
      online: isOnline()
    });
  }
  pending.add(key);
  schedule();
}

/** One delivery attempt, under every bound: paused, in flight, interval, minute cap. */
function flush(): void {
  const target = sink;
  if (!target || !pending.size) return;
  if (paused || inFlight) {
    skippedBatches += 1;
    return;
  }
  const now = Date.now();
  while (attemptTimes.length && now - attemptTimes[0] >= DELIVERY_WINDOW_MS) attemptTimes.shift();
  if (now - lastAttemptAt < DELIVERY_INTERVAL_MS || attemptTimes.length >= DELIVERY_LIMIT_PER_WINDOW) {
    skippedBatches += 1;
    return;
  }
  const batch: MonitorDelivery[] = [];
  for (const key of pending) {
    const stored = records.get(key);
    pending.delete(key);
    if (!stored) continue;
    const delta = stored.count - stored.sent;
    if (delta <= 0) continue;
    batch.push({
      release: stored.release,
      build: stored.build,
      role: stored.role,
      category: stored.category,
      code: stored.code,
      kind: stored.kind,
      count: delta,
      total: stored.count,
      firstSeen: stored.firstSeen,
      lastSeen: stored.lastSeen,
      online: stored.online
    });
    stored.sent = stored.count;
  }
  if (!batch.length) return;
  const occurrences = batch.reduce((sum, event) => sum + event.count, 0);
  attemptTimes.push(now);
  lastAttemptAt = now;
  attemptedEvents += occurrences;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    target(batch);
  } catch {
    recordDeliveryResult(false, occurrences);
  }
}

/** Records are per session: anything unsent when they clear is a dropped occurrence. */
function clearRecords(): void {
  for (const stored of records.values()) {
    const left = stored.count - stored.sent;
    if (left > 0) droppedEvents += left;
  }
  records.clear();
  pending.clear();
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

/**
 * Ends the current workspace session: attempts a bounded delivery, aborts the
 * request in flight, drops what is still pending and makes every older response
 * stale, so nothing from this account can reach the next one.
 */
function rotate(): void {
  flush();
  // Abort before advancing generation so an unconfirmed attempt is counted once.
  inFlight?.cancel();
  generation += 1;
  clearRecords();
  paused = false;
  consecutiveFailures = 0;
  // Rate budgets belong to the page, not to an account; rotation cannot reset them.
}

/* ---------------- public API ---------------- */

/** Build identification shown with every event: a commit hash or "dev". */
export function monitorRelease(): string {
  return release;
}

/** Tests and release tooling only: anything but a commit hash becomes "dev". */
export function setMonitorRelease(value: unknown): void {
  try {
    release = resolveRelease(value);
  } catch {
    release = 'dev';
  }
}

/**
 * Sets the workspace the next events describe. A change of role or build ends
 * the session, so events are never counted, stored or delivered across an
 * account switch.
 */
export function setMonitorContext(next: { role?: MonitorRole; build?: MonitorBuild }): void {
  try {
    const nextRole = next.role === undefined ? role : isMonitorRole(next.role) ? next.role : 'unknown';
    const nextBuild = next.build === undefined ? build : isMonitorBuild(next.build) ? next.build : build;
    if (nextRole === role && nextBuild === build) return;
    rotate();
    role = nextRole;
    build = nextBuild;
  } catch {
    /* monitoring never interrupts the app */
  }
}

/**
 * Ends the current session without changing role or build: call it when the
 * signed-in account changes, so a same-role switch (coach to coach) is isolated
 * and an old response can never be counted against the new account.
 */
export function startMonitorSession(next: { role?: MonitorRole } = {}): void {
  try {
    rotate();
    if (next.role !== undefined) role = isMonitorRole(next.role) ? next.role : 'unknown';
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Local-only generation: use to discard results from a previous workspace. */
export function monitorSessionGeneration(): number { return generation; }

/** Records a failure described by allowlisted machine values only. */
export function reportFailure(input: {
  category: MonitorCategory;
  /** a raw string is kept only when it is an allowlisted code */
  code?: MonitorCode | string;
  kind?: MonitorKind | string;
}): void {
  try {
    record(resolveCategory(input.category), resolveCode(input.code), resolveKind(input.kind ?? 'Unknown'));
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** HTTP failures keep an allowlisted status; status 0 is a network failure. */
export function reportHttpFailure(
  category: MonitorCategory,
  status: unknown,
  kind: MonitorKind | string = 'Unknown'
): void {
  try {
    const code = monitorCodeFromHttp(status);
    if (code === 'network') record('network', 'network', resolveKind(kind));
    else record(resolveCategory(category), code, resolveKind(kind));
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Records a thrown value: its class and allowlisted code, never its message. */
export function reportError(error: unknown, category: MonitorCategory = 'unknown'): void {
  try {
    const code = isNetworkFailure(error) ? 'network' : monitorCodeFromError(error);
    record(
      code === 'network' ? 'network' : resolveCategory(category),
      code,
      kindFromError(error)
    );
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Sign-in, invitation and recovery failures, classified without their text. */
export function reportAuthFailure(message: unknown): void {
  try {
    const text = typeof message === 'string' ? message : '';
    const network = /failed to fetch|network|offline|load failed|timed out|timeout/i.test(text);
    const code: MonitorCode = network
      ? 'network'
      : /invalid login credentials/i.test(text)
        ? 'invalid-credentials'
        : /email not confirmed/i.test(text)
          ? 'email-not-confirmed'
          : 'other';
    record(network ? 'network' : 'auth', code, 'AuthError');
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Connection changes, recorded as network events without request details. */
export function reportNetworkChange(online: boolean): void {
  try {
    record('network', online ? 'online' : 'offline', 'Unknown');
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Installs the receiver. `null` stops delivery; events stay in memory. */
export function setMonitorSink(next: MonitorSink | null): void {
  try {
    sink = typeof next === 'function' ? next : null;
    if (sink) schedule();
  } catch {
    sink = null;
  }
}

/**
 * Called by a receiver once it knows the outcome. A rejection, a timeout or a
 * non-2xx response counts as one failure; three in a row pause delivery for the
 * session instead of retrying. A result from an older session is ignored.
 */
export function recordDeliveryResult(
  ok: boolean,
  occurrences: number,
  generationAtSend: number = generation
): void {
  try {
    if (generationAtSend !== generation) return;
    if (ok) {
      deliveredEvents += occurrences;
      consecutiveFailures = 0;
      paused = false;
      return;
    }
    failedEvents += occurrences;
    consecutiveFailures += 1;
    if (consecutiveFailures >= DELIVERY_FAILURE_LIMIT) paused = true;
  } catch {
    /* monitoring never interrupts the app */
  }
}

/**
 * Optional receiver for an owner-approved endpoint: https only, no cookies, no
 * referrer, one request in flight and an 8-second timeout. A loopback http URL
 * is accepted only with the explicit test option.
 */
export function enableEndpointSink(
  url: string,
  options: { allowInsecureLoopback?: boolean } = {}
): boolean {
  try {
    const parsed = new URL(url);
    const loopback =
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]';
    const allowed =
      parsed.protocol === 'https:' ||
      (options.allowInsecureLoopback === true && parsed.protocol === 'http:' && loopback);
    if (!allowed || parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    const endpoint = parsed.toString();
    setMonitorSink((batch) => postBatch(endpoint, batch, generation));
    return true;
  } catch {
    return false;
  }
}

function postBatch(endpoint: string, batch: readonly MonitorDelivery[], sentIn: number): void {
  const occurrences = batch.reduce((sum, event) => sum + event.count, 0);
  if (inFlight) {
    // The bound is one request at a time; this attempt never leaves the device.
    droppedEvents += occurrences;
    return;
  }
  const controller = new AbortController();
  let done = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const finish = (ok: boolean): void => {
    if (done) return;
    done = true;
    if (timeout !== null) clearTimeout(timeout);
    if (inFlight && inFlight.controller === controller) inFlight = null;
    recordDeliveryResult(ok, occurrences, sentIn);
    if (sentIn === generation) schedule();
  };
  inFlight = { controller, generation: sentIn, cancel: () => {
    controller.abort();
    finish(false);
  } };
  // The timeout ends the attempt even when the transport ignores the signal.
  timeout = setTimeout(() => {
    controller.abort();
    finish(false);
  }, DELIVERY_TIMEOUT_MS);
  try {
    void fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: MONITOR_VERSION, events: batch }),
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      keepalive: true,
      signal: controller.signal
    })
      .then((response) => finish(response.ok))
      .catch(() => finish(false));
  } catch {
    finish(false);
  }
}

/** A copy of the stored failures, newest first. `count` is the session total. */
export function monitorSnapshot(): MonitorRecord[] {
  return [...records.values()]
    .map((stored) => ({
      release: stored.release,
      build: stored.build,
      role: stored.role,
      category: stored.category,
      code: stored.code,
      kind: stored.kind,
      count: stored.count,
      firstSeen: stored.firstSeen,
      lastSeen: stored.lastSeen,
      online: stored.online
    }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
}

export interface MonitorDeliveryState {
  /** occurrences handed to a receiver */
  attempted: number;
  /** occurrences a receiver confirmed with a 2xx answer */
  delivered: number;
  /** occurrences in a batch that was rejected, timed out or threw */
  failed: number;
  /** occurrences discarded before delivery: session changes and dropped records */
  dropped: number;
  /** occurrences still waiting in memory */
  pending: number;
  /** flushes refused by a bound */
  skipped: number;
  paused: boolean;
  inFlight: boolean;
  generation: number;
}

export function monitorDeliveryState(): MonitorDeliveryState {
  let waiting = 0;
  for (const stored of records.values()) waiting += stored.count - stored.sent;
  return {
    attempted: attemptedEvents,
    delivered: deliveredEvents,
    failed: failedEvents,
    dropped: droppedEvents,
    pending: waiting,
    skipped: skippedBatches,
    paused,
    inFlight: inFlight !== null,
    generation
  };
}

/** Delivers pending events now, under the same bounds as a scheduled flush. */
export function flushMonitorEvents(): void {
  try {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    flush();
    // A refused manual flush must not cancel the sole scheduled attempt.
    if (!paused && !inFlight && pending.size && attemptTimes.length < DELIVERY_LIMIT_PER_WINDOW) schedule();
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Clears events, receiver, bounds and context. Tests and diagnostics only. */
export function resetMonitor(): void {
  try {
    inFlight?.cancel();
    sink = null;
    release = defaultRelease();
    role = 'unknown';
    build = 'demo';
    generation += 1;
    clearRecords();
    paused = false;
    consecutiveFailures = 0;
    attemptedEvents = 0;
    deliveredEvents = 0;
    failedEvents = 0;
    droppedEvents = 0;
    skippedBatches = 0;
    attemptTimes.length = 0;
    lastAttemptAt = -Infinity;
  } catch {
    /* monitoring never interrupts the app */
  }
}

/**
 * Records window errors, unhandled promise rejections and connection changes.
 * Idempotent: calling it twice installs one set of listeners. Returns the
 * disposer, which is also safe to call more than once.
 */
export function installGlobalErrorMonitoring(): () => void {
  try {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return () => undefined;
    }
    if (installed) return installed;
    const onError = (event: ErrorEvent) => reportError(event.error, 'render');
    const onRejection = (event: PromiseRejectionEvent) => reportError(event.reason, 'unknown');
    const onOnline = () => reportNetworkChange(true);
    const onOffline = () => reportNetworkChange(false);
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const dispose = () => {
      try {
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
      } catch {
        /* monitoring never interrupts the app */
      }
      installed = null;
    };
    installed = dispose;
    return dispose;
  } catch {
    return () => undefined;
  }
}
