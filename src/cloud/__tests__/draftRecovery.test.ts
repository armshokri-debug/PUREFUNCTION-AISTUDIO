import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRAFT_KEY_PREFIX,
  DRAFT_MAX_AGE_MS,
  DRAFT_MAX_BYTES,
  clearPendingDrafts,
  openDraftSession,
  readDraftReview,
  type DraftLockRequest,
  pendingDraftKey,
  readPendingDrafts,
  writePendingDrafts,
  type PendingDrafts
} from '../draftRecovery';

function fakeStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); }
  };
}

type Storage = ReturnType<typeof fakeStorage>;

const draftBody = (): Omit<PendingDrafts, 'version' | 'userId' | 'savedAt'> => ({
  clients: [{ id: 'c1', row: JSON.stringify({ id: 'c1', email: 'c1@example.com', data: { name: 'One' } }), version: 'v1' }],
  workouts: [{ id: 'w1', clientId: 'c1', row: JSON.stringify({ id: 'w1', client_id: 'c1', date: '2026-12-11', data: { id: 'w1', date: '2026-12-11', title: 'T', focus: '', blocks: [], status: 'planned' } }), version: 'wv1' }]
});

describe('durable draft storage', () => {
  let storage: Storage;
  beforeEach(() => { storage = fakeStorage(); });
  afterEach(() => { vi.useRealTimers(); });

  it('round-trips one account draft and never exposes it to another account', () => {
    expect(writePendingDrafts('user-a', draftBody(), storage)).toBe(true);
    expect(storage.getItem(pendingDraftKey('user-a'))).not.toBeNull();
    const read = readPendingDrafts('user-a', storage);
    expect(read?.userId).toBe('user-a');
    expect(read?.clients[0].id).toBe('c1');
    expect(read?.workouts[0].clientId).toBe('c1');
    // Another account on the same device reads nothing and cannot read this key.
    expect(readPendingDrafts('user-b', storage)).toBeNull();
    expect(storage.getItem(pendingDraftKey('user-b'))).toBeNull();
  });

  it('clears only the account own key', () => {
    writePendingDrafts('user-a', draftBody(), storage);
    writePendingDrafts('user-b', draftBody(), storage);
    clearPendingDrafts('user-a', storage);
    expect(readPendingDrafts('user-a', storage)).toBeNull();
    expect(readPendingDrafts('user-b', storage)).not.toBeNull();
  });

  it('rejects drafts with a wrong version, wrong user, bad savedAt or malformed JSON', () => {
    writePendingDrafts('user-a', draftBody(), storage);
    const raw = storage.getItem(pendingDraftKey('user-a'))!;
    const stored = JSON.parse(raw);
    const expectNull = (payload: unknown) => {
      storage.setItem(pendingDraftKey('user-a'), JSON.stringify(payload));
      expect(readPendingDrafts('user-a', storage)).toBeNull();
    };
    expectNull({ ...stored, version: 2 });
    expectNull({ ...stored, userId: 'user-b' });
    expectNull({ ...stored, savedAt: 'yesterday' });
    expectNull({ ...stored, clients: 'no' });
    expectNull({ ...stored, clients: [{ id: 'c1' }] });
    expectNull({ ...stored, workouts: [{ id: 'w1', clientId: 'c1' }] });
    storage.setItem(pendingDraftKey('user-a'), '{not json');
    expect(readPendingDrafts('user-a', storage)).toBeNull();
    storage.setItem(pendingDraftKey('user-a'), '42');
    expect(readPendingDrafts('user-a', storage)).toBeNull();
  });

  it('expires drafts older than the retention window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:00:00Z'));
    writePendingDrafts('user-a', draftBody(), storage);
    expect(readPendingDrafts('user-a', storage)).not.toBeNull();
    vi.setSystemTime(new Date(Date.now() + DRAFT_MAX_AGE_MS + 60_000));
    expect(readPendingDrafts('user-a', storage)).toBeNull();
  });

  it('refuses to store a draft beyond the size bound and stores nothing instead', () => {
    const huge = draftBody();
    huge.clients[0].row = JSON.stringify({ id: 'c1', email: 'c1@example.com', data: { name: 'x'.repeat(DRAFT_MAX_BYTES) } });
    expect(writePendingDrafts('user-a', huge, storage)).toBe(false);
    expect(storage.getItem(pendingDraftKey('user-a'))).toBeNull();
  });

  it('fails closed when storage is unavailable, without touching the caller', () => {
    const denied = {
      getItem: (): string | null => { throw new Error('denied'); },
      setItem: (): void => { throw new Error('denied'); },
      removeItem: (): void => { throw new Error('denied'); }
    };
    expect(writePendingDrafts('user-a', draftBody(), denied)).toBe(false);
    expect(readPendingDrafts('user-a', denied)).toBeNull();
    expect(() => clearPendingDrafts('user-a', denied)).not.toThrow();
  });

  it('ignores empty user ids and keys are namespaced per account', () => {
    expect(writePendingDrafts('', draftBody(), storage)).toBe(false);
    expect(readPendingDrafts('', storage)).toBeNull();
    expect(() => clearPendingDrafts('', storage)).not.toThrow();
    expect(pendingDraftKey('user-a')).toBe(`${DRAFT_KEY_PREFIX}.user-a`);
  });
});

