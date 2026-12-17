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
import type { SyncState } from './useClientsStore';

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
  /** Called when a subscription recovers after a refusal, timeout or drop. */
  onReconnect?: () => void;
  /** A join that never settles is treated as refused, never awaited forever. */
  timeoutMs?: number;
  /** Initial reconnect delay (ms) after refusal, timeout or drop. */
  retryDelayMs?: number;
}

export interface LiveSync {
  stop: () => void;
}

const TABLES: readonly string[] = ['clients', 'workouts', 'coach_messages', 'referrals', 'coach_notes_secure', 'client_training_context', 'coach_client_assignments'];
const OPERATIONS: readonly string[] = ['INSERT', 'UPDATE', 'DELETE'];
const ALLOWED_KEYS: readonly string[] = ['client_id', 'operation', 'table'];
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Nothing from a signal may be shown: three identifiers, and no other key. */
export function liveSignalProblem(payload: unknown): string | null {
  const missing = 'A live signal carries a table, an operation and a client id.';
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return missing;
  const value = payload as Record<string, unknown>;
  const table = typeof value.table === 'string' ? value.table : '';
  const operation = typeof value.operation === 'string' ? value.operation : '';
  const clientId = typeof value.client_id === 'string' ? value.client_id : '';
  if (!TABLES.includes(table) || !OPERATIONS.includes(operation) || !clientId) return missing;
  // Supabase realtime.send adds its generated message UUID to object payloads.
  // Allow that metadata only in its documented shape and discard it on read.
  const unexpected = Object.keys(value).some(key => !ALLOWED_KEYS.includes(key) &&
    !(key === 'id' && typeof value.id === 'string' && MESSAGE_ID.test(value.id)));
  return unexpected ? 'A live signal may not carry row content.' : null;
}

/** Reads a signal, and returns nothing for a row, a value or an unknown shape. */
export function readLiveChange(payload: unknown): LiveChange | null {
  if (liveSignalProblem(payload) !== null) return null;
  const value = payload as Record<string, unknown>;
  return { table: value.table as string, operation: value.operation as string, clientId: value.client_id as string };
}

/** Which application state one signal refreshes, and never another. */
export type LiveRefreshTarget = 'roster' | 'messages' | 'referrals' | 'profile';

export function refreshTarget(change: LiveChange): LiveRefreshTarget {
  if (change.table === 'coach_messages') return 'messages';
  if (change.table === 'referrals') return 'referrals';
  if (change.table === 'coach_notes_secure' || change.table === 'client_training_context') return 'profile';
  return 'roster';
}

/**
 * Nothing is refreshed while this browser has unsaved edits: a save in flight, a
 * failed save or an offline edit would be overwritten by the server's copy.
 * The signal is held instead, and applied after the store reports saved.
 */
export function liveRefreshAllowed(sync: SyncState | undefined): boolean {
  return sync === 'saved';
}

/**
 * What one signal does to this workspace, decided from the message and the
 * store, never from a rendered value: the roster refreshes at once, while a
 * message or referral thread is only marked so its panel re-reads when opened,
 * which can never replace text the coach is writing.
 */
export function liveRefreshDecision(input: {
  change: LiveChange;
  sync: SyncState | undefined;
}): { target: LiveRefreshTarget; apply: boolean } {
  return { target: refreshTarget(input.change), apply: liveRefreshAllowed(input.sync) };
}

export function startLiveSync(options: LiveSyncOptions): LiveSync {
  const { client, userId, onChange, onReconnect, timeoutMs = 12000, retryDelayMs = 2000 } = options;
  let stopped = false;
  let active = false;
  let needsReconcile = false;
  let retryAttempt = 0;
  let channel: RealtimeChannel | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const close = () => {
    active = false;
    const open = channel;
    channel = null;
    if (open) void client.removeChannel(open);
  };
  const clearConnect = () => {
    if (connectTimer !== null) clearTimeout(connectTimer);
    connectTimer = null;
  };
  const clearRetry = () => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
  };
  const scheduleRetry = () => {
    if (stopped || retryTimer !== null) return;
    needsReconcile = true;
    const base = Math.max(10, retryDelayMs);
    const delay = Math.min(30000, base * Math.pow(2, Math.min(retryAttempt, 5)));
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped) void connect();
    }, delay);
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    close();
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
      let settled = false;
      const subscribed = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearConnect();
          resolve(ok);
        };
        connectTimer = setTimeout(() => finish(false), timeoutMs);
        joined.subscribe((state) => {
          if (stopped || channel !== joined) return;
          if (state === 'SUBSCRIBED') {
            if (!settled) finish(true);
            active = true;
            retryAttempt = 0;
            if (needsReconcile) {
              needsReconcile = false;
              onReconnect?.();
            }
          } else if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT' || state === 'CLOSED') {
            if (!settled) finish(false);
            else if (active) {
              close();
              scheduleRetry();
            }
          }
        });
      });
      clearConnect();
      if (stopped) {
        close();
        return;
      }
      if (!subscribed) {
        if (channel === joined) close();
        scheduleRetry();
      }
    } catch {
      clearConnect();
      close();
      scheduleRetry();
    }
  };

  const onOnline = () => {
    if (stopped || active || retryTimer === null) return;
    clearRetry();
    retryAttempt = 0;
    void connect();
  };
  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (hasWindow) window.addEventListener('online', onOnline);

  void connect();

  return {
    stop: () => {
      stopped = true;
      if (hasWindow) window.removeEventListener('online', onOnline);
      clearConnect();
      clearRetry();
      close();
    }
  };
}

const workspaceSignals = new EventTarget();

export function publishWorkspaceChange(userId: string, change: LiveChange): void {
  workspaceSignals.dispatchEvent(new CustomEvent<LiveChange>(userId, { detail: change }));
}

export function subscribeWorkspaceChanges(userId: string, receive: (change: LiveChange) => void): () => void {
  const listener: EventListener = event => receive((event as CustomEvent<LiveChange>).detail);
  workspaceSignals.addEventListener(userId, listener);
  return () => workspaceSignals.removeEventListener(userId, listener);
}
