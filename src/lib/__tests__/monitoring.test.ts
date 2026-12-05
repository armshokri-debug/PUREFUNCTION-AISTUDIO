import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELIVERY_FAILURE_LIMIT,
  DELIVERY_INTERVAL_MS,
  DELIVERY_LIMIT_PER_WINDOW,
  MAX_MONITOR_COUNT,
  MAX_MONITOR_RECORDS,
  MONITOR_CODES,
  MONITOR_VERSION,
  enableEndpointSink,
  flushMonitorEvents,
  installGlobalErrorMonitoring,
  isMonitorCode,
  monitorCodeFromHttp,
  monitorCodeFromSql,
  monitorDeliveryState,
  monitorRelease,
  monitorSnapshot,
  reportAuthFailure,
  reportError,
  reportFailure,
  reportHttpFailure,
  reportNetworkChange,
  resetMonitor,
  setMonitorContext,
  setMonitorRelease,
  setMonitorSink,
  type MonitorDelivery
} from '../monitoring';

/** No event field may ever carry user data; this is the privacy gate. */
const FORBIDDEN: readonly string[] = [
  'alex@example.com',
  'coach.a@qa.invalid',
  'eyJhbGciOi',
  'reset-token',
  'DragPass123',
  'hip internal rotation',
  'left AIC',
  'Client A',
  'RPE 9',
  '100 kg'
];

function collect(): { deliveries: MonitorDelivery[][] } {
  const deliveries: MonitorDelivery[][] = [];
  setMonitorSink((batch) => {
    deliveries.push(batch.map((event) => ({ ...event })));
  });
  return { deliveries };
}

function withinList(...codes: readonly string[]): readonly string[] {
  return codes;
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => resetMonitor());

describe('closed code allowlist', () => {
  it('keeps only recognised SQL and HTTP machine codes', () => {
    collect();
    reportFailure({ category: 'sync', code: monitorCodeFromSql('42501') });
    reportFailure({ category: 'save', code: monitorCodeFromSql('23505') });
    reportHttpFailure('auth', 503);
    reportHttpFailure('auth', 418);
    reportHttpFailure('auth', 200);
    flushMonitorEvents();
    const codes = monitorSnapshot()
      .map((record) => record.code)
      .sort();
    expect(codes).toEqual(['23505', '42501', 'http-4xx', 'http-503', 'unknown']);
  });

  it('drops every value that is not an allowlisted code', () => {
    collect();
    for (const raw of withinList('alex@example.com', 'eyJhbGciOiJIUzI1NiJ9', 'XX000', '42501 ', 'pgrst000')) {
      reportFailure({ category: 'sync', code: raw });
    }
    reportFailure({ category: 'sync', code: '42501' });
    flushMonitorEvents();
    const snapshot = monitorSnapshot();
    expect(snapshot.map((record) => record.code).sort()).toEqual(['42501', 'unknown']);
    expect(snapshot.every((record) => isMonitorCode(record.code))).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('@');
    expect(JSON.stringify(snapshot)).not.toContain('eyJhbGciOi');
  });

  it('maps SQL and HTTP values through their own allowlists', () => {
    expect(monitorCodeFromSql('42501')).toBe('42501');
    expect(monitorCodeFromSql('PGRST001')).toBe('PGRST001');
    expect(monitorCodeFromSql('alex@example.com')).toBe('unknown');
    expect(monitorCodeFromSql(42501)).toBe('unknown');
    expect(monitorCodeFromSql(null)).toBe('unknown');
    expect(monitorCodeFromHttp(503)).toBe('http-503');
    expect(monitorCodeFromHttp('500')).toBe('http-500');
    expect(monitorCodeFromHttp(418)).toBe('http-4xx');
    expect(monitorCodeFromHttp(599)).toBe('http-5xx');
    expect(monitorCodeFromHttp(204)).toBe('unknown');
    expect(monitorCodeFromHttp(302)).toBe('unknown');
    expect(monitorCodeFromHttp('nope')).toBe('unknown');
  });

  it('holds every allowed code and no other value', () => {
    expect(MONITOR_CODES.length).toBeGreaterThan(30);
    expect(MONITOR_CODES.every((code) => isMonitorCode(code))).toBe(true);
    expect(isMonitorCode('unknown')).toBe(true);
    expect(isMonitorCode('alex@example.com')).toBe(false);
    expect(isMonitorCode(42)).toBe(false);
  });
});

