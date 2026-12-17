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
type DirectoryStorage = NonNullable<DraftStorage> & Pick<Storage, 'length' | 'key'>;

function localStore(): Storage | null {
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
  const validVersion = (version: unknown) => version === undefined || (typeof version === 'string' && version.length > 0);
  for (const entry of clients) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.row !== 'string' || !validVersion(entry.version)) return null;
  }
  for (const entry of workouts) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.clientId !== 'string'
      || !entry.clientId || typeof entry.row !== 'string' || !validVersion(entry.version)) return null;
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
    const raw = JSON.stringify(payload);
    if (raw.length > DRAFT_MAX_BYTES + 512 || !validDraft(payload, userId)) return false;
    storage.setItem(pendingDraftKey(userId), raw);
    return true;
  } catch {
    return false;
  }
}

/** Removes this account's pending drafts. Never touches another account's key. */
export function clearPendingDrafts(userId: string, storage: DraftStorage = localStore()): boolean {
  if (!userId || !storage) return false;
  try {
    storage.removeItem(pendingDraftKey(userId));
    return true;
  } catch {
    return false;
  }
}
/** Quarantine entries that require manual review, bounded independently of autosave. */
export function preserveDraftReview(userId: string, draft: Pick<PendingDrafts, 'clients' | 'workouts'>,
  storage: DraftStorage = localStore()): boolean {
  if (!storage || !userId) return false;
  const key = pendingDraftKey(userId) + '.review';
  try {
    const raw = storage.getItem(key);
    if (raw && raw.length > DRAFT_MAX_BYTES + 512) return false;
    const previous = raw ? validDraft(JSON.parse(raw), userId) : null;
    if (raw && !previous) return false; // Never replace an unreadable review silently.
    const unique = <T>(entries: T[]) => [...new Map(entries.map(entry => [JSON.stringify(entry), entry])).values()];
    const merged = {
      clients: unique([...(previous?.clients ?? []), ...draft.clients]),
      workouts: unique([...(previous?.workouts ?? []), ...draft.workouts]),
    };
    if (pendingDraftBytes(merged) > DRAFT_MAX_BYTES) return false;
    const payload = { ...merged, userId, savedAt: Date.now(), version: DRAFT_VERSION };
    const encoded = JSON.stringify(payload);
    if (encoded.length > DRAFT_MAX_BYTES + 512 || !validDraft(payload, userId)) return false;
    storage.setItem(key, encoded);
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

export type ReviewCleanup = 'removed' | 'unchanged' | 'failed';

/**
 * Drops one recovered client's entries from the review quarantine once their
 * recovery is confirmed on the canonical client, so a completed recovery does
 * not leave a residual review copy behind. Unreadable or oversized reviews are
 * never replaced silently — they stay quarantined and 'failed' is reported.
 */
export function clearDraftReviewEntries(userId: string, clientIds: ReadonlySet<string>,
  storage: DraftStorage = localStore()): ReviewCleanup {
  if (!storage || !userId || !clientIds.size) return 'unchanged';
  const key = pendingDraftKey(userId) + '.review';
  try {
    const raw = storage.getItem(key);
    if (!raw) return 'unchanged';
    if (raw.length > DRAFT_MAX_BYTES + 512) return 'failed';
    const review = validDraft(JSON.parse(raw), userId);
    if (!review) return 'failed'; // Never rewrite a quarantined review unreadably.
    const clients = review.clients.filter(entry => !clientIds.has(entry.id));
    const workouts = review.workouts.filter(entry => !clientIds.has(entry.clientId));
    if (clients.length === review.clients.length && workouts.length === review.workouts.length) return 'unchanged';
    if (!clients.length && !workouts.length) {
      storage.removeItem(key);
      return 'removed';
    }
    // Written directly, never through preserveDraftReview: that function merges
    // with the stored review, which would re-add the entries being removed.
    const payload = { clients, workouts, userId, savedAt: Date.now(), version: DRAFT_VERSION };
    if (pendingDraftBytes(payload) > DRAFT_MAX_BYTES) return 'failed';
    const encoded = JSON.stringify(payload);
    if (encoded.length > DRAFT_MAX_BYTES + 512 || !validDraft(payload, userId)) return 'failed';
    storage.setItem(key, encoded);
    return 'removed';
  } catch {
    return 'failed';
  }
}

/** A separate, randomly identified journal per document. A browser-wide Web
 * Lock is held for its lifetime. Only abandoned journals can be adopted; two
 * active tabs never clear or replace each other's local drafts. No database
 * write is controlled by this lease. */
export type DraftLockRequest = (name: string, use: (granted: boolean) => Promise<void>, wait?: boolean) => Promise<void>;
export interface DraftSession {
  storage: NonNullable<DraftStorage>;
  warning: string | null;
  close: () => Promise<void>;
}
type DraftBody = Pick<PendingDrafts, 'clients' | 'workouts'>;
const hasEntries = (body: DraftBody) => body.clients.length > 0 || body.workouts.length > 0;
const distinct = <T>(entries: T[]) => [...new Map(entries.map(entry => [JSON.stringify(entry), entry])).values()];
export function browserLockRequest(): DraftLockRequest | null {
  try {
    if (typeof navigator === 'undefined' || !navigator.locks) return null;
    return (name, use, wait) => navigator.locks.request(name, { mode: 'exclusive', ifAvailable: !wait }, lock => use(Boolean(lock)));
  } catch { return null; }
}
function writerId(): string {
  try { return globalThis.crypto.randomUUID(); } catch { return ''; }
}
type ReleaseDraftLock = () => Promise<void>;
export function holdDraftLock(request: DraftLockRequest, key: string, wait = false): Promise<ReleaseDraftLock | null> {
  return new Promise(resolve => {
    let finish!: () => void;
    const finished = new Promise<void>(done => { finish = done; });
    try {
      void request('pf-draft-lock:' + key, async granted => {
        if (!granted) { resolve(null); return; }
        let release!: () => void;
        const held = new Promise<void>(done => { release = done; });
        // Releasing the callback is only the first step. Wait for the lock
        // manager's request to settle before reporting that ownership ended.
        resolve(() => { release(); return finished; });
        await held;
      }, wait).then(finish, () => { resolve(null); finish(); });
    } catch { resolve(null); finish(); }
  });
}
function partitionDrafts(bodies: DraftBody[]) {
  function partition<T extends { id: string }>(entries: T[]) {
    const groups = new Map<string, T[]>();
    for (const entry of distinct(entries)) {
      const group = groups.get(entry.id) ?? [];
      group.push(entry);
      groups.set(entry.id, group);
    }
    const active: T[] = [], review: T[] = [];
    for (const group of groups.values()) (group.length === 1 ? active : review).push(...group);
    return { active, review };
  }
  const clients = partition(bodies.flatMap(body => body.clients));
  const workouts = partition(bodies.flatMap(body => body.workouts));
  return { active: { clients: clients.active, workouts: workouts.active },
    review: { clients: clients.review, workouts: workouts.review } };
}
const adoptionWarning = 'Some saved drafts could not be collected on this device. Existing copies were kept. Free browser storage or reopen the app before relying on recovery.';
export async function openDraftSession(userId: string, storage: DirectoryStorage | null = localStore(),
  request: DraftLockRequest | null = browserLockRequest(), id = writerId()): Promise<DraftSession | null> {
  if (!userId || !storage || !request || !/^[a-f0-9-]{36}$/.test(id)) return null;
  const base = pendingDraftKey(userId);
  const own = base + '.tab.' + id;
  const release = await holdDraftLock(request, own);
  if (!release) return null;
  let closed = false;
  const mapKey = (key: string) => {
    if (closed) throw Error('Draft session closed');
    if (key === base) return own;
    if (key === base + '.review') return own + '.review';
    throw Error('Draft account mismatch');
  };
  const adapter: NonNullable<DraftStorage> = {
    getItem: key => storage.getItem(mapKey(key)),
    setItem: (key, value) => storage.setItem(mapKey(key), value),
    removeItem: key => storage.removeItem(mapKey(key))
  };
  let closing: Promise<void> | null = null;
  const session: DraftSession = { storage: adapter, warning: null,
    close: () => {
      closed = true;
      return closing ??= release();
    } };
  const claims: ReleaseDraftLock[] = [];
  let releaseAdoption: ReleaseDraftLock | null = null;
  try {
    // Serialize discovery and transfer for the account so two new tabs cannot
    // partition abandoned journals and miss their same-record conflicts.
    releaseAdoption = await holdDraftLock(request, base + '.adoption', true);
    if (!releaseAdoption) { session.warning = adoptionWarning; return session; }
    // A collision must never overwrite an existing journal, even if the
    // random generator repeats or an injected test deliberately reuses an ID.
    if (storage.getItem(own) !== null || storage.getItem(own + '.review') !== null) {
      await session.close(); return null;
    }
    const slots = new Set<string>();
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key) continue;
      const slot = key.endsWith('.review') ? key.slice(0, -7) : key;
      if (slot === base || (slot.startsWith(base + '.tab.') && /^[a-f0-9-]{36}$/.test(slot.slice(base.length + 5)))) slots.add(slot);
    }
    const pending: PendingDrafts[] = [], review: PendingDrafts[] = [];
    const originals = new Map<string, string>();
    for (const slot of [...slots].sort()) {
      if (slot === own) continue;
      const unlock = await holdDraftLock(request, slot);
      if (!unlock) continue; // An active tab owns this journal.
      claims.push(unlock);
      for (const key of [slot, slot + '.review']) {
        const raw = storage.getItem(key);
        if (raw === null) continue;
        // Never delete malformed, foreign, or oversized data. Expiry is
        // honored only for a structurally valid envelope belonging to us.
        if (raw.length > DRAFT_MAX_BYTES + 512) { session.warning = adoptionWarning; continue; }
        let value: unknown;
        try { value = JSON.parse(raw); } catch { session.warning = adoptionWarning; continue; }
        const parsed = validDraft(value, userId);
        if (!parsed) {
          const old = value as Partial<PendingDrafts> | null;
          if (old && old.userId === userId && old.version === DRAFT_VERSION &&
            typeof old.savedAt === 'number' && Number.isFinite(old.savedAt) &&
            Date.now() - old.savedAt > DRAFT_MAX_AGE_MS &&
            validDraft({ ...old, savedAt: Date.now() }, userId)) {
            if (storage.getItem(key) === raw) storage.removeItem(key);
          } else session.warning = adoptionWarning;
          continue;
        }
        originals.set(key, raw);
        (key.endsWith('.review') ? review : pending).push(parsed);
      }
    }
    const parts = partitionDrafts(pending);
    const retainedReview = {
      clients: distinct([...review.flatMap(body => body.clients), ...parts.review.clients]),
      workouts: distinct([...review.flatMap(body => body.workouts), ...parts.review.workouts])
    };
    // Copies must be durable before any adopted source is removed. If quota
    // or a device error prevents this, all original journals remain.
    if ((hasEntries(retainedReview) && !preserveDraftReview(userId, retainedReview, adapter)) ||
      (hasEntries(parts.active) && !writePendingDrafts(userId, parts.active, adapter))) {
      session.warning = adoptionWarning;
      return session;
    }
    for (const [key, raw] of originals) {
      // The exact-value check also avoids removing a changed legacy key.
      if (storage.getItem(key) === raw) storage.removeItem(key);
      else session.warning = adoptionWarning;
    }
    return session;
  } catch {
    session.warning = adoptionWarning;
    return session;
  } finally {
    await Promise.all(claims.map(unlock => unlock()));
    if (releaseAdoption) await releaseAdoption();
  }
}
