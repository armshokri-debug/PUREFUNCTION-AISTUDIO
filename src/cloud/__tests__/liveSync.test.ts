import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  liveRefreshAllowed,
  liveRefreshDecision,
  liveSignalProblem,
  readLiveChange,
  refreshTarget,
  startLiveSync
} from '../liveSync';

const signal = (extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ table: 'workouts', operation: 'UPDATE', client_id: 'c1', ...extra });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function fake(input: { state?: string; states?: string[]; session?: boolean } = {}) {
  const topics: string[] = [];
  const removed: unknown[] = [];
  let handler: ((message: { payload?: unknown }) => void) | null = null;
  let listener: ((value: string) => void) | null = null;
  let attempt = 0;
  const client = {
    auth: {
      getSession: async () => ({ data: { session: input.session === false ? null : { access_token: 'token' } } })
    },
    realtime: { setAuth: async () => undefined },
    channel: (topic: string) => {
      topics.push(topic);
      const index = attempt++;
      const channel = {
        on(_kind: string, _config: { event: string }, next: (message: { payload?: unknown }) => void) {
          handler = next;
          return channel;
        },
        subscribe(state: (value: string) => void) {
          listener = state;
          const value = input.states?.[index] ?? input.state ?? 'SUBSCRIBED';
          if (value !== 'never') queueMicrotask(() => state(value));
          return channel;
        }
      };
      return channel;
    },
    removeChannel: async (value: unknown) => {
      removed.push(value);
    }
  };
  return {
    client: client as unknown as SupabaseClient,
    topics,
    removed,
    fire: (payload: unknown) => handler?.({ payload }),
    emitState: (value: string) => listener?.(value)
  };
}

