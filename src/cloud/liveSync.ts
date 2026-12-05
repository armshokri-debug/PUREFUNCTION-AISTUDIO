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
const ALLOWED_KEYS: readonly string[] = ['client_id', 'operation', 'table'];

/** Nothing from a signal may be shown: three identifiers, and no other key. */
export function liveSignalProblem(payload: unknown): string | null {
  const missing = 'A live signal carries a table, an operation and a client id.';
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return missing;
  const value = payload as Record<string, unknown>;
  const table = typeof value.table === 'string' ? value.table : '';
  const operation = typeof value.operation === 'string' ? value.operation : '';
  const clientId = typeof value.client_id === 'string' ? value.client_id : '';
  if (!TABLES.includes(table) || !OPERATIONS.includes(operation) || !clientId) return missing;
  const extra = Object.keys(value).filter((key) => !ALLOWED_KEYS.includes(key));
  return extra.length === 0 ? null : 'A live signal may not carry row content.';
}

/** Reads a signal, and returns nothing for a row, a value or an unknown shape. */
export function readLiveChange(payload: unknown): LiveChange | null {
  if (liveSignalProblem(payload) !== null) return null;
  const value = payload as Record<string, unknown>;
  return { table: value.table as string, operation: value.operation as string, clientId: value.client_id as string };
}

export function startLiveSync(options: LiveSyncOptions): LiveSync {
  const { client, userId, onChange, timeoutMs = 12000 } = options;
  let stopped = false;
  let active = false;
  let channel: RealtimeChannel | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const close = () => {
    active = false;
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
          if (!active || stopped) return;
          const change = readLiveChange(message?.payload);
          if (change) onChange(change);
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
      else active = true;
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
