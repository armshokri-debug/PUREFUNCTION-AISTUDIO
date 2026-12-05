/* ===========================================================================
 * Central error monitoring
 *
 * One place records *what failed* and never *what it contained*. Every field is
 * an allowlisted machine value, so an email address, a client name, a coach
 * note, a workout value, an authentication token or a password cannot reach an
 * event even when the thrown error carries it.
 *
 * Monitoring is best effort only. It never throws into calling code, never
 * awaits the interface and never blocks a save: a failing receiver is counted
 * and dropped, so broken monitoring cannot interrupt coaching work.
 *
 * No network by default. Events stay in memory until a receiver is installed
 * explicitly through `setMonitorSink` or the https-only `enableEndpointSink`,
 * which the owner must approve and point at a receiver they control.
 * ======================================================================== */

export type MonitorCategory =
  | 'render'
  | 'auth'
  | 'sync'
  | 'save'
  | 'storage'
  | 'network'
  | 'unknown';

export type MonitorRole = 'coach' | 'client' | 'unknown';
export type MonitorBuild = 'cloud' | 'demo';
export type AuthFailureCode = 'invalid-credentials' | 'email-not-confirmed' | 'network' | 'other';

/** The only fields monitoring ever holds. Nothing here can carry user data. */
export interface MonitorEvent {
  /** build identification: short commit SHA, or "dev" */
  release: string;
  /** cloud (Supabase configured) or demo (local sample data) */
  build: MonitorBuild;
  /** which workspace was open */
  role: MonitorRole;
  category: MonitorCategory;
  /** machine code only: SQLSTATE, HTTP status or browser event ("online") */
  code: string;
  /** error class name only: TypeError, AuthError, … */
  kind: string;
  /** how often this exact failure was seen */
  count: number;
  firstSeen: number;
  lastSeen: number;
  online: boolean;
}

export type MonitorSink = (events: readonly MonitorEvent[]) => void;

export const MONITOR_VERSION = 1;

/** Most distinct failures kept at once; the oldest is dropped beyond this. */
export const MAX_MONITOR_EVENTS = 25;

const MAX_COUNT = 999;
/** A failure that repeats after this quiet period is recorded again. */
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const RELEASE_PATTERN = /^[0-9a-z._-]{1,40}$/i;
const CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,32}$/;
const NETWORK_TEXT = /failed to fetch|network|offline|load failed|timed out|timeout|err_internet|err_network/i;
const KINDS: readonly string[] = [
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
];
const CATEGORIES: readonly MonitorCategory[] = [
  'render',
  'auth',
  'sync',
  'save',
  'storage',
  'network',
  'unknown'
];

const events = new Map<string, MonitorEvent>();
const changed = new Set<string>();
let sink: MonitorSink | null = null;
let sinkFailures = 0;
let release = defaultRelease();
let build: MonitorBuild = 'demo';
let role: MonitorRole = 'unknown';
let timer: ReturnType<typeof setTimeout> | null = null;
let installed: (() => void) | null = null;

function defaultRelease(): string {
  try {
    return RELEASE_PATTERN.test(__PF_BUILD__) ? __PF_BUILD__.toLowerCase() : 'dev';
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

/* ---------------- sanitizers: allowlisted machine values only ---------------- */

function cleanCode(value: unknown): string {
  const text =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  return CODE_PATTERN.test(text) ? text : 'unknown';
}

function cleanKind(value: unknown): string {
  return typeof value === 'string' && KINDS.includes(value) ? value : 'Unknown';
}

function errorKind(error: unknown): string {
  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && KINDS.includes(name)) return name;
  }
  return 'Unknown';
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const fields = error as { code?: unknown; status?: unknown };
    if (fields.code !== undefined && fields.code !== null) return cleanCode(fields.code);
    const status = Number(fields.status);
    if (Number.isInteger(status) && status === 0) return 'http-0';
    if (Number.isInteger(status) && status >= 100 && status < 600) return `http-${status}`;
  }
  return 'unknown';
}

/** Reads the message to classify a connection failure; the message is never stored. */
function isNetworkFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const fields = error as { name?: unknown; message?: unknown };
  if (fields.name === 'TimeoutError') return true;
  return (
    fields.name === 'TypeError' &&
    NETWORK_TEXT.test(typeof fields.message === 'string' ? fields.message : '')
  );
}

/* ---------------- recording: deduplicated and bounded ---------------- */

function schedule(): void {
  if (!sink || timer !== null) return;
  timer = setTimeout(() => {
    timer = null;
    flush();
  }, 0);
}