describe('live sync', () => {
  it('sends identifier-only signals and refuses any row content', () => {
    expect(readLiveChange(signal())).toEqual({ table: 'workouts', operation: 'UPDATE', clientId: 'c1' });
    expect(liveSignalProblem(signal())).toBeNull();
    for (const table of ['clients', 'workouts', 'coach_messages', 'referrals'])
      expect(readLiveChange(signal({ table }))?.table).toBe(table);
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'])
      expect(readLiveChange(signal({ operation }))?.operation).toBe(operation);
    const refused: unknown[] = [
      null,
      undefined,
      'signal',
      {},
      signal({ table: 'profiles' }),
      signal({ table: 'realtime.messages' }),
      signal({ operation: 'TRUNCATE' }),
      signal({ client_id: 42 }),
      signal({ client_id: '' })
    ];
    for (const value of refused) {
      expect(readLiveChange(value)).toBeNull();
      expect(liveSignalProblem(value)).toEqual(expect.any(String));
    }
    expect(liveSignalProblem(signal({ record: { data: { notes: 'x' } } }))).toBe('A live signal may not carry row content.');
    expect(liveSignalProblem(signal({ old_record: {} }))).toBe('A live signal may not carry row content.');
  });
  it('discards the generated Supabase broadcast ID and still rejects extra data', () => {
    const id = '5b76d28b-4fa5-4709-b455-910234582ec6';
    expect(readLiveChange(signal({ id }))).toEqual({ table: 'workouts', operation: 'UPDATE', clientId: 'c1' });
    expect(readLiveChange(signal({ id: 'row-content' }))).toBeNull();
    expect(readLiveChange(signal({ id, data: {} }))).toBeNull();
  });
  it('joins the private topic and reports each identifier signal once', async () => {
    const stream = fake();
    const seen: string[] = [];
    const live = startLiveSync({ client: stream.client, userId: 'u1', onChange: (change) => seen.push(change.clientId) });
    await settle();
    expect(stream.topics).toEqual(['user:u1']);
    stream.fire(signal());
    stream.fire(signal({ client_id: 'c2', table: 'coach_messages', operation: 'INSERT' }));
    stream.fire(signal({ record: { data: { marker: 'secret' } } }));
    stream.fire({ hello: 'world' });
    expect(seen).toEqual(['c1', 'c2']);
    live.stop();
    stream.fire(signal());
    expect(seen).toEqual(['c1', 'c2']);
    expect(stream.removed).toHaveLength(1);
    live.stop();
    expect(stream.removed).toHaveLength(1);
  });
  it('leaves the workspace untouched when the channel is refused, unavailable or absent', async () => {
    const refused = fake({ state: 'CHANNEL_ERROR' });
    const seen: string[] = [];
    const live = startLiveSync({ client: refused.client, userId: 'u1', onChange: (change) => seen.push(change.clientId) });
    await settle();
    refused.fire(signal());
    expect(seen).toEqual([]);
    expect(refused.removed).toHaveLength(1);
    live.stop();

    const silent = fake({ state: 'never' });
    startLiveSync({ client: silent.client, userId: 'u1', onChange: () => undefined, timeoutMs: 5 }).stop();

    const anonymous = fake({ session: false });
    startLiveSync({ client: anonymous.client, userId: 'u1', onChange: () => undefined });
    await settle();
    expect(anonymous.topics).toEqual([]);
    expect(anonymous.removed).toEqual([]);
  });
  it('retries after an initial channel refusal and refreshes on subscribe recovery', async () => {
    const stream = fake({ states: ['CHANNEL_ERROR', 'SUBSCRIBED'] });
    const seen: string[] = [];
    let reconnects = 0;
    const live = startLiveSync({
      client: stream.client,
      userId: 'u1',
      retryDelayMs: 10,
      onChange: (change) => seen.push(change.clientId),
      onReconnect: () => { reconnects += 1; }
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stream.topics).toEqual(['user:u1', 'user:u1']);
    expect(stream.removed).toHaveLength(1);
    expect(reconnects).toBe(1);
    stream.fire(signal({ table: 'coach_client_assignments', operation: 'UPDATE', client_id: 'shared-1' }));
    expect(seen).toEqual(['shared-1']);
    live.stop();
  });
  it('reconnects after a post-subscribe channel drop and cancels retries on stop', async () => {
    const stream = fake({ states: ['SUBSCRIBED', 'SUBSCRIBED'] });
    const seen: string[] = [];
    let reconnects = 0;
    const live = startLiveSync({
      client: stream.client,
      userId: 'u1',
      retryDelayMs: 10,
      onChange: (change) => seen.push(change.clientId),
      onReconnect: () => { reconnects += 1; }
    });
    await settle();
    expect(reconnects).toBe(0);
    stream.emitState('CLOSED');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stream.topics).toEqual(['user:u1', 'user:u1']);
    expect(reconnects).toBe(1);
    stream.fire(signal({ client_id: 'c9' }));
    expect(seen).toEqual(['c9']);
    live.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stream.topics).toEqual(['user:u1', 'user:u1']);
  });
  it('wakes a pending reconnect immediately when the browser comes back online without duplicate subscriptions', async () => {
    const stream = fake({ states: ['CHANNEL_ERROR', 'SUBSCRIBED'] });
    const listeners = new Map<string, Set<() => void>>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      }
    };
    let reconnects = 0;
    try {
      const live = startLiveSync({
        client: stream.client,
        userId: 'u1',
        retryDelayMs: 5000,
        onChange: () => undefined,
        onReconnect: () => { reconnects += 1; }
      });
      await settle();
      expect(stream.topics).toEqual(['user:u1']);
      for (const fn of listeners.get('online') ?? []) fn();
      await settle();
      expect(stream.topics).toEqual(['user:u1', 'user:u1']);
      expect(reconnects).toBe(1);
      live.stop();
      expect(listeners.get('online')?.size ?? 0).toBe(0);
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });
  it('routes each signal to the right state and holds it while edits are unsaved', () => {
    expect(liveRefreshAllowed('saved')).toBe(true);
    for (const sync of ['saving', 'error', 'offline', undefined] as const) expect(liveRefreshAllowed(sync)).toBe(false);
    expect(refreshTarget({ table: 'clients', operation: 'UPDATE', clientId: 'c1' })).toBe('roster');
    expect(refreshTarget({ table: 'workouts', operation: 'DELETE', clientId: 'c1' })).toBe('roster');
    expect(refreshTarget({ table: 'coach_messages', operation: 'INSERT', clientId: 'c1' })).toBe('messages');
    expect(refreshTarget({ table: 'referrals', operation: 'UPDATE', clientId: 'c1' })).toBe('referrals');
    const workout = { table: 'workouts', operation: 'UPDATE', clientId: 'c1' };
    expect(liveRefreshDecision({ change: workout, sync: 'saved' })).toEqual({ target: 'roster', apply: true });
    expect(liveRefreshDecision({ change: workout, sync: 'saving' })).toEqual({ target: 'roster', apply: false });
    expect(liveRefreshDecision({ change: workout, sync: 'offline' })).toEqual({ target: 'roster', apply: false });
    expect(liveRefreshDecision({ change: { table: 'coach_messages', operation: 'INSERT', clientId: 'c1' }, sync: 'saved' }))
      .toEqual({ target: 'messages', apply: true });
    expect(liveRefreshDecision({ change: { table: 'referrals', operation: 'DELETE', clientId: 'c1' }, sync: 'error' }))
      .toEqual({ target: 'referrals', apply: false });
  });
});
