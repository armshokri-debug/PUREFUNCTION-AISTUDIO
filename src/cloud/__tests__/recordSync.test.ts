import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_CHANGED_MESSAGE,
  syncRecords,
  type RecordSyncTransport
} from '../recordSync';
import { clientRow, hasPendingChanges, workoutRow, type ClientRow, type SyncMaps } from '../rows';
import { createClientProfile } from '../../lib/clients';
import { blankWorkout } from '../../lib/workouts';
import { stableStringify } from '../supabase';
import type { ClientProfile, Workout } from '../../types';
import type { ObservedClientRow } from '../clientCreation';

const profile = (name: string, email = `${name.toLowerCase()}@example.test`): ClientProfile => ({
  ...createClientProfile({ name, email, phaseNumber: 1, phaseName: 'Reposition' }),
  id: `client-${name.toLowerCase()}`
});
const workout = (id: string, date: string, title = 'Synthetic session'): Workout => ({
  ...blankWorkout(date), id, title
});
const maps = (): SyncMaps => ({
  pushedClients: new Map(),
  pushedWorkouts: new Map(),
  clientVersions: new Map(),
  workoutVersions: new Map()
});
const seedClient = (m: SyncMaps, c: ClientProfile, version = 'v1') => {
  m.pushedClients.set(c.id, stableStringify(clientRow(c)));
  m.clientVersions.set(c.id, version);
};
const seedWorkout = (m: SyncMaps, c: ClientProfile, w: Workout, version = 'wv1') => {
  m.pushedWorkouts.set(w.id, stableStringify(workoutRow(c.id, w)));
  m.workoutVersions.set(w.id, version);
};
const active = () => {};

function transport(overrides: Partial<RecordSyncTransport> = {}): RecordSyncTransport {
  return {
    deleteWorkout: vi.fn(async () => true),
    readClient: vi.fn(async () => null),
    updateClient: vi.fn(async () => 'v2'),
    readClientForCreate: vi.fn(async () => []),
    insertClient: vi.fn(async () => ({ error: null })),
    saveWorkoutResults: vi.fn(async () => 'wv2'),
    updateWorkout: vi.fn(async () => 'wv2'),
    insertWorkout: vi.fn(async () => 'wv1'),
    saveWorkoutBatch: vi.fn(async () => null),
    ...overrides
  };
}

