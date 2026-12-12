import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRAFT_KEY_PREFIX,
  DRAFT_MAX_AGE_MS,
  DRAFT_MAX_BYTES,
  clearPendingDrafts,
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