it('preserves independent edits and quarantines an overwritten draft version for this account', async () => {
  const { mergeOfferedDraft, preserveDraftReview, readDraftReview } = await import('../draftRecovery');
  const storage = fakeStorage();
  const old = draftBody();
  const next = { clients: [{ ...old.clients[0], row: '{"newer":true}' }], workouts: [] };
  const result = mergeOfferedDraft(old, next);
  expect(result.active).toEqual({ clients: next.clients, workouts: old.workouts });
  expect(result.review.clients).toEqual(old.clients);
  expect(preserveDraftReview('a', result.review, storage)).toBe(true);
  expect(readDraftReview('a', storage)?.clients).toEqual(old.clients);
  expect(readDraftReview('b', storage)).toBeNull();
  expect(writePendingDrafts('a', next, null)).toBe(false);
});

it('drops only the recovered client from the review quarantine, keeping others intact', async () => {
  const { preserveDraftReview, readDraftReview, clearDraftReviewEntries } = await import('../draftRecovery');
  const storage = fakeStorage();
  const recovered = { clients: [{ id: 'dup', row: '{"id":"dup"}' }], workouts: [{ id: 'w-dup', clientId: 'dup', row: '{"id":"w-dup"}' }] };
  const other = { clients: [{ id: 'keep', row: '{"id":"keep"}' }], workouts: [] };
  expect(preserveDraftReview('a', recovered, storage)).toBe(true);
  expect(preserveDraftReview('a', other, storage)).toBe(true);
  expect(clearDraftReviewEntries('a', new Set(['dup']), storage)).toBe('removed');
  const kept = readDraftReview('a', storage);
  expect(kept?.clients.map(entry => entry.id)).toEqual(['keep']);
  expect(kept?.workouts).toEqual([]);
  expect(clearDraftReviewEntries('a', new Set(['dup']), storage)).toBe('unchanged');
  expect(clearDraftReviewEntries('a', new Set(['dup']), null)).toBe('unchanged');
});

it('never rewrites an unreadable or oversized review quarantine', async () => {
  const { pendingDraftKey, clearDraftReviewEntries } = await import('../draftRecovery');
  const storage = fakeStorage();
  storage.setItem(pendingDraftKey('a') + '.review', '{broken');
  expect(clearDraftReviewEntries('a', new Set(['dup']), storage)).toBe('failed');
  expect(storage.getItem(pendingDraftKey('a') + '.review')).toBe('{broken');
  storage.setItem(pendingDraftKey('a') + '.review', 'x'.repeat(1_500_000 + 600));
  expect(clearDraftReviewEntries('a', new Set(['dup']), storage)).toBe('failed');
});