describe('release identification', () => {
  it('accepts a short or full commit hash and the literal dev', () => {
    expect(/^(?:[0-9a-f]{7,40}|dev)$/.test(monitorRelease())).toBe(true);
    setMonitorRelease('ABC1234');
    expect(monitorRelease()).toBe('abc1234');
    setMonitorRelease('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    expect(monitorRelease()).toBe('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    setMonitorRelease('dev');
    expect(monitorRelease()).toBe('dev');
  });

  it('replaces anything that is not a commit hash', () => {
    for (const value of withinList('main', 'v1.2.3', 'abc123', 'deadbeef-1', 'team@example.com', '0'.repeat(41))) {
      setMonitorRelease(value);
      expect(monitorRelease()).toBe('dev');
    }
    setMonitorRelease(42);
    expect(monitorRelease()).toBe('dev');
    setMonitorRelease(null);
    expect(monitorRelease()).toBe('dev');
  });

  it('stamps the release on every record', () => {
    setMonitorRelease('abcdef1');
    reportFailure({ category: 'sync', code: '42501' });
    expect(monitorSnapshot()[0].release).toBe('abcdef1');
  });
});

describe('counts and duplicate prevention', () => {
  it('counts repeats once and delivers exact deltas', () => {
    const { deliveries } = collect();
    reportFailure({ category: 'save', code: 'write-failed' });
    reportFailure({ category: 'save', code: 'write-failed' });
    flushMonitorEvents();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toHaveLength(1);
    expect(deliveries[0][0]).toMatchObject({ count: 2, total: 2 });

    reportFailure({ category: 'save', code: 'write-failed' });
    flushMonitorEvents();
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1][0]).toMatchObject({ count: 1, total: 3 });

    flushMonitorEvents();
    expect(deliveries).toHaveLength(2);

    const snapshot = monitorSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].count).toBe(3);
    const delivered = deliveries.flat().reduce((sum, event) => sum + event.count, 0);
    expect(delivered).toBe(snapshot[0].count);
  });

  it('keeps different failures apart and never merges roles', () => {
    collect();
    reportFailure({ category: 'sync', code: '40001' });
    reportFailure({ category: 'save', code: '42501' });
    reportFailure({ category: 'sync', code: '40001' });
    const snapshot = monitorSnapshot();
    expect(snapshot).toHaveLength(2);
    expect(snapshot.map((record) => `${record.category}:${record.code}`).sort()).toEqual([
      'save:42501',
      'sync:40001'
    ]);
  });

  it('bounds memory and never inflates a count past the cap', () => {
    collect();
    for (const code of MONITOR_CODES) reportFailure({ category: 'unknown', code });
    expect(monitorSnapshot()).toHaveLength(MAX_MONITOR_RECORDS);
    for (let index = 0; index < MAX_MONITOR_COUNT * 2; index += 1) {
      reportFailure({ category: 'storage', code: 'write-failed' });
    }
    const storage = monitorSnapshot().find((record) => record.code === 'write-failed');
    expect(storage?.count).toBe(MAX_MONITOR_COUNT);
  });

  it('keeps totals exact through a high-frequency sweep', () => {
    const { deliveries } = collect();
    const codes = withinList('42501', '23505', 'write-failed', 'read-failed', 'offline', 'network', 'http-4xx', 'http-503', 'other', 'profile-missing', 'unknown');
    const repeats = 300;
    for (let index = 0; index < codes.length * repeats; index += 1) {
      reportFailure({ category: 'save', code: codes[index % codes.length] });
    }
    flushMonitorEvents();
    const snapshot = monitorSnapshot();
    expect(snapshot).toHaveLength(codes.length);
    expect(snapshot.every((record) => record.count === repeats)).toBe(true);
    const delivered = deliveries.flat().reduce((sum, event) => sum + event.count, 0);
    expect(delivered).toBe(codes.length * repeats);
    expect(deliveries).toHaveLength(1);
  });
});

describe('bounded delivery', () => {
  it('never delivers per event and coalesces a burst', () => {
    const { deliveries } = collect();
    for (let index = 0; index < 100; index += 1) {
      reportFailure({ category: 'sync', code: '42501' });
    }
    expect(deliveries).toHaveLength(0);
    flushMonitorEvents();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0][0].count).toBe(100);
  });

  it('caps scheduled deliveries inside one minute', () => {
    vi.useFakeTimers();
    const { deliveries } = collect();
    for (let step = 0; step < 30; step += 1) {
      reportFailure({ category: 'network', code: 'offline' });
      vi.advanceTimersByTime(DELIVERY_INTERVAL_MS);
    }
    expect(deliveries).toHaveLength(DELIVERY_LIMIT_PER_WINDOW);
    expect(monitorDeliveryState().skipped).toBe(30 - DELIVERY_LIMIT_PER_WINDOW);
    expect(monitorDeliveryState().attempts).toBe(DELIVERY_LIMIT_PER_WINDOW);
  });

  it('keeps events in memory without a receiver', () => {
    reportFailure({ category: 'storage', code: 'quota' });
    flushMonitorEvents();
    expect(monitorSnapshot()).toHaveLength(1);
    expect(monitorDeliveryState().attempts).toBe(0);
  });

  it('accepts only an https receiver', () => {
    expect(enableEndpointSink('http://example.test/events')).toBe(false);
    expect(enableEndpointSink('not a url')).toBe(false);
    expect(enableEndpointSink('https://example.test/events')).toBe(true);
    setMonitorSink(null);
  });
});

