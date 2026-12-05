import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_MONITOR_EVENTS,
  MONITOR_VERSION,
  enableEndpointSink,
  flushMonitorEvents,
  installGlobalErrorMonitoring,
  monitorRelease,
  monitorSinkFailures,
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
  type MonitorEvent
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

function serialized(): string {
  return JSON.stringify(monitorSnapshot());
}

function collect(): { batches: MonitorEvent[][]; sink: (events: readonly MonitorEvent[]) => void } {
  const batches: MonitorEvent[][] = [];
  const sink = (events: readonly MonitorEvent[]) => {
    batches.push(events.map((event) => ({ ...event })));
  };
  setMonitorSink(sink);
  return { batches, sink };
}

beforeEach(() => resetMonitor());

describe('duplicate prevention and bounded memory', () => {
  it('records one event for a repeated failure and counts it', () => {
    const { batches } = collect();
    for (let index = 0; index < 3; index += 1) reportError(new TypeError('Failed to fetch'), 'sync');
    flushMonitorEvents();
    const events = monitorSnapshot();
    expect(events).toHaveLength(1);
    expect(events[0].count).toBe(3);
    expect(events[0].category).toBe('network');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(1);
    expect(batches[0][0].count).toBe(3);
  });

  it('keeps different failures apart', () => {
    collect();
    reportFailure({ category: 'sync', code: '40001', kind: 'Error' });
    reportFailure({ category: 'save', code: '42501', kind: 'Error' });
    reportFailure({ category: 'sync', code: '40001', kind: 'Error' });
    const events = monitorSnapshot();
    expect(events).toHaveLength(2);
    expect(events.map((event) => `${event.category}:${event.code}`).sort()).toEqual([
      'save:42501',
      'sync:40001'
    ]);
  });

  it('drops the oldest failure past the memory limit', () => {
    collect();
    for (let index = 0; index < MAX_MONITOR_EVENTS + 15; index += 1) {
      reportFailure({ category: 'unknown', code: `code-${index}` });
    }
    const events = monitorSnapshot();
    expect(events).toHaveLength(MAX_MONITOR_EVENTS);
    expect(events.some((event) => event.code === `code-${MAX_MONITOR_EVENTS + 14}`)).toBe(true);
    expect(events.some((event) => event.code === 'code-0')).toBe(false);
  });

  it('stops growing a single count at the recorded maximum', () => {
    collect();
    for (let index = 0; index < 1200; index += 1) reportFailure({ category: 'storage', code: 'write-failed' });
    const [event] = monitorSnapshot();
    expect(event.count).toBeLessThanOrEqual(999);
  });
});