function directoryStorage() {
  const values = new Map<string, string>();
  let denyWrites = false;
  return {
    get length() { return values.size; },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { if (denyWrites) throw Error('quota'); values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    deny: (value: boolean) => { denyWrites = value; }
  };
}
function fakeLocks(): DraftLockRequest {
  const held = new Map<string, Promise<void>>();
  return async (name, use, wait) => {
    while (held.has(name)) {
      if (!wait) { await use(false); return; }
      await held.get(name);
    }
    let release!: () => void;
    held.set(name, new Promise<void>(done => { release = done; }));
    try { await use(true); } finally {
      // Model asynchronous lock-manager completion, not just callback release.
      await Promise.resolve();
      held.delete(name);
      release();
    }
  };
}
const writer = (i: number) => String(i).padStart(36, '0');
describe('independent document journals', () => {
  it('does not let another active tab clear a pending snapshot; adopts it after close', async () => {
    const storage = directoryStorage(), locks = fakeLocks();
    const a = (await openDraftSession('a', storage, locks, writer(1)))!;
    expect(writePendingDrafts('a', draftBody(), a.storage)).toBe(true);
    const b = (await openDraftSession('a', storage, locks, writer(2)))!;
    expect(readPendingDrafts('a', b.storage)).toBeNull();
    expect(clearPendingDrafts('a', b.storage)).toBe(true);
    expect(readPendingDrafts('a', a.storage)?.clients).toEqual(draftBody().clients);
    await a.close();
    expect(writePendingDrafts('a', draftBody(), a.storage)).toBe(false);
    const c = (await openDraftSession('a', storage, locks, writer(3)))!;
    expect(readPendingDrafts('a', c.storage)?.clients).toEqual(draftBody().clients);
    expect(clearPendingDrafts('b', c.storage)).toBe(false);
    expect(clearPendingDrafts('a', c.storage)).toBe(true);
    await b.close(); await c.close();
    const d = (await openDraftSession('a', storage, locks, writer(4)))!;
    expect(readPendingDrafts('a', d.storage)).toBeNull();
    await d.close();
  });
  it('quarantines both divergent entries and preserves independent records', async () => {
    const storage = directoryStorage(), locks = fakeLocks();
    const a = (await openDraftSession('a', storage, locks, writer(1)))!;
    const b = (await openDraftSession('a', storage, locks, writer(2)))!;
    const original = draftBody();
    const other = { clients: [{ ...original.clients[0], row: '{"other":true}' }], workouts: [] };
    expect(writePendingDrafts('a', original, a.storage)).toBe(true);
    expect(writePendingDrafts('a', other, b.storage)).toBe(true);
    await a.close(); await b.close();
    const c = (await openDraftSession('a', storage, locks, writer(3)))!;
    expect(readPendingDrafts('a', c.storage)?.clients).toEqual([]);
    expect(readPendingDrafts('a', c.storage)?.workouts).toEqual(original.workouts);
    expect(readDraftReview('a', c.storage)?.clients).toEqual([original.clients[0], other.clients[0]]);
    await c.close();
  });
  it('retains the original when adoption exceeds quota; does not touch another account', async () => {
    const storage = directoryStorage(), locks = fakeLocks();
    expect(writePendingDrafts('a', draftBody(), storage)).toBe(true);
    expect(writePendingDrafts('b', draftBody(), storage)).toBe(true);
    storage.deny(true);
    const a = (await openDraftSession('a', storage, locks, writer(1)))!;
    expect(a.warning).not.toBeNull();
    expect(readPendingDrafts('a', storage)).not.toBeNull();
    expect(readPendingDrafts('b', storage)).not.toBeNull();
    expect(readPendingDrafts('a', a.storage)).toBeNull();
    await a.close(); storage.deny(false);
    const b = (await openDraftSession('a', storage, locks, writer(2)))!;
    expect(readPendingDrafts('a', b.storage)).not.toBeNull();
    expect(readPendingDrafts('a', storage)).toBeNull();
    expect(readPendingDrafts('b', storage)).not.toBeNull();
    await b.close();
  });
  it('refuses recovery without locks and does not overwrite an existing writer identity', async () => {
    const storage = directoryStorage(), locks = fakeLocks();
    expect(await openDraftSession('a', storage, null, writer(1))).toBeNull();
    const a = (await openDraftSession('a', storage, locks, writer(1)))!;
    writePendingDrafts('a', draftBody(), a.storage);
    await a.close();
    expect(await openDraftSession('a', storage, locks, writer(1))).toBeNull();
    const b = (await openDraftSession('a', storage, locks, writer(2)))!;
    expect(readPendingDrafts('a', b.storage)).not.toBeNull();
    await b.close();
  });
});

it('serializes competing adoption scans and quarantines all divergent abandoned versions', async () => {
  const storage = directoryStorage(), locks = fakeLocks();
  const a = (await openDraftSession('a', storage, locks, writer(1)))!;
  const b = (await openDraftSession('a', storage, locks, writer(2)))!;
  const original = draftBody();
  const other = { clients: [{ ...original.clients[0], row: '{"other":true}' }], workouts: [] };
  writePendingDrafts('a', original, a.storage);
  writePendingDrafts('a', other, b.storage);
  await Promise.all([a.close(), b.close()]);
  const [c, d] = await Promise.all([
    openDraftSession('a', storage, locks, writer(3)),
    openDraftSession('a', storage, locks, writer(4))
  ]);
  expect(c).not.toBeNull(); expect(d).not.toBeNull();
  const active = [c!, d!].map(s => readPendingDrafts('a', s.storage));
  const review = [c!, d!].map(s => readDraftReview('a', s.storage));
  expect(active.flatMap(s => s?.clients ?? [])).toEqual([]);
  expect(active.flatMap(s => s?.workouts ?? [])).toEqual(original.workouts);
  expect(review.flatMap(s => s?.clients ?? [])).toEqual([original.clients[0], other.clients[0]]);
  await Promise.all([c!.close(), d!.close()]);
});
