/**
 * Durable, account-scoped recovery of unsaved cloud changes.
 *
 * When a save fails — a held conflict, an interrupted network request, a closed
 * tab, an expired session — the unsaved local state used to exist only in
 * React memory and a reload discarded it. This module keeps a bounded snapshot
 * of exactly those still-unsaved records in this browser, keyed by the signed-in
 * account's user id, so the same account can re-apply them after a refresh.
 *
 * Security boundaries, deliberately narrow:
 *  - Only records the signed-in account can already read under RLS are stored,
 *    and the storage key contains that account's user id. Another account on a
 *    shared device never reads, writes or restores these drafts.
 *  - Never a token, password, session or anything outside the account's own
 *    scope. No client data is stored for a signed-out browser.
 *  - Bounded by size and age, cleared as soon as everything is saved, and only
 *    ever re-applied on an explicit user action ("Restore unsaved changes").
 *  - Storage that is unavailable (private mode, quota) fails closed: saving
 *    continues in memory and the explicit download escape hatch stays available.
 */

export const DRAFT_KEY_PREFIX = 'pf.cloud.pending.v1';
export const DRAFT_VERSION = 1;
/** Well below the ~5 MB localStorage origin budget shared with other app state. */
export const DRAFT_MAX_BYTES = 1_500_000;
/** A two-week-old draft is stale context, not recoverable work. */
export const DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface PendingClientDraft {
  id: string;
  /** Stable JSON of the client row (id, email, data), exactly as last built by `clientRow`. */
  row: string;
  /** Last acknowledged server version, when one exists. */
  version?: string;
}
export interface PendingWorkoutDraft {
  id: string;
  clientId: string;
  row: string;
  version?: string;
}
export interface PendingDrafts {
  version: number;
  userId: string;
  savedAt: number;
  clients: PendingClientDraft[];
  workouts: PendingWorkoutDraft[];
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;

function localStore(): DraftStorage {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function pendingDraftKey(userId: string): string {
  return `${DRAFT_KEY_PREFIX}.${userId}`;
}

function validDraft(value: unknown, userId: string): PendingDrafts | null {
  if (!value || typeof value !== 'object') return null;
  const draft = value as Partial<PendingDrafts>;
  if (draft.version !== DRAFT_VERSION) return null;
  if (typeof draft.userId !== 'string' || draft.userId !== userId) return null;
  if (typeof draft.savedAt !== 'number' || !Number.isFinite(draft.savedAt)) return null;
  if (Date.now() - draft.savedAt > DRAFT_MAX_AGE_MS || draft.savedAt > Date.now()) return null;
  const clients = Array.isArray(draft.clients) ? draft.clients : null;
  const workouts = Array.isArray(draft.workouts) ? draft.workouts : null;
  if (!clients || !workouts) return null;
  for (const entry of clients) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.row !== 'string') return null;
  }
  for (const entry of workouts) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.clientId !== 'string'
      || !entry.clientId || typeof entry.row !== 'string') return null;
  }
  return {
    version: DRAFT_VERSION,
    userId: draft.userId,
    savedAt: draft.savedAt,
    clients: clients.map((c) => ({ id: c.id, row: c.row, version: c.version })),
    workouts: workouts.map((w) => ({ id: w.id, clientId: w.clientId, row: w.row, version: w.version }))
  };
}

/** Reads this account's pending drafts, or null when there are none, they are invalid or stale. */
export function readPendingDrafts(userId: string, storage: DraftStorage = localStore()): PendingDrafts | null {
  if (!userId) return null;
  try {
    const raw = storage?.getItem(pendingDraftKey(userId));
    if (!raw || raw.length > DRAFT_MAX_BYTES + 512) return null;
    return validDraft(JSON.parse(raw), userId);
  } catch {
    return null;
  }
}

export function pendingDraftBytes(draft: Omit<PendingDrafts, 'version' | 'userId' | 'savedAt'>): number {
  return JSON.stringify(draft.clients).length + JSON.stringify(draft.workouts).length;
}

/** Writes this account's pending drafts. Returns false when nothing could be stored. */
export function writePendingDrafts(
  userId: string,
  draft: Omit<PendingDrafts, 'version' | 'userId' | 'savedAt'>,
  storage: DraftStorage = localStore()
): boolean {
  if (!userId || !storage) return false;
  const payload: PendingDrafts = {
    version: DRAFT_VERSION,
    userId,
    savedAt: Date.now(),
    clients: draft.clients,
    workouts: draft.workouts
  };
  if (pendingDraftBytes(draft) > DRAFT_MAX_BYTES) return false;
  try {
    storage.setItem(pendingDraftKey(userId), JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/** Removes this account's pending drafts. Never touches another account's key. */
export function clearPendingDrafts(userId: string, storage: DraftStorage = localStore()): void {
  if (!userId) return;
  try {
    storage?.removeItem(pendingDraftKey(userId));
  } catch {
    // Storage can be disabled; the in-memory pending state is unaffected.
  }
}
/** Quarantine entries that require manual review, bounded independently of autosave. */
export function preserveDraftReview(userId: string, draft: Pick<PendingDrafts, 'clients' | 'workouts'>,
  storage: DraftStorage = localStore()): boolean {
  if (!storage || !userId) return false;
  const key = pendingDraftKey(userId) + '.review';
  try {
    const raw = storage.getItem(key);
    const previous = raw ? validDraft(JSON.parse(raw), userId) : null;
    const unique = <T>(entries: T[]) => [...new Map(entries.map(entry => [JSON.stringify(entry), entry])).values()];
    const merged = {
      clients: unique([...(previous?.clients ?? []), ...draft.clients]),
      workouts: unique([...(previous?.workouts ?? []), ...draft.workouts]),
    };
    if (pendingDraftBytes(merged) > DRAFT_MAX_BYTES) return false;
    storage.setItem(key, JSON.stringify({ ...merged, userId, savedAt: Date.now(), version: DRAFT_VERSION }));
    return true;
  } catch {
    return false;
  }
}

export function mergeOfferedDraft(offered: Pick<PendingDrafts, 'clients' | 'workouts'>,
  pending: Pick<PendingDrafts, 'clients' | 'workouts'>) {
  function merge<T extends { id: string; row: string; version?: string }>(old: T[], next: T[]) {
    const current = new Map(next.map(entry => [entry.id, entry]));
    const retained = old.filter(entry => !current.has(entry.id));
    const collisions = old.filter(entry => {
      const replacement = current.get(entry.id);
      return replacement && (replacement.row !== entry.row || replacement.version !== entry.version);
    });
    return { entries: [...retained, ...next], collisions };
  }
  const clients = merge(offered.clients, pending.clients);
  const workouts = merge(offered.workouts, pending.workouts);
  return {
    active: { clients: clients.entries, workouts: workouts.entries },
    review: { clients: clients.collisions, workouts: workouts.collisions },
  };
}

export function readDraftReview(userId: string, storage: DraftStorage = localStore()): PendingDrafts | null {
  if (!storage || !userId) return null;
  try {
    const raw = storage.getItem(pendingDraftKey(userId) + '.review');
    return raw && raw.length <= DRAFT_MAX_BYTES + 512 ? validDraft(JSON.parse(raw), userId) : null;
  } catch {
    return null;
  }
}
