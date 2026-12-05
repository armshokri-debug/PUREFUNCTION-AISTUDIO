/**
 * Secure live synchronization for the coaching workspace.
 *
 * The database decides, for every change, who may still read that client, and
 * sends only three identifiers to that person's own private topic. Nothing here
 * trusts a message: a signal says *something changed*, and the workspace then
 * re-reads through the row-level policies, which stay the authority. A message
 * that is not that shape is ignored, and an unavailable or refused channel
 * leaves the workspace exactly as it was.
 */
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';

/** The only content a live signal may carry: identifiers, never a row. */
export interface LiveChange {
  table: string;
  operation: string;
  clientId: string;
}

export interface LiveSyncOptions {
  client: SupabaseClient;
  userId: string;
  /** Called once per change, so the caller re-reads with its own policies. */
  onChange: (change: LiveChange) => void;
  /** A join that never settles is treated as refused, never awaited forever. */
  timeoutMs?: number;
}

export interface LiveSync {
  stop: () => void;
}

const TABLES: readonly string[] = ['clients', 'workouts', 'coach_messages', 'referrals'];
const OPERATIONS: readonly string[] = ['INSERT', 'UPDATE', 'DELETE'];

/** Reads a signal, and returns nothing for a row, a value or an unknown table. */
export function readLiveChange(payload: unknown): LiveChange | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = payload as Record<string, unknown>;
  const table = typeof value.table === 'string' ? value.table : '';
  const operation = typeof value.operation === 'string' ? value.operation : '';
  const clientId = typeof value.client_id === 'string' ? value.client_id : '';
  if (!TABLES.includes(table) || !OPERATIONS.includes(operation) || !clientId) return null;
  return { table, operation, clientId };
}

/** Nothing from a signal may be shown: only a table and two identifiers pass. */
export function liveSignalProblem(payload: unknown): string | null {
  if (!readLiveChange(payload)) return 'A live signal carries a table, an operation and a client id.';
  const keys = Object.keys(payload as Record<string, unknown>).sort();
  const allowed = ['client_id', 'operation', 'table'];
  return keys.length === allowed.length && keys.every((key, at) => key === allowed[at])
    ? null
    : 'A live signal may not carry row content.';
}

export function startLiveSync(options: LiveSyncOptions): LiveSync {
  const { client, userId, onChange, timeoutMs = 12000 } = options;
  let stopped = false;
  let channel: RealtimeChannel | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const close = () => {
    const open = channel;
    channel = null;
    if (open) void client.removeChannel(open);
  };
  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  void (async () => {
    try {
      const { data } = await client.auth.getSession();
      const token = data.session?.access_token;
      if (!token || stopped || !userId) return;
      await client.realtime.setAuth(token);
      if (stopped) return;
      const joined: RealtimeChannel = client
        .channel('user:' + userId, { config: { private: true } })
        .on('broadcast', { event: 'change' }, (message: { payload?: unknown }) => {
          const change = readLiveChange(message?.payload);
          if (change && !stopped) onChange(change);
        });
      channel = joined;
      const subscribed = await new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        joined.subscribe((state) => {
          if (state === 'SUBSCRIBED') resolve(true);
          if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT') resolve(false);
        });
      });
      clear();
      if (!subscribed || stopped) close();
    } catch {
      clear();
      close();
    }
  })();

  return {
    stop: () => {
      stopped = true;
      clear();
      close();
    }
  };
}