describe('isolated client creation', () => {
  it('records a rejected create against that client only; the other trainer\'s create still persists', async () => {
    const a = profile('A');
    const b = profile('B');
    const m = maps();
    const persisted = new Map<string, ObservedClientRow>();
    const t = transport({
      readClientForCreate: async (id) => (persisted.has(id) ? [persisted.get(id)!] : []),
      insertClient: async (row) => {
        if (row.id === a.id) return { error: { code: '23505' } };
        persisted.set(row.id, { ...row, coach_id: 'coach-a', updated_at: 'v1' });
        return { error: null };
      }
    });
    const result = await syncRecords({
      getList: () => [a, b], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({
      kind: 'client', id: a.id, intent: 'create', code: '23505', retriable: false
    });
    expect(result.failures[0].message).toContain('No existing client was overwritten');
    expect(persisted.has(b.id)).toBe(true);
    expect(m.pushedClients.has(b.id)).toBe(true);
    expect(m.pushedClients.has(a.id)).toBe(false);
    expect(m.clientVersions.get(b.id)).toBe('v1');
  });

  it('never writes workouts for a previously held duplicate and still saves other clients', async () => {
    const duplicate = profile('Duplicate');
    const canonical = profile('Canonical');
    duplicate.workouts = [workout('draft', '2026-12-14')];
    canonical.workouts = [workout('legitimate', '2026-12-14')];
    const m = maps();
    seedClient(m, canonical);
    const t = transport();
    const result = await syncRecords({
      getList: () => [duplicate, canonical], maps: m, isCoach: true, heldClients: new Set([duplicate.id]),
      actor: { id: 'trainer', clientId: null }, transport: t, requireActive: active
    });
    expect(result.failures).toEqual([]);
    expect(t.insertClient).not.toHaveBeenCalled();
    expect(t.saveWorkoutBatch).not.toHaveBeenCalled();
    expect(t.insertWorkout).toHaveBeenCalledExactlyOnceWith(workoutRow(canonical.id, canonical.workouts[0]));
    expect(m.pushedWorkouts.has('draft')).toBe(false);
  });

  it('recognizes an already-committed create by exact readback without inserting twice', async () => {
    const a = profile('A');
    const m = maps();
    const committed: ObservedClientRow = { ...clientRow(a), coach_id: 'coach-a', updated_at: 'v7' };
    const t = transport({ readClientForCreate: async () => [committed] });
    const result = await syncRecords({
      getList: () => [a], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(result.failures).toHaveLength(0);
    expect(t.insertClient).not.toHaveBeenCalled();
    expect(m.clientVersions.get(a.id)).toBe('v7');
  });

  it('defers a new client\'s workouts to the next round instead of failing them', async () => {
    const a = profile('A');
    const m = maps();
    const w = workout('w1', '2026-12-01');
    a.workouts = [w];
    const persisted = new Map<string, ObservedClientRow>();
    let inserts = 0;
    const t = transport({
      readClientForCreate: async (id) => (persisted.has(id) ? [persisted.get(id)!] : []),
      insertClient: async (row) => {
        inserts += 1;
        if (inserts === 1) throw { status: 0, message: 'Failed to fetch' };
        persisted.set(row.id, { ...row, coach_id: 'coach-a', updated_at: 'v1' });
        return { error: null };
      },
      insertWorkout: vi.fn(async () => 'wv1')
    });
    const first = await syncRecords({
      getList: () => [a], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(first.failures).toHaveLength(1);
    expect(first.failures[0]).toMatchObject({ kind: 'client', id: a.id, intent: 'create', retriable: true });
    expect(t.insertWorkout).not.toHaveBeenCalled();
    expect(m.pushedWorkouts.has('w1')).toBe(false);

    const second = await syncRecords({
      getList: () => [a], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(second.failures).toHaveLength(0);
    expect(m.pushedClients.has(a.id)).toBe(true);
    expect(t.insertWorkout).toHaveBeenCalledTimes(1);
    expect(m.pushedWorkouts.get('w1')).toBe(stableStringify(workoutRow(a.id, w)));
  });
});

describe('profile conflict isolation', () => {
  it('holds an unreconcilable profile conflict against that client only, and an unrelated create saves in the same round', async () => {
    const a = profile('A');
    const edited = { ...a, inBody: { ...a.inBody, weight: 75 } };
    const c = profile('C');
    const m = maps();
    seedClient(m, a, 'v1');
    const baseline = m.pushedClients.get(a.id);
    const persisted = new Map<string, ObservedClientRow>();
    const remoteRow: ClientRow = {
      ...clientRow(a),
      data: { ...clientRow(a).data, inBody: { ...a.inBody, weight: 80 } },
      updated_at: 'v2'
    };
    const t = transport({
      updateClient: vi.fn(async () => null),
      readClient: vi.fn(async () => remoteRow),
      readClientForCreate: async (id) => (persisted.has(id) ? [persisted.get(id)!] : []),
      insertClient: async (row) => {
        persisted.set(row.id, { ...row, coach_id: 'coach-a', updated_at: 'v1' });
        return { error: null };
      }
    });
    const result = await syncRecords({
      getList: () => [edited, c], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    const held = result.failures.filter((f) => f.id === a.id);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ kind: 'client', intent: 'update', code: '40001', retriable: false });
    expect(m.pushedClients.get(a.id)).toBe(baseline);
    expect(m.pushedClients.has(c.id)).toBe(true);
  });

  it('merges independent profile fields with exactly one version-checked retry', async () => {
    const original = profile('A');
    const local = { ...original, inBody: { ...original.inBody, weight: 72 } };
    const m = maps();
    seedClient(m, original, 'v1');
    const updateClient = vi.fn<(row: unknown, expected: string) => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('v3');
    const t = transport({
      updateClient: updateClient as unknown as RecordSyncTransport['updateClient'],
      readClient: vi.fn(async () => ({
        ...clientRow(original),
        data: { ...clientRow(original).data, inBody: { ...original.inBody, bmr: 1111 } },
        updated_at: 'v2'
      }))
    });
    const result = await syncRecords({
      getList: () => [local], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(result.failures).toHaveLength(0);
    expect(updateClient).toHaveBeenCalledTimes(2);
    expect(m.clientVersions.get(original.id)).toBe('v3');
    const merge = result.profileMerges.find((x) => x.id === original.id)!;
    expect(merge.data.inBody).toEqual({ ...original.inBody, weight: 72, bmr: 1111 });
  });
});

describe('workout batch isolation', () => {
  it('holds the whole atomic batch after a deterministic rejection and never writes rows individually', async () => {
    const a = profile('A');
    const w1 = workout('w1', '2026-12-01');
    const w2 = workout('w2', '2026-12-02');
    const m = maps();
    seedClient(m, a);
    seedWorkout(m, a, w1);
    seedWorkout(m, a, w2);
    const edited: ClientProfile = {
      ...a,
      workouts: [{ ...w1, title: 'Changed 1' }, { ...w2, title: 'Changed 2' }]
    };
    const t = transport({
      saveWorkoutBatch: vi.fn(async () => { throw { code: '40001' }; }),
      updateWorkout: vi.fn(async () => 'wv9')
    });
    const result = await syncRecords({
      getList: () => [edited], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(t.saveWorkoutBatch).toHaveBeenCalledTimes(1);
    expect(result.failures).toHaveLength(2);
    expect(result.failures.every((f) => f.kind === 'workout' && f.code === '40001' && !f.retriable)).toBe(true);
    expect(t.updateWorkout).not.toHaveBeenCalled();
    expect(m.pushedWorkouts.get('w1')).toBe(stableStringify(workoutRow(a.id, w1)));
    expect(m.pushedWorkouts.get('w2')).toBe(stableStringify(workoutRow(a.id, w2)));
  });

  it('retries the batch after an ambiguous acknowledgement or network failure, still without individual writes', async () => {
    const a = profile('A');
    const w1 = workout('w1', '2026-12-01');
    const w2 = workout('w2', '2026-12-02');
    const build = () => {
      const m = maps();
      seedClient(m, a);
      seedWorkout(m, a, w1);
      seedWorkout(m, a, w2);
      const edited: ClientProfile = {
        ...a,
        workouts: [{ ...w1, title: 'Changed 1' }, { ...w2, title: 'Changed 2' }]
      };
      return { m, edited };
    };
    for (const batch of [
      vi.fn(async () => { throw { status: 0, message: 'Failed to fetch' }; }),
      vi.fn(async () => null)
    ]) {
      const { m, edited } = build();
      const t = transport({
        saveWorkoutBatch: batch as unknown as RecordSyncTransport['saveWorkoutBatch'],
        updateWorkout: vi.fn(async () => 'wv9')
      });
      const result = await syncRecords({
        getList: () => [edited], maps: m, isCoach: true,
        actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
      });
      expect(result.failures).toHaveLength(2);
      expect(result.failures.every((f) => f.kind === 'workout' && f.retriable)).toBe(true);
      expect(t.updateWorkout).not.toHaveBeenCalled();
      expect(m.pushedWorkouts.get('w1')).toBe(stableStringify(workoutRow(a.id, w1)));
    }
  });

  it('uses the atomic batch acknowledgement when the whole batch succeeds', async () => {
    const a = profile('A');
    const w1 = workout('w1', '2026-12-01');
    const w2 = workout('w2', '2026-12-02');
    const m = maps();
    seedClient(m, a);
    seedWorkout(m, a, w1);
    seedWorkout(m, a, w2);
    const edited = { ...a, workouts: [{ ...w1, title: 'One' }, { ...w2, title: 'Two' }] };
    const t = transport({
      saveWorkoutBatch: vi.fn(async () => [
        { workout_id: 'w1', updated_version: 'wv9' },
        { workout_id: 'w2', updated_version: 'wv10' }
      ])
    });
    const result = await syncRecords({
      getList: () => [edited], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(result.failures).toHaveLength(0);
    expect(t.updateWorkout).not.toHaveBeenCalled();
    expect(m.workoutVersions.get('w1')).toBe('wv9');
    expect(m.workoutVersions.get('w2')).toBe('wv10');
  });

  it('deletes a removed workout with its version; a missing version is held', async () => {
    const a = profile('A');
    const gone = workout('gone', '2026-12-01');
    const noVersion = workout('noversion', '2026-12-02');
    const m = maps();
    seedClient(m, a);
    seedWorkout(m, a, gone, 'wv1');
    m.pushedWorkouts.set(noVersion.id, stableStringify(workoutRow(a.id, noVersion)));
    const t = transport();
    const result = await syncRecords({
      getList: () => [a], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    expect(t.deleteWorkout).toHaveBeenCalledWith('gone', 'wv1');
    expect(m.pushedWorkouts.has('gone')).toBe(false);
    expect(m.workoutVersions.has('gone')).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ kind: 'workout', id: 'noversion', intent: 'delete', retriable: false });
  });
});

describe('client-owned results and authorization', () => {
  it('saves the client\'s own logged results through the secure RPC contract', async () => {
    const me = profile('Me');
    const w = workout('w1', '2026-12-01');
    const m = maps();
    seedClient(m, me);
    seedWorkout(m, me, w, 'wv1');
    const logged = { ...w, status: 'completed' as const, completedAt: '2026-12-01T10:00:00.000Z' };
    const t = transport();
    const result = await syncRecords({
      getList: () => [{ ...me, workouts: [logged] }], maps: m, isCoach: false,
      actor: { id: 'auth-user', clientId: me.id }, transport: t, requireActive: active
    });
    expect(result.failures).toHaveLength(0);
    expect(t.saveWorkoutResults).toHaveBeenCalledWith(
      'w1', me.id, 'wv1', expect.objectContaining({ status: 'completed' })
    );
    expect(m.workoutVersions.get('w1')).toBe('wv2');
  });

  it('refuses a result write without a server version instead of creating a workout', async () => {
    const me = profile('Me');
    const w = workout('w1', '2026-12-01');
    const m = maps();
    seedClient(m, me);
    const t = transport();
    const result = await syncRecords({
      getList: () => [{ ...me, workouts: [w] }], maps: m, isCoach: false,
      actor: { id: 'auth-user', clientId: me.id }, transport: t, requireActive: active
    });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ id: 'w1', retriable: false });
    expect(t.saveWorkoutResults).not.toHaveBeenCalled();
    expect(t.insertWorkout).not.toHaveBeenCalled();
  });
});

describe('isolation and control flow', () => {
  it('holds a locally removed client without sending a delete, and still saves an unrelated create', async () => {
    const removed = profile('Gone');
    const created = profile('New');
    const m = maps();
    seedClient(m, removed);
    const persisted: ObservedClientRow[] = [];
    const t = transport({
      readClientForCreate: async (id) => persisted.filter((r) => r.id === id),
      insertClient: async (row) => {
        persisted.push({ ...row, coach_id: 'coach-a', updated_at: 'v1' });
        return { error: null };
      }
    });
    const result = await syncRecords({
      getList: () => [created], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active
    });
    const held = result.failures.find((f) => f.id === removed.id);
    expect(held).toMatchObject({ intent: 'delete', code: '42501', retriable: false });
    expect(held!.message).toContain('safe server-side deletion');
    expect(m.pushedClients.has(created.id)).toBe(true);
  });

  it('aborts the whole round on a session change without recording a record failure', async () => {
    const a = profile('A');
    const m = maps();
    const persisted = new Map<string, ObservedClientRow>();
    let calls = 0;
    const t = transport({
      readClientForCreate: async (id) => (persisted.has(id) ? [persisted.get(id)!] : []),
      insertClient: async (row) => {
        persisted.set(row.id, { ...row, coach_id: 'coach-a', updated_at: 'v1' });
        return { error: null };
      }
    });
    await expect(syncRecords({
      getList: () => [a], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t,
      requireActive: () => {
        calls += 1;
        if (calls > 1) throw new Error(SESSION_CHANGED_MESSAGE);
      }
    })).rejects.toThrow(SESSION_CHANGED_MESSAGE);
  });

  it('does not re-attempt a record that is already held', async () => {
    const a = profile('A');
    const edited = { ...a, name: 'Renamed' };
    const m = maps();
    seedClient(m, a);
    const t = transport();
    const result = await syncRecords({
      getList: () => [edited], maps: m, isCoach: true,
      actor: { id: 'coach-a', clientId: null }, transport: t, requireActive: active,
      heldClients: new Set([a.id])
    });
    expect(result.failures).toHaveLength(0);
    expect(t.updateClient).not.toHaveBeenCalled();
  });
});

describe('pending-change accounting', () => {
  it('counts a pending record once and excludes records already held for review', () => {
    const a = profile('A');
    const m = maps();
    seedClient(m, a);
    expect(hasPendingChanges([a], m, true)).toBe(false);
    const edited = { ...a, name: 'Renamed' };
    expect(hasPendingChanges([edited], m, true)).toBe(true);
    expect(hasPendingChanges([edited], m, true, new Set([a.id]))).toBe(false);
    const w = workout('w1', '2026-12-01');
    const withWorkout = { ...a, workouts: [w] };
    seedClient(m, a);
    expect(hasPendingChanges([withWorkout], m, true)).toBe(true);
    seedWorkout(m, withWorkout, w);
    expect(hasPendingChanges([withWorkout], m, true)).toBe(false);
    expect(hasPendingChanges([{ ...withWorkout, workouts: [{ ...w, title: 'X' }] }], m, true, new Set(), new Set(['w1'])))
      .toBe(false);
  });
});
describe('shared session coach persistence', () => {
  it('isolates results-only changes from a mixed atomic plan batch', async () => {
    const delivery = profile('Delivery');
    const planner = profile('Planner');
    const results = [workout('result-1', '2026-12-01'), workout('result-2', '2026-12-02')];
    const plans = [workout('plan-1', '2026-12-03'), workout('plan-2', '2026-12-04')];
    const state = maps();
    seedClient(state, delivery);
    seedClient(state, planner);
    for (const session of results) seedWorkout(state, delivery, session);
    for (const session of plans) seedWorkout(state, planner, session);
    delivery.workouts = results.map(session => ({ ...session, status: 'completed' }));
    planner.workouts = plans.map(session => ({ ...session, title: 'Updated plan' }));
    const io = transport({
      updateWorkout: vi.fn(async () => null),
      saveWorkoutBatch: vi.fn(async () => plans.map(session => ({ workout_id: session.id, updated_version: 'plan-v2' })))
    });
    const result = await syncRecords({
      getList: () => [delivery, planner], maps: state, isCoach: true,
      actor: { id: 'shared-coach', clientId: null }, transport: io, requireActive: active
    });
    expect(result.failures).toEqual([]);
    expect(io.saveWorkoutBatch).toHaveBeenCalledTimes(1);
    expect(io.saveWorkoutBatch).toHaveBeenCalledWith(planner.workouts.map(session => ({
      ...workoutRow(planner.id, session), expected_version: 'wv1'
    })));
    expect(io.saveWorkoutResults).toHaveBeenCalledTimes(2);
    for (const session of delivery.workouts) {
      expect(state.pushedWorkouts.get(session.id)).toBe(stableStringify(workoutRow(delivery.id, session)));
    }
  });

  it('keeps a denied result unsaved without blocking another session result', async () => {
    const client = profile('Delivery');
    const first = workout('denied', '2026-12-01');
    const second = workout('allowed', '2026-12-02');
    const state = maps();
    seedClient(state, client);
    seedWorkout(state, client, first);
    seedWorkout(state, client, second);
    client.workouts = [first, second].map(session => ({ ...session, status: 'completed' }));
    const io = transport({
      updateWorkout: vi.fn(async () => null),
      saveWorkoutResults: vi.fn(async (id) => {
        if (id === 'denied') throw { code: '42501' };
        return 'wv2';
      })
    });
    const result = await syncRecords({
      getList: () => [client], maps: state, isCoach: true,
      actor: { id: 'delivery-coach', clientId: null }, transport: io, requireActive: active
    });
    expect(io.saveWorkoutBatch).not.toHaveBeenCalled();
    expect(io.saveWorkoutResults).toHaveBeenCalledTimes(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ id: 'denied', code: '42501' });
    expect(state.workoutVersions.get('denied')).toBe('wv1');
    expect(state.workoutVersions.get('allowed')).toBe('wv2');
  });

  it('saves a shared delivering coach result through the secure RPC without a direct workout update', async () => {
    const client = profile('Delivery');
    const session = workout('existing', '2026-12-01');
    const state = maps();
    seedClient(state, client);
    seedWorkout(state, client, session);
    client.workouts = [{ ...session, status: 'completed' }];
    const io = transport({
      updateWorkout: vi.fn(async () => { throw { code: '42501' }; }),
      saveWorkoutResults: vi.fn(async () => 'wv2')
    });
    const result = await syncRecords({
      getList: () => [client], maps: state, isCoach: true,
      actor: { id: 'delivering-coach', clientId: null }, transport: io, requireActive: active,
    });
    expect(result.failures).toEqual([]);
    expect(io.updateWorkout).not.toHaveBeenCalled();
    expect(io.saveWorkoutResults).toHaveBeenCalledWith(
      'existing', client.id, 'wv1', expect.objectContaining({ status: 'completed' })
    );
    expect(state.workoutVersions.get('existing')).toBe('wv2');
  });

  it('keeps plan edits on the versioned workout update path for shared contributing coaches', async () => {
    const client = profile('Planner');
    const session = workout('existing', '2026-12-01');
    const state = maps();
    seedClient(state, client);
    seedWorkout(state, client, session);
    client.workouts = [{ ...session, title: 'Updated plan' }];
    const io = transport({ updateWorkout: vi.fn(async () => 'wv2') });
    const result = await syncRecords({
      getList: () => [client], maps: state, isCoach: true,
      actor: { id: 'contributing-coach', clientId: null }, transport: io, requireActive: active,
    });
    expect(result.failures).toEqual([]);
    expect(io.updateWorkout).toHaveBeenCalledWith(
      workoutRow(client.id, client.workouts[0]), 'wv1'
    );
    expect(io.saveWorkoutResults).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves prescriptions and uses the existing secure results RPC only for results (%s)', async (resultOnly) => {
    const client = profile('Shared');
    const session = workout('existing', '2026-12-01');
    const state = maps();
    seedClient(state, client);
    seedWorkout(state, client, session);
    client.workouts = [{ ...session, status: 'completed', title: resultOnly ? session.title : 'Changed prescription' }];
    const io = transport({ updateWorkout: vi.fn(async () => null) });
    const result = await syncRecords({
      getList: () => [client], maps: state, isCoach: true,
      actor: { id: 'delivery-coach', clientId: null }, transport: io, requireActive: active,
    });
    expect(result.failures).toHaveLength(resultOnly ? 0 : 1);
    if (resultOnly) {
      expect(io.saveWorkoutResults).toHaveBeenCalledWith('existing', client.id, 'wv1', expect.objectContaining({ status: 'completed' }));
      expect(state.workoutVersions.get('existing')).toBe('wv2');
    } else {
      expect(io.saveWorkoutResults).not.toHaveBeenCalled();
      expect(state.workoutVersions.get('existing')).toBe('wv1');
    }
  });

  it('never sends several cross-client rows as independent PATCH writes in one round', async () => {
    const source = profile('MoveSource');
    const target = profile('MoveTarget');
    const first = workout('moved-1', '2026-12-01', 'First');
    const second = workout('moved-2', '2026-12-02', 'Second');
    const state = maps();
    seedClient(state, source);
    seedClient(state, target);
    seedWorkout(state, source, first);
    seedWorkout(state, source, second);
    source.workouts = [];
    target.workouts = [first, second];
    const io = transport({ updateWorkout: vi.fn(async () => 'wv2') });
    const result = await syncRecords({
      getList: () => [source, target], maps: state, isCoach: true,
      actor: { id: 'primary-coach', clientId: null }, transport: io, requireActive: active,
    });
    expect(result.failures).toHaveLength(2);
    expect(result.failures.every((failure) =>
      failure.kind === 'workout' && failure.intent === 'update' &&
      failure.code === 'PT409' && !failure.retriable &&
      failure.message.includes('Move one workout at a time between clients')
    )).toBe(true);
    expect(io.updateWorkout).not.toHaveBeenCalled();
    expect(io.saveWorkoutBatch).not.toHaveBeenCalled();
    expect(state.pushedWorkouts.get('moved-1')).toBe(
      stableStringify(workoutRow(source.id, first))
    );
    expect(state.pushedWorkouts.get('moved-2')).toBe(
      stableStringify(workoutRow(source.id, second))
    );
  });

  it('updates one moved workout individually when a cross-client move changes client_id', async () => {
    const source = profile('MoveSource');
    const target = profile('MoveTarget');
    const first = workout('moved-1', '2026-12-01', 'First');
    const second = workout('moved-2', '2026-12-02', 'Second');
    const state = maps();
    seedClient(state, source);
    seedClient(state, target);
    seedWorkout(state, source, first);
    seedWorkout(state, source, second);
    source.workouts = [second];
    target.workouts = [first];
    const io = transport({ updateWorkout: vi.fn(async () => 'wv2') });
    const result = await syncRecords({
      getList: () => [source, target], maps: state, isCoach: true,
      actor: { id: 'primary-coach', clientId: null }, transport: io, requireActive: active,
    });
    expect(result.failures).toEqual([]);
    expect(io.saveWorkoutBatch).not.toHaveBeenCalled();
    expect(io.deleteWorkout).not.toHaveBeenCalled();
    expect(io.updateWorkout).toHaveBeenCalledTimes(1);
    expect(io.updateWorkout).toHaveBeenCalledWith(workoutRow(target.id, first), 'wv1');
    expect(state.workoutVersions.get('moved-1')).toBe('wv2');
    expect(state.pushedWorkouts.get('moved-1')).toBe(stableStringify(workoutRow(target.id, first)));
  });
});