function record(category: MonitorCategory, code: string, kind: string): void {
  const now = Date.now();
  const key = `${category}|${code}|${kind}`;
  const existing = events.get(key);
  if (existing) {
    if (now - existing.lastSeen <= DEDUPE_WINDOW_MS) {
      existing.count = Math.min(MAX_COUNT, existing.count + 1);
      existing.lastSeen = now;
      existing.online = isOnline();
      changed.add(key);
      schedule();
      return;
    }
    events.delete(key);
    changed.delete(key);
  }
  if (events.size >= MAX_MONITOR_EVENTS) {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [candidate, event] of events) {
      if (event.lastSeen < oldest) {
        oldest = event.lastSeen;
        oldestKey = candidate;
      }
    }
    if (oldestKey !== null) {
      events.delete(oldestKey);
      changed.delete(oldestKey);
    }
  }
  events.set(key, {
    release,
    build,
    role,
    category,
    code,
    kind,
    count: 1,
    firstSeen: now,
    lastSeen: now,
    online: isOnline()
  });
  changed.add(key);
  schedule();
}

function flush(): void {
  const target = sink;
  if (!target || !changed.size) return;
  const batch: MonitorEvent[] = [];
  for (const key of changed) {
    const event = events.get(key);
    if (event) batch.push({ ...event });
  }
  changed.clear();
  if (!batch.length) return;
  try {
    target(batch);
  } catch {
    // A broken receiver is counted and dropped; it can never reach the app.
    sinkFailures += 1;
  }
}

/* ---------------- public API ---------------- */

/** Build identification shown with every event. */
export function monitorRelease(): string {
  return release;
}

/** Tests and release tooling only: an invalid value falls back to "dev". */
export function setMonitorRelease(value: string): void {
  try {
    release = RELEASE_PATTERN.test(value) ? value.toLowerCase() : 'dev';
  } catch {
    release = 'dev';
  }
}

/** Which workspace and build the next events describe. */
export function setMonitorContext(next: { role?: MonitorRole; build?: MonitorBuild }): void {
  try {
    if (next.role === 'coach' || next.role === 'client' || next.role === 'unknown') role = next.role;
    if (next.build === 'cloud' || next.build === 'demo') build = next.build;
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Records a failure described by machine values only. */
export function reportFailure(input: { category: MonitorCategory; code?: unknown; kind?: unknown }): void {
  try {
    const category = CATEGORIES.some((known) => known === input.category) ? input.category : 'unknown';
    record(category, cleanCode(input.code), cleanKind(input.kind ?? 'Unknown'));
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** HTTP failures keep their status and lose the request and response bodies. */
export function reportHttpFailure(category: MonitorCategory, status: number, kind: string = 'Unknown'): void {
  try {
    const code = Number.isInteger(status) && status > 0 && status < 600 ? `http-${status}` : 'unknown';
    record(CATEGORIES.some((known) => known === category) ? category : 'unknown', code, cleanKind(kind));
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Records a thrown value: its class and machine code, never its message. */
export function reportError(error: unknown, category: MonitorCategory = 'unknown'): void {
  try {
    record(
      isNetworkFailure(error) ? 'network' : CATEGORIES.some((known) => known === category) ? category : 'unknown',
      errorCode(error),
      errorKind(error)
    );
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Sign-in, invitation and recovery failures, classified without their text. */
export function reportAuthFailure(message: unknown): void {
  try {
    const text = typeof message === 'string' ? message : '';
    const code: AuthFailureCode = /invalid login credentials/i.test(text)
      ? 'invalid-credentials'
      : /email not confirmed/i.test(text)
        ? 'email-not-confirmed'
        : NETWORK_TEXT.test(text)
          ? 'network'
          : 'other';
    record(code === 'network' ? 'network' : 'auth', code, 'AuthError');
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Connection changes, recorded as network events without any request details. */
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
 * Optional receiver-install for an owner-approved, https-only endpoint.
 * Rejects anything that is not https so failure data can never travel unencrypted.
 */
export function enableEndpointSink(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    const endpoint = parsed.toString();
    setMonitorSink((batch) => {
      void fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: MONITOR_VERSION, events: batch }),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        keepalive: true
      }).catch(() => undefined);
    });
    return true;
  } catch {
    return false;
  }
}

/** A copy of the current events, newest first. */
export function monitorSnapshot(): MonitorEvent[] {
  return [...events.values()].map((event) => ({ ...event })).sort((a, b) => b.lastSeen - a.lastSeen);
}

/** How many times a receiver threw. A receiver failure never reaches the app. */
export function monitorSinkFailures(): number {
  return sinkFailures;
}

/** Flushes pending events now; safe to call from a page-hide handler. */
export function flushMonitorEvents(): void {
  try {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    flush();
  } catch {
    /* monitoring never interrupts the app */
  }
}

/** Clears events, receiver and context. Tests and diagnostics only. */
export function resetMonitor(): void {
  try {
    events.clear();
    changed.clear();
    sink = null;
    sinkFailures = 0;
    build = 'demo';
    role = 'unknown';
    release = defaultRelease();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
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
