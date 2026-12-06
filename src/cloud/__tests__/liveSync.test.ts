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

function fake(input: { state?: string; session?: boolean } = {}) {
  const topics: string[] = [];
  const removed: unknown[] = [];
  let handler: ((message: { payload?: unknown }) => void) | null = null;
  const channel = {
    on(_kind: string, _config: { event: string }, next: (message: { payload?: unknown }) => void) {
      handler = next;
      return channel;
    },
    subscribe(state: (value: string) => void) {
      const value = input.state ?? 'SUBSCRIBED';
      if (value !== 'never') queueMicrotask(() => state(value));
      return channel;
    }
  };
  const client = {
    auth: {
      getSession: async () => ({ data: { session: input.session === false ? null : { access_token: 'token' } } })
    },
    realtime: { setAuth: async () => undefined },
    channel: (topic: string) => {
      topics.push(topic);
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
    fire: (payload: unknown) => handler?.({ payload })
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
