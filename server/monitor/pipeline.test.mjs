/*
 * End-to-end monitoring pipeline: the application recorder against the
 * self-hosted receiver, on loopback only. Nothing leaves this machine.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DELIVERY_FAILURE_LIMIT,
  MONITOR_VERSION,
  enableEndpointSink,
  flushMonitorEvents,
  monitorDeliveryState,
  monitorSnapshot,
  reportError,
  reportFailure,
  reportHttpFailure,
  resetMonitor,
  setMonitorContext,
  setMonitorSink,
  startMonitorSession
} from '../../src/lib/monitoring';
import { createMonitorReceiver } from './receiver.mjs';

const ADMIN = 'admin-token-0123456789';
const running = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, ms = 6000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error('condition not reached in time');
}

async function start(options = {}) {
  const receiver = createMonitorReceiver({ adminToken: ADMIN, ...options });
  const { url } = await receiver.listen(0, '127.0.0.1');
  running.push(receiver);
  enableEndpointSink(`${url}/events`, { allowInsecureLoopback: true });
  return { receiver, url };
}

async function adminView(url) {
  const response = await fetch(`${url}/admin/events`, { headers: { authorization: `Bearer ${ADMIN}` } });
  return response.json();
}

function event(overrides = {}) {
  return {
    release: 'abcdef1',
    build: 'cloud',
    role: 'coach',
    category: 'sync',
    code: '42501',
    kind: 'Error',
    count: 1,
    total: 1,
    firstSeen: 1000,
    lastSeen: 2000,
    online: true,
    ...overrides
  };
}

beforeEach(() => {
  resetMonitor();
  setMonitorContext({ role: 'coach', build: 'cloud' });
});

afterEach(async () => {
  setMonitorSink(null);
  resetMonitor();
  while (running.length > 0) {
    const receiver = running.pop();
    if (receiver) await receiver.close();
  }
});

describe('application to receiver', () => {
  it('delivers counted failures with the release and workspace', async () => {
    const { receiver, url } = await start();
    reportFailure({ category: 'sync', code: '42501' });
    reportFailure({ category: 'sync', code: '42501' });
    await waitFor(() => monitorDeliveryState().delivered === 2);

    const view = await adminView(url);
    expect(view.counters.accepted).toBe(1);
    expect(view.events).toHaveLength(1);
    expect(view.events[0]).toMatchObject({
      role: 'coach',
      build: 'cloud',
      category: 'sync',
      code: '42501',
      count: 2,
      total: 2
    });
    expect(/^(?:[0-9a-f]{7,40}|dev)$/.test(view.events[0].release)).toBe(true);
    expect(receiver.snapshot().counters.rejected).toBe(0);
  });

  it('keeps a coach session and a client session apart', async () => {
    const { url } = await start();
    reportFailure({ category: 'sync', code: '42501' });
    await waitFor(() => monitorDeliveryState().delivered === 1);

    startMonitorSession();
    setMonitorContext({ role: 'client' });
    reportFailure({ category: 'save', code: 'write-failed' });
    await waitFor(() => monitorDeliveryState().delivered === 2);

    const view = await adminView(url);
    expect(view.events).toHaveLength(2);
    const coach = view.events.find((item) => item.role === 'coach');
    const client = view.events.find((item) => item.role === 'client');
    expect(coach).toMatchObject({ code: '42501', count: 1 });
    expect(client).toMatchObject({ code: 'write-failed', count: 1 });
    expect(monitorSnapshot()).toHaveLength(1);
    expect(monitorSnapshot()[0].role).toBe('client');
  });

  it('records status 0 as a network failure through the pipeline', async () => {
    const { url } = await start();
    reportHttpFailure('auth', 0);
    await waitFor(() => monitorDeliveryState().delivered === 1);
    const view = await adminView(url);
    expect(view.events[0]).toMatchObject({ category: 'network', code: 'network' });
  });

  it('pauses without a retry storm when the receiver rejects the token', async () => {
    const { receiver, url } = await start({ ingestToken: 'ingest-token-0123456789' });
    for (let attempt = 0; attempt < DELIVERY_FAILURE_LIMIT; attempt += 1) {
      reportFailure({ category: 'sync', code: '42501' });
      await waitFor(() => monitorDeliveryState().attempted === attempt + 1);
      await waitFor(() => monitorDeliveryState().inFlight === false);
    }
    expect(monitorDeliveryState()).toMatchObject({
      attempted: DELIVERY_FAILURE_LIMIT,
      delivered: 0,
      failed: DELIVERY_FAILURE_LIMIT,
      paused: true
    });
    expect(receiver.snapshot().counters.rejected).toBe(DELIVERY_FAILURE_LIMIT);

    reportFailure({ category: 'sync', code: '42501' });
    flushMonitorEvents();
    await sleep(1200);
    expect(monitorDeliveryState().attempted).toBe(DELIVERY_FAILURE_LIMIT);
    expect(receiver.snapshot().counters.rejected).toBe(DELIVERY_FAILURE_LIMIT);
    expect(url).toContain('127.0.0.1');
  });

  it('survives a closed receiver without interrupting the caller', async () => {
    const { receiver, url } = await start();
    await receiver.close();
    expect(() => {
      reportFailure({ category: 'save', code: 'write-failed' });
      flushMonitorEvents();
    }).not.toThrow();
    await waitFor(() => monitorDeliveryState().failed >= 1);
    expect(monitorDeliveryState().paused).toBe(false);
    expect(url).toContain('127.0.0.1');
  });

  it('keeps a secret out of everything the receiver holds', async () => {
    const { url } = await start();
    reportError(new Error('Failed to save alex@example.com DragPass123 hip internal rotation'), 'save');
    await waitFor(() => monitorDeliveryState().delivered >= 1);
    const text = JSON.stringify(await adminView(url));
    expect(text).not.toContain('alex@example.com');
    expect(text).not.toContain('DragPass123');
    expect(text).not.toContain('hip internal rotation');
    expect(text).not.toContain('@');
  });
});

describe('receiver abuse prevention', () => {
  it('rejects extra fields and an oversized body', async () => {
    const { url } = await start();
    const extra = await fetch(`${url}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: MONITOR_VERSION, events: [{ ...event(), email: 'alex@example.com' }] })
    });
    expect(extra.status).toBe(400);
    expect((await extra.json()).error).toBe('event-unknown-field');

    let hugeStatus = 0;
    try {
      hugeStatus = (
        await fetch(`${url}/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ version: MONITOR_VERSION, events: [event()], padding: 'x'.repeat(70_000) })
        })
      ).status;
    } catch {
      // The server refuses an oversized upload and closes the socket.
      hugeStatus = 413;
    }
    expect(hugeStatus).toBe(413);
  });

  it('rate-limits a flood from one address', async () => {
    const { receiver, url } = await start({ maxRequestsPerWindow: 2 });
    for (let index = 0; index < 2; index += 1) {
      const accepted = await fetch(`${url}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: MONITOR_VERSION, events: [event()] })
      });
      expect(accepted.status).toBe(204);
    }
    const limited = await fetch(`${url}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: MONITOR_VERSION, events: [event()] })
    });
    expect(limited.status).toBe(429);
    expect(receiver.snapshot().counters.rateLimited).toBe(1);
  });

  it('refuses the administrator view without its token', async () => {
    const { url } = await start();
    const response = await fetch(`${url}/admin/events`);
    expect(response.status).toBe(401);
  });
});