describe('receiver failures never become a retry storm', () => {
  it('pauses after consecutive rejected requests', async () => {
    const original: typeof fetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = () => {
      calls += 1;
      return Promise.reject(new Error('offline'));
    };
    try {
      expect(enableEndpointSink('https://example.test/events')).toBe(true);
      for (let index = 0; index < 6; index += 1) {
        reportFailure({ category: 'save', code: 'write-failed' });
        flushMonitorEvents();
        await Promise.resolve();
        await Promise.resolve();
      }
      const state = monitorDeliveryState();
      expect(calls).toBe(DELIVERY_FAILURE_LIMIT);
      expect(state.attempts).toBe(DELIVERY_FAILURE_LIMIT);
      expect(state.failures).toBe(DELIVERY_FAILURE_LIMIT);
      expect(state.paused).toBe(true);
      expect(state.skipped).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('treats a non-2xx answer as a failure and stops retrying', async () => {
    const original: typeof fetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = () => {
      calls += 1;
      return Promise.resolve(new Response('nope', { status: 503 }));
    };
    try {
      enableEndpointSink('https://example.test/events');
      for (let index = 0; index < 5; index += 1) {
        reportFailure({ category: 'sync', code: '40001' });
        flushMonitorEvents();
        await Promise.resolve();
        await Promise.resolve();
      }
      expect(calls).toBe(DELIVERY_FAILURE_LIMIT);
      expect(monitorDeliveryState().paused).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('reports one success without pausing', async () => {
    const original: typeof fetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = () => {
      calls += 1;
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    try {
      enableEndpointSink('https://example.test/events');
      reportFailure({ category: 'sync', code: '40001' });
      flushMonitorEvents();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(1);
      expect(monitorDeliveryState()).toMatchObject({ attempts: 1, failures: 0, paused: false });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('counts a throwing receiver and keeps the events', () => {
    setMonitorSink(() => {
      throw new Error('receiver exploded');
    });
    expect(() => {
      reportFailure({ category: 'save', code: 'write-failed' });
      flushMonitorEvents();
    }).not.toThrow();
    expect(monitorDeliveryState().failures).toBe(1);
    expect(monitorSnapshot()[0].count).toBe(1);
  });

  it('sends nothing by default', () => {
    const original: typeof fetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      return original(input, init);
    };
    try {
      reportError(new Error('Failed to fetch'), 'network');
      flushMonitorEvents();
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('workspace isolation', () => {
  it('delivers the previous workspace and clears it before switching role', () => {
    setMonitorContext({ role: 'coach', build: 'cloud' });
    const { deliveries } = collect();
    reportFailure({ category: 'sync', code: '42501' });
    flushMonitorEvents();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0][0]).toMatchObject({ role: 'coach', build: 'cloud' });

    setMonitorContext({ role: 'client', build: 'cloud' });
    expect(deliveries).toHaveLength(1);
    expect(monitorSnapshot()).toHaveLength(0);

    reportFailure({ category: 'sync', code: '42501' });
    flushMonitorEvents();
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1][0].role).toBe('client');
    expect(deliveries[1][0].count).toBe(1);
  });

  it('never aggregates the same failure across roles', () => {
    setMonitorContext({ role: 'coach' });
    reportFailure({ category: 'sync', code: '42501' });
    setMonitorContext({ role: 'client' });
    reportFailure({ category: 'sync', code: '42501' });
    const snapshot = monitorSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({ role: 'client', count: 1 });
    expect(JSON.stringify(snapshot)).not.toContain('coach');
  });

  it('clears a signed-out workspace without carrying it over', () => {
    setMonitorContext({ role: 'coach' });
    const { deliveries } = collect();
    reportFailure({ category: 'sync', code: '42501' });
    setMonitorContext({ role: 'unknown' });
    expect(deliveries).toHaveLength(1);
    expect(monitorSnapshot()).toHaveLength(0);

    reportNetworkChange(false);
    const snapshot = monitorSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({ role: 'unknown', category: 'network', code: 'offline' });
  });

  it('delivers and clears on a build change only', () => {
    setMonitorContext({ role: 'coach', build: 'cloud' });
    const { deliveries } = collect();
    reportFailure({ category: 'sync', code: '42501' });
    setMonitorContext({ build: 'demo' });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0][0].build).toBe('cloud');
    expect(monitorSnapshot()).toHaveLength(0);
    reportFailure({ category: 'sync', code: '42501' });
    expect(monitorSnapshot()[0].build).toBe('demo');
  });
});

describe('privacy: adversarial inputs', () => {
  it('cannot retain an email, token, note or workout value', () => {
    const { deliveries } = collect();
    reportError(
      new Error(
        'Failed to save Client A (alex@example.com) hip internal rotation left AIC RPE 9 100 kg token eyJhbGciOi reset-token'
      ),
      'save'
    );
    reportError(
      { code: 'alex@example.com', status: 418, message: 'coach.a@qa.invalid DragPass123' },
      'sync'
    );
    reportAuthFailure('DragPass123 rejected for alex@example.com');
    setMonitorRelease('team@example.com');
    reportFailure({ category: 'save', code: 'eyJhbGciOiJIUzI1NiJ9', kind: 'FancyError' });
    reportFailure({ category: 'unknown', code: 'left AIC', kind: 'Client A' });
    flushMonitorEvents();

    const text = JSON.stringify(monitorSnapshot()) + JSON.stringify(deliveries);
    for (const secret of FORBIDDEN) expect(text).not.toContain(secret);
    expect(text).not.toContain('@');
    expect(text).not.toContain(' ');
    expect(monitorSnapshot().every((record) => isMonitorCode(record.code))).toBe(true);
  });

  it('holds the allowlisted fields only', () => {
    collect();
    reportFailure({ category: 'save', code: 'write-failed' });
    flushMonitorEvents();
    expect(Object.keys(monitorSnapshot()[0]).sort()).toEqual([
      'build',
      'category',
      'code',
      'count',
      'firstSeen',
      'kind',
      'lastSeen',
      'online',
      'release',
      'role'
    ]);
  });

  it('classifies thrown values without their text', () => {
    collect();
    reportError(new TypeError('Failed to fetch alex@example.com'), 'save');
    reportError({ name: 'AuthError', message: 'Invalid login credentials for coach.a@qa.invalid' }, 'auth');
    reportError(Object.assign(new Error('boom'), { code: '42501' }), 'sync');
    reportError(Object.assign(new Error('boom'), { name: 'FancyError', code: 'alex@example.com' }), 'sync');
    reportError('plain text with alex@example.com', 'save');
    reportError(null, 'sync');
    reportError(undefined, 'unknown');
    const snapshot = monitorSnapshot();
    expect(snapshot.every((record) => isMonitorCode(record.code))).toBe(true);
    expect(snapshot.some((record) => record.category === 'network')).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('alex@example.com');
    expect(JSON.stringify(snapshot)).not.toContain('plain text');
  });

  it('classifies sign-in failures without their text', () => {
    reportAuthFailure('Invalid login credentials');
    reportAuthFailure('Email not confirmed');
    reportAuthFailure('Failed to fetch');
    reportAuthFailure('Something else entirely for coach.a@qa.invalid');
    const snapshot = monitorSnapshot();
    expect(snapshot.map((record) => `${record.category}:${record.code}`).sort()).toEqual([
      'auth:email-not-confirmed',
      'auth:invalid-credentials',
      'auth:other',
      'network:network'
    ]);
    expect(snapshot.every((record) => record.kind === 'AuthError')).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('@');
  });

  it('records connection changes and HTTP statuses as machine values', () => {
    reportHttpFailure('unknown', 500);
    reportHttpFailure('auth', 429, 'AuthError');
    reportHttpFailure('auth', 99999);
    reportNetworkChange(false);
    reportNetworkChange(true);
    const snapshot = monitorSnapshot();
    expect(snapshot.map((record) => record.code).sort()).toEqual([
      'http-429',
      'http-500',
      'offline',
      'online',
      'unknown'
    ]);
    expect(monitorDeliveryState().failures).toBe(0);
    expect(MONITOR_VERSION).toBe(2);
  });
});

describe('stress', () => {
  it('absorbs a very high frequency of identical failures', () => {
    const { deliveries } = collect();
    for (let index = 0; index < 20000; index += 1) {
      reportError(new Error('Failed to fetch'), 'network');
    }
    flushMonitorEvents();
    const snapshot = monitorSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].count).toBe(MAX_MONITOR_COUNT);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0][0].count).toBe(MAX_MONITOR_COUNT);
  });

  it('installs once and disposes safely without a browser document', () => {
    const dispose = installGlobalErrorMonitoring();
    expect(typeof dispose).toBe('function');
    expect(() => dispose()).not.toThrow();
    expect(installGlobalErrorMonitoring()).toBeTypeOf('function');
  });
});
