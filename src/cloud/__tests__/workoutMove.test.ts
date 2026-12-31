import { describe, expect, it } from 'vitest';
import { createClientProfile } from '../../lib/clients';
import { blankWorkout } from '../../lib/workouts';
import type { ClientProfile, Workout, WorkoutBlock } from '../../types';
import { workoutRow, type WorkoutRow } from '../rows';
import {
  applyWorkoutMove,
  moveWorkoutAtomically,
  WORKOUT_MOVE_MESSAGES,
  type WorkoutMoveOutcome,
  type WorkoutMoveTransport
} from '../workoutMove';

const MON = '2026-12-21';
const TUE = '2026-12-22';
const NEXT_MON = '2026-12-28';

function makeClient(name: string, id: string, workouts: Workout[] = []): ClientProfile {
  return {
    ...createClientProfile({ name, email: `${id}@example.test`, phaseNumber: 1, phaseName: 'Reposition' }),
    id,
    workouts
  };
}

function makeBlock(): WorkoutBlock {
  return {
    id: 'b-1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
    loadKg: 24, restSec: 90, notes: 'Keep the tempo',
    loggedSets: [
      { setNumber: 1, kg: 24, reps: null, completed: false },
      { setNumber: 2, kg: 24, reps: null, completed: false },
      { setNumber: 3, kg: 24, reps: null, completed: false }
    ]
  };
}

function makeWorkout(id: string, date: string, title = 'Synthetic session'): Workout {
  return { ...blankWorkout(date), id, title, blocks: [makeBlock()] };
}

type RowHook = (row: WorkoutRow) => void;

/** A small synthetic server with the same atomic row rules as the app's table. */
class SyntheticServer {
  rows = new Map<string, WorkoutRow>();
  updates: string[] = [];
  notes = new Map<string, string>([['a', 'Private note for client a']]);
  messages = new Map<string, string>([['a', 'Private message for client a']]);
  private counter = 1;
  beforeUpdate?: RowHook;
  afterUpdate?: RowHook;
  denySourceUsing = false;
  denyDestination = false;
  readThrows = false;

  private clone(row: WorkoutRow): WorkoutRow {
    return { ...row, data: structuredClone(row.data) };
  }

  seed(clientId: string, workout: Workout, version?: string): void {
    const numeric = version ? Number(version.replace(/^v/, '')) : NaN;
    if (Number.isFinite(numeric) && numeric >= this.counter) this.counter = numeric;
    const v = version ?? `v${this.counter}`;
    this.rows.set(workout.id, { ...workoutRow(clientId, workout), updated_at: v });
  }

  insertExternal(clientId: string, workout: Workout, version = 'external-v1'): void {
    this.rows.set(workout.id, { ...workoutRow(clientId, workout), updated_at: version });
  }

  rowsFor(clientId: string): WorkoutRow[] {
    return [...this.rows.values()]
      .filter((row) => row.client_id === clientId)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((row) => this.clone(row));
  }

  freshClients(templates: ClientProfile[]): ClientProfile[] {
    return templates.map((client) => ({
      ...client,
      workouts: this.rowsFor(client.id).map((row) => ({ ...row.data, id: row.id, date: row.date }))
    }));
  }

  transport(): WorkoutMoveTransport {
    return {
      update: async (row, expected, sourceClientId) => {
        this.updates.push(`${row.id}:${sourceClientId}->${row.client_id}@${expected}`);
        this.beforeUpdate?.(this.clone(row));
        // RLS USING (source access) and the version filter hide a row without error.
        if (this.denySourceUsing) return null;
        // RLS WITH CHECK (destination access) aborts the statement.
        if (this.denyDestination) throw { code: '42501' };
        const current = this.rows.get(row.id);
        if (!current || current.client_id !== sourceClientId || current.updated_at !== expected) return null;
        for (const other of this.rows.values()) {
          if (other.id !== row.id && other.client_id === row.client_id && other.date === row.date) {
            throw { code: '23505' };
          }
        }
        this.counter += 1;
        const updated: WorkoutRow = { ...workoutRow(row.client_id, row.data), updated_at: `v${this.counter}` };
        this.rows.set(row.id, updated);
        this.afterUpdate?.(this.clone(updated));
        return this.clone(updated);
      },
      read: async (id) => {
        if (this.readThrows) throw { status: 0, message: 'Failed to fetch' };
        const row = this.rows.get(id);
        return row ? this.clone(row) : null;
      }
    };
  }
}