describe('privacy: machine values only', () => {
  it('never stores an email, token, note or workout value from a thrown error', () => {
    collect();
    reportError(
      new Error(
        'Failed to save Client A (alex@example.com) hip internal rotation left AIC RPE 9 100 kg token eyJhbGciOi reset-token'
      ),
      'save'
    );
    reportError(new Error('DragPass123 was not accepted, coach.a@qa.invalid'), 'auth');
    reportError({ code: 'alex@example.com', message: 'coach.a@qa.invalid' }, 'sync');
    flushMonitorEvents();
    const text = serialized();
    for (const secret of FORBIDDEN) expect(text).not.toContain(secret);
    expect(text).not.toContain('@');
    expect(text).not.toContain(' ');
  });

  it('only holds the allowlisted fields', () => {
    collect();
    reportError(new TypeError('dial ECONNRESET'), 'sync');
    const [event] = monitorSnapshot();
    expect(Object.keys(event).sort()).toEqual([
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

  it('keeps only machine codes and known error classes', () => {
    collect();
    reportError({ code: 'alex@example.com' }, 'sync');
    reportError({ code: '42501' }, 'save');
    reportError({ status: 503 }, 'auth');
    reportError({ status: 0 }, 'auth');
    reportError(Object.assign(new Error('x'), { name: 'FancyError' }), 'save');
    const events = monitorSnapshot();
    expect(events.map((event) => event.code).sort()).toEqual([
      '42501',
      'http-0',
      'http-503',
      'unknown',
      'unknown'
    ]);
    expect(events.every((event) => event.code.length <= 32)).toBe(true);
    expect(events.every((event) => !event.code.includes('@'))).toBe(true);
    expect(events.filter((event) => event.kind === 'FancyError')).toHaveLength(0);
  });

  it('survives values that are not errors', () => {
    collect();
    expect(() => {
      reportError('plain text with alex@example.com', 'save');
      reportError(null, 'sync');
      reportError(undefined, 'unknown');
      reportError(42, 'storage');
      reportError({ message: 'Failed to fetch' }, 'sync');
    }).not.toThrow();
    expect(monitorSnapshot().length).toBeGreaterThan(0);
    expect(serialized()).not.toContain('alex@example.com');
    expect(serialized()).not.toContain('plain text');
  });
});

describe('release identification and categorisation', () => {
  it('records a short release stamp and rejects anything else', () => {
    expect(/^(?:[0-9a-z]{7}|[0-9a-z._-]{1,40})$/i.test(monitorRelease())).toBe(true);
    setMonitorRelease('ABC1234');
    expect(monitorRelease()).toBe('abc1234');
    reportFailure({ category: 'sync', code: 'abc' });
    expect(monitorSnapshot()[0].release).toBe('abc1234');
    setMonitorRelease('team@example.com');
    expect(monitorRelease()).toBe('dev');
  });

  it('records the workspace and build in force at the time', () => {
    setMonitorContext({ role: 'coach', build: 'cloud' });
    reportFailure({ category: 'sync', code: 'one' });
    setMonitorContext({ role: 'client', build: 'demo' });
    reportFailure({ category: 'save', code: 'two' });
    const events = monitorSnapshot();
    expect(events.find((event) => event.code === 'one')).toMatchObject({ role: 'coach', build: 'cloud' });
    expect(events.find((event) => event.code === 'two')).toMatchObject({ role: 'client', build: 'demo' });
  });

  it('classifies sign-in failures without their text', () => {
    reportAuthFailure('Invalid login credentials');
    reportAuthFailure('Email not confirmed');
    reportAuthFailure('Failed to fetch');
    reportAuthFailure('Something else entirely');
    const events = monitorSnapshot();
    expect(events.map((event) => `${event.category}:${event.code}`).sort()).toEqual([
      'auth:email-not-confirmed',
      'auth:invalid-credentials',
      'auth:other',
      'network:network'
    ]);
    expect(events.every((event) => event.kind === 'AuthError')).toBe(true);
  });

  it('records HTTP statuses and connection changes', () => {
    reportHttpFailure('unknown', 500);
    reportHttpFailure('auth', 429, 'AuthError');
    reportHttpFailure('auth', 99999);
    reportNetworkChange(false);
    reportNetworkChange(true);
    const events = monitorSnapshot();
    expect(events.map((event) => event.code).sort()).toEqual([
      'http-429',
      'http-500',
      'offline',
      'online',
      'unknown'
    ]);
    expect(monitorSinkFailures()).toBe(0);
  });
});

describe('monitoring never interrupts the application', () => {
  it('counts a throwing receiver and keeps the events', () => {
    setMonitorSink(() => {
      throw new Error('receiver exploded');
    });
    expect(() => {
      reportFailure({ category: 'save', code: 'one' });
      flushMonitorEvents();
      reportFailure({ category: 'save', code: 'one' });
      flushMonitorEvents();
    }).not.toThrow();
    expect(monitorSinkFailures()).toBe(2);
    expect(monitorSnapshot()[0]).toMatchObject({ code: 'one', count: 2 });
  });

  it('keeps events in memory when no receiver is installed', () => {
    reportFailure({ category: 'storage', code: 'quota' });
    expect(() => flushMonitorEvents()).not.toThrow();
    expect(monitorSnapshot()).toHaveLength(1);
    expect(monitorSinkFailures()).toBe(0);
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

  it('accepts only an https receiver', () => {
    expect(enableEndpointSink('http://example.test/events')).toBe(false);
    expect(enableEndpointSink('not a url')).toBe(false);
    expect(monitorSnapshot()).toHaveLength(0);
    expect(enableEndpointSink('https://example.test/events')).toBe(true);
    reportFailure({ category: 'sync', code: 'one' });
    expect(monitorSnapshot()).toHaveLength(1);
    // Stop delivery before the scheduled flush so no test ever calls the network.
    setMonitorSink(null);
    flushMonitorEvents();
  });

  it('installs once and disposes safely without a browser document', () => {
    const dispose = installGlobalErrorMonitoring();
    expect(typeof dispose).toBe('function');
    expect(() => dispose()).not.toThrow();
    expect(MONITOR_VERSION).toBe(1);
  });
});