function attempt(
  server: SyntheticServer,
  source: ClientProfile,
  destination: ClientProfile,
  pairs: { sourceDate: string; targetDate: string }[],
  version?: string | ((id: string) => string | undefined)
): Promise<WorkoutMoveOutcome> {
  return moveWorkoutAtomically({
    source,
    destination,
    pairs,
    getVersion: typeof version === 'function'
      ? version
      : (id) => version ?? server.rows.get(id)?.updated_at,
    transport: server.transport()
  });
}

describe('moveWorkoutAtomically', () => {
  it('moves one planned workout with a single in-place versioned update, keeping ID and prescriptions', async () => {
    const moving = makeWorkout('moved-1', MON, 'Cross-client Move Plan');
    const unrelated = makeWorkout('other-1', MON, 'Other client plan');
    const source = makeClient('Source', 'a', [moving, makeWorkout('stay-tue', TUE)]);
    const destination = makeClient('Target', 'b', []);
    const other = makeClient('Other', 'c', [unrelated]);
    source.coachNotes = [{ id: 'note-a', date: MON, text: 'Private source client note' }];
    destination.coachNotes = [{ id: 'note-b', date: MON, text: 'Private target client note' }];
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.seed('a', source.workouts![1], 'v1');
    server.seed('c', unrelated, 'v1');
    const notesBefore = JSON.stringify([...server.notes]);
    const messagesBefore = JSON.stringify([...server.messages]);
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome.status).toBe('moved');
    if (outcome.status !== 'moved') return;
    expect(outcome.version).toBe('v2');
    expect(outcome.workout).toEqual({ ...moving, date: NEXT_MON });
    expect(outcome.workout.id).toBe('moved-1');
    // Inputs are not mutated before the caller commits.
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    // Exactly one PATCH-equivalent write: no delete, no insert, no second request.
    expect(server.updates).toEqual(['moved-1:a->b@v1']);
    const row = server.rows.get('moved-1');
    expect(row?.client_id).toBe('b');
    expect(row?.date).toBe(NEXT_MON);
    expect(row?.updated_at).toBe('v2');
    expect(row?.data).toEqual({ ...moving, date: NEXT_MON });
    expect(server.rows.size).toBe(3);
    expect(server.rowsFor('a').map((r) => r.id)).toEqual(['stay-tue']);
    expect(server.rowsFor('b').map((r) => r.id)).toEqual(['moved-1']);
    expect(server.rowsFor('c')).toEqual([server.rows.get('other-1')]);
    // No private note or message is copied into the workout or another client.
    expect(JSON.stringify(outcome.workout)).not.toContain('Private note');
    expect(JSON.stringify(outcome.workout)).not.toContain('Private source client note');
    expect(JSON.stringify([...server.notes])).toBe(notesBefore);
    expect(JSON.stringify([...server.messages])).toBe(messagesBefore);
    // Applying the confirmed outcome matches a fresh session read from the server.
    const local = applyWorkoutMove([source, destination, other], 'a', 'b', outcome.workout);
    const fresh = server.freshClients([source, destination, other]);
    expect(local.map((c) => JSON.stringify(c.workouts))).toEqual(fresh.map((c) => JSON.stringify(c.workouts)));
  });

  it('blocks a multi-workout cross-client move before any request (no partial second request)', async () => {
    const source = makeClient('Source', 'a', [makeWorkout('w1', MON), makeWorkout('w2', TUE)]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', source.workouts![0], 'v1');
    server.seed('a', source.workouts![1], 'v1');
    const before = JSON.stringify(server.rowsFor('a'));

    const outcome = await attempt(server, source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: '2026-12-29' }
    ]);

    expect(outcome).toEqual({
      status: 'blocked',
      blockers: [
        { sourceDate: MON, targetDate: NEXT_MON, reason: 'cross-client-single-only' },
        { sourceDate: TUE, targetDate: '2026-12-29', reason: 'cross-client-single-only' }
      ]
    });
    expect(server.updates).toEqual([]);
    expect(JSON.stringify(server.rowsFor('a'))).toBe(before);
    expect(server.rowsFor('b')).toEqual([]);
  });

  it('fails cleanly when the destination day is filled concurrently (unique constraint)', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.beforeUpdate = () => {
      server.insertExternal('b', makeWorkout('competitor', NEXT_MON), 'external-v1');
    };
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome).toEqual({
      status: 'failed', code: 'occupied', message: WORKOUT_MOVE_MESSAGES.occupied
    });
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    expect(server.updates).toHaveLength(1);
    expect(server.rowsFor('a').map((r) => [r.id, r.updated_at])).toEqual([['moved-1', 'v1']]);
    expect(server.rowsFor('b').map((r) => [r.id, r.updated_at])).toEqual([['competitor', 'external-v1']]);
    // Fresh session reads one row per day, no duplicate and no orphan.
    const fresh = server.freshClients([source, destination]);
    expect(fresh[0].workouts?.map((w) => w.id)).toEqual(['moved-1']);
    expect(fresh[1].workouts?.map((w) => w.id)).toEqual(['competitor']);
  });

  it('refuses the move when destination permission is revoked between preview and confirm', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.denyDestination = true;

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome).toEqual({
      status: 'failed', code: 'forbidden', message: WORKOUT_MOVE_MESSAGES.forbidden
    });
    expect(server.rowsFor('a').map((r) => [r.id, r.updated_at])).toEqual([['moved-1', 'v1']]);
    expect(server.rowsFor('b')).toEqual([]);
  });

  it('refuses silently when source access was revoked (zero matched rows, readback unchanged)', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.denySourceUsing = true;

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome).toEqual({
      status: 'failed', code: 'forbidden', message: WORKOUT_MOVE_MESSAGES.forbidden
    });
    expect(server.rowsFor('a').map((r) => r.id)).toEqual(['moved-1']);
    expect(server.rowsFor('b')).toEqual([]);
  });

  it('resolves a response lost after commit by exact readback (moved, no false failure)', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.afterUpdate = () => { throw { status: 0, message: 'Failed to fetch' }; };

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome.status).toBe('moved');
    if (outcome.status !== 'moved') return;
    expect(outcome.version).toBe('v2');
    expect(outcome.workout).toEqual({ ...moving, date: NEXT_MON });
    expect(server.rowsFor('a')).toEqual([]);
    expect(server.rowsFor('b').map((r) => [r.id, r.date, r.updated_at])).toEqual([['moved-1', NEXT_MON, 'v2']]);
    // A later retry (same stale local version) reads the committed row back as success, not duplicate.
    const retryOutcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }], 'v1');
    expect(retryOutcome).toEqual(outcome);
    expect(server.rows.size).toBe(1);
  });

  it('reports nothing moved when the network drops before commit', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.beforeUpdate = () => { throw { status: 0, message: 'Failed to fetch' }; };

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome).toEqual({
      status: 'failed', code: 'network', message: WORKOUT_MOVE_MESSAGES.network
    });
    expect(server.rowsFor('a').map((r) => [r.id, r.updated_at])).toEqual([['moved-1', 'v1']]);
    expect(server.rowsFor('b')).toEqual([]);
  });

  it('does not claim success when the network drops and the readback also fails', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.afterUpdate = () => { throw { status: 0, message: 'Failed to fetch' }; };
    server.readThrows = true;

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome).toEqual({
      status: 'failed', code: 'ambiguous', message: WORKOUT_MOVE_MESSAGES.ambiguous
    });
    // No local change is claimed; server truth is a single moved row for a fresh session.
    expect(server.rows.size).toBe(1);
    expect(server.rowsFor('a')).toEqual([]);
    expect(server.rowsFor('b').map((r) => [r.id, r.date, r.updated_at])).toEqual([['moved-1', NEXT_MON, 'v2']]);
  });

  it('leaves the server and local state untouched when the app exits mid-request', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    const sourceBefore = JSON.stringify(source);
    const transport = server.transport();
    let releaseCommit: (() => void) | undefined;
    let releaseResponse: (() => void) | undefined;
    const gatedTransport: WorkoutMoveTransport = {
      update: async (row, expected, sourceClientId) => {
        await new Promise<void>((resolve) => { releaseCommit = resolve; });
        const updated = await transport.update(row, expected, sourceClientId);
        await new Promise<void>((resolve) => { releaseResponse = resolve; });
        return updated;
      },
      read: transport.read
    };
    const pending = moveWorkoutAtomically({
      source, destination, pairs: [{ sourceDate: MON, targetDate: NEXT_MON }],
      getVersion: () => 'v1', transport: gatedTransport
    });
    // App is killed before the write reaches the server.
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(server.rowsFor('a').map((r) => r.id)).toEqual(['moved-1']);
    expect(server.rowsFor('b')).toEqual([]);
    // Disconnect the pending promise from local state; a fresh session is authoritative.
    releaseCommit?.();
    for (let i = 0; i < 20 && server.rowsFor('a').length > 0; i += 1) await Promise.resolve();
    for (let i = 0; i < 20 && !releaseResponse; i += 1) await Promise.resolve();
    // Commit happened, response never consumed (sudden exit after commit).
    expect(server.rowsFor('a')).toEqual([]);
    expect(server.rowsFor('b').map((r) => [r.id, r.date, r.updated_at])).toEqual([['moved-1', NEXT_MON, 'v2']]);
    const fresh = server.freshClients([source, destination]);
    expect(fresh[0].workouts).toEqual([]);
    expect(fresh[1].workouts?.map((w) => [w.id, w.date])).toEqual([['moved-1', NEXT_MON]]);
    expect(JSON.stringify(source)).toBe(sourceBefore);
    releaseResponse?.();
    await pending;
    expect(JSON.stringify(source)).toBe(sourceBefore);
  });

  it('refuses a stale version without writing or changing local state', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v2');

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }], 'v1');

    expect(outcome).toEqual({
      status: 'failed', code: 'stale', message: WORKOUT_MOVE_MESSAGES.stale
    });
    expect(server.rowsFor('a').map((r) => [r.id, r.updated_at])).toEqual([['moved-1', 'v2']]);
    expect(server.rowsFor('b')).toEqual([]);
  });

  it('blocks an occupied destination at preview with zero writes', async () => {
    const moving = makeWorkout('moved-1', MON);
    const occupied = makeWorkout('occupied-1', NEXT_MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', [occupied]);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');
    server.seed('b', occupied, 'v1');

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(outcome).toEqual({
      status: 'blocked',
      blockers: [{ sourceDate: MON, targetDate: NEXT_MON, reason: 'destination-occupied' }]
    });
    expect(server.updates).toEqual([]);
  });

  it('rejects a missing local version before sending any write', async () => {
    const moving = makeWorkout('moved-1', MON);
    const source = makeClient('Source', 'a', [moving]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticServer();
    server.seed('a', moving, 'v1');

    const outcome = await attempt(server, source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }], () => undefined);

    expect(outcome).toEqual({
      status: 'failed', code: 'unsaved', message: WORKOUT_MOVE_MESSAGES.unsaved
    });
    expect(server.updates).toEqual([]);
    expect(server.rowsFor('a').map((r) => r.id)).toEqual(['moved-1']);
  });
});
