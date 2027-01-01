import { describe, expect, it } from 'vitest';
import { createClientProfile } from '../../lib/clients';
import { blankWorkout } from '../../lib/workouts';
import type { ClientProfile, Workout, WorkoutBlock } from '../../types';
import { workoutRow, type WorkoutRow } from '../rows';
import {
  applyGroupWorkoutMove,
  GROUP_MOVE_MESSAGES,
  moveWorkoutsGroupAtomically,
  type GroupWorkoutMoveAcknowledgement,
  type GroupWorkoutMoveOutcome,
  type GroupWorkoutMovePayload,
  type GroupWorkoutMoveTransport
} from '../groupWorkoutMove';

const MON = '2026-12-21';
const TUE = '2026-12-22';
const NEXT_MON = '2026-12-28';
const NEXT_TUE = '2026-12-29';

function makeClient(name: string, id: string, workouts: Workout[] = []): ClientProfile {
  return {
    ...createClientProfile({ name, email: `${id}@example.test`, phaseNumber: 1, phaseName: 'Reposition' }),
    id,
    workouts
  };
}

function makeBlock(overrides: Partial<WorkoutBlock> = {}): WorkoutBlock {
  return {
    id: 'b-1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
    loadKg: 24, restSec: 90, notes: 'Keep the tempo',
    loggedSets: [
      { setNumber: 1, kg: null, reps: null, completed: false },
      { setNumber: 2, kg: null, reps: null, completed: false },
      { setNumber: 3, kg: null, reps: null, completed: false }
    ],
    ...overrides
  };
}

function makeWorkout(id: string, date: string, title = 'Synthetic session'): Workout {
  return { ...blankWorkout(date), id, title, blocks: [makeBlock()] };
}

type ClientState = { updated_at: string };

class SyntheticGroupServer {
  clients = new Map<string, ClientState>();
  rows = new Map<string, WorkoutRow>();
  calls: GroupWorkoutMovePayload[] = [];
  private counter = 1;
  notes = new Map<string, string>([['a', 'Private note for client a']]);
  messages = new Map<string, string>([['a', 'Private message for client a']]);
  protectedIds = new Set<string>();
  occupiedKeys = new Set<string>();
  denyPermission = false;
  conflictSecondRow = false;
  dropBeforeCommit = false;
  dropAfterCommit = false;
  readThrows = false;

  private stamp(): string {
    this.counter += 1;
    return `v${this.counter}`;
  }

  seedClient(id: string, version = 'v1'): void {
    this.clients.set(id, { updated_at: version });
    const numeric = Number(version.replace(/^v/, ''));
    if (Number.isFinite(numeric) && numeric >= this.counter) this.counter = numeric;
  }

  seed(clientId: string, workout: Workout, version?: string): void {
    const v = version ?? this.stamp();
    const numeric = Number(v.replace(/^v/, ''));
    if (Number.isFinite(numeric) && numeric >= this.counter) this.counter = numeric;
    this.rows.set(workout.id, { ...workoutRow(clientId, workout), updated_at: v });
  }

  private clone(row: WorkoutRow): WorkoutRow {
    return { ...row, data: structuredClone(row.data) };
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

  transport(): GroupWorkoutMoveTransport {
    return {
      move: async (payload) => {
        this.calls.push(structuredClone(payload));
        if (this.denyPermission) throw { code: '42501', message: 'Client unavailable' };
        const sourceClient = this.clients.get(payload.sourceClientId);
        const destinationClient = this.clients.get(payload.destinationClientId);
        if (!sourceClient || !destinationClient || payload.sourceClientId === payload.destinationClientId) {
          throw { code: '42501', message: 'Client unavailable' };
        }
        if (sourceClient.updated_at !== payload.sourceVersion ||
            destinationClient.updated_at !== payload.destinationVersion) {
          throw { code: 'PT409', message: 'Client changed. Refresh first.' };
        }
        const sorted = [...payload.moves].sort((a, b) => a.id.localeCompare(b.id));
        const staged: { row: WorkoutRow; move: GroupWorkoutMovePayload['moves'][number]; already: boolean }[] = [];
        for (let index = 0; index < sorted.length; index += 1) {
          const move = sorted[index];
          if (this.conflictSecondRow && index === 1) {
            const conflict = this.rows.get(move.id);
            if (conflict) this.rows.set(move.id, { ...conflict, updated_at: this.stamp() });
            throw { code: 'PT409', message: 'Workout changed. Refresh first.' };
          }
          const row = this.rows.get(move.id);
          if (!row) throw { code: 'PT409', message: 'Workout changed. Refresh first.' };
          const already = row.client_id === payload.destinationClientId && row.date === move.targetDate &&
            row.data.date === move.targetDate;
          if (!already && !(row.client_id === payload.sourceClientId && row.date === move.sourceDate &&
              row.updated_at === move.expectedVersion)) {
            throw { code: 'PT409', message: 'Workout changed. Refresh first.' };
          }
          if (this.protectedIds.has(move.id)) {
            throw { code: 'PT409', message: 'Workout has recorded results' };
          }
          if (this.occupiedKeys.has(`${payload.destinationClientId}:${move.targetDate}`)) {
            throw { code: '23505', message: 'Destination day occupied' };
          }
          staged.push({ row, move, already });
        }
        if (this.dropBeforeCommit) throw { status: 0, message: 'Failed to fetch' };
        const now = `v${this.counter + 1}`;
        this.counter += 1;
        const acks: GroupWorkoutMoveAcknowledgement[] = [];
        for (const entry of staged) {
          if (!entry.already) {
            const updated: WorkoutRow = {
              ...workoutRow(payload.destinationClientId, { ...entry.row.data, date: entry.move.targetDate }),
              updated_at: now
            };
            this.rows.set(entry.row.id, updated);
            acks.push({ workout_id: entry.row.id, updated_version: now });
          } else {
            acks.push({ workout_id: entry.row.id, updated_version: entry.row.updated_at ?? '' });
          }
        }
        if (this.dropAfterCommit) throw { status: 0, message: 'Failed to fetch' };
        return acks;
      },
      readWorkouts: async (ids) => {
        if (this.readThrows) throw { status: 0, message: 'Failed to fetch' };
        return ids.map((id) => this.rows.get(id)).filter((row): row is WorkoutRow => Boolean(row))
          .map((row) => this.clone(row));
      }
    };
  }
}

function attempt(
  server: SyntheticGroupServer,
  source: ClientProfile,
  destination: ClientProfile,
  pairs: { sourceDate: string; targetDate: string }[],
  options: { clientVersion?: string; readVersion?: (id: string) => string | undefined } = {}
): Promise<GroupWorkoutMoveOutcome> {
  return moveWorkoutsGroupAtomically({
    source,
    destination,
    pairs,
    getWorkoutVersion: options.readVersion ?? ((id) => server.rows.get(id)?.updated_at),
    getClientVersion: (id) => options.clientVersion && id === source.id
      ? options.clientVersion
      : server.clients.get(id)?.updated_at,
    transport: server.transport()
  });
}

describe('moveWorkoutsGroupAtomically', () => {
  it('moves several workouts in one RPC call, keeping IDs and prescriptions and leaving notes untouched', async () => {
    const first = makeWorkout('move-mon', MON, 'Move Mon');
    const second = makeWorkout('move-tue', TUE, 'Move Tue');
    const unrelated = makeWorkout('other-1', MON, 'Other client plan');
    const source = makeClient('Source', 'a', [first, second]);
    const destination = makeClient('Target', 'b', []);
    const other = makeClient('Other', 'c', [unrelated]);
    source.coachNotes = [{ id: 'note-a', date: MON, text: 'Private note for client a' }];
    destination.coachNotes = [{ id: 'note-b', date: MON, text: 'Private note for client b' }];
    const server = new SyntheticGroupServer();
    server.seedClient('a', 'v1');
    server.seedClient('b', 'v1');
    server.seedClient('c', 'v1');
    server.seed('a', first, 'v1');
    server.seed('a', second, 'v1');
    server.seed('c', unrelated, 'v1');
    const notesBefore = JSON.stringify([...server.notes]);
    const messagesBefore = JSON.stringify([...server.messages]);
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const outcome = await attempt(server, source, destination, [
      { sourceDate: TUE, targetDate: NEXT_TUE },
      { sourceDate: MON, targetDate: NEXT_MON }
    ]);

    expect(outcome.status).toBe('moved');
    if (outcome.status !== 'moved') return;
    expect(outcome.workouts.map((entry) => entry.workout.id)).toEqual(['move-mon', 'move-tue']);
    expect(outcome.workouts.every((entry) => entry.version === 'v2')).toBe(true);
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0].moves.map((move) => move.id)).toEqual(['move-mon', 'move-tue']);
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    expect(server.rowsFor('a')).toEqual([]);
    expect(server.rowsFor('b').map((row) => [row.id, row.date, row.updated_at])).toEqual([
      ['move-mon', NEXT_MON, 'v2'],
      ['move-tue', NEXT_TUE, 'v2']
    ]);
    expect(server.rows.get('move-mon')?.data).toEqual({ ...first, date: NEXT_MON });
    expect(server.rows.get('move-tue')?.data).toEqual({ ...second, date: NEXT_TUE });
    expect(server.rowsFor('c')).toEqual([server.rows.get('other-1')]);
    expect(server.rows.size).toBe(3);
    expect(JSON.stringify(outcome.workouts)).not.toContain('Private note');
    expect(JSON.stringify([...server.notes])).toBe(notesBefore);
    expect(JSON.stringify([...server.messages])).toBe(messagesBefore);
    const local = applyGroupWorkoutMove(
      [source, destination, other], 'a', 'b', outcome.workouts.map((entry) => entry.workout)
    );
    const fresh = server.freshClients([source, destination, other]);
    expect(local.map((client) => JSON.stringify(client.workouts))).toEqual(
      fresh.map((client) => JSON.stringify(client.workouts))
    );
  });

  it('sends nothing when any selected workout is protected (weight-only load included)', async () => {
    const planned = makeWorkout('planned', MON);
    const weightOnly = makeWorkout('weight-only', TUE);
    weightOnly.blocks = [makeBlock({
      loggedSets: [{ setNumber: 1, kg: 40, reps: null, completed: false }]
    })];
    const source = makeClient('Source', 'a', [planned, weightOnly]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticGroupServer();
    server.seedClient('a', 'v1');
    server.seedClient('b', 'v1');
    server.seed('a', planned, 'v1');
    server.seed('a', weightOnly, 'v1');

    const outcome = await attempt(server, source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ]);

    expect(outcome).toEqual({
      status: 'blocked',
      blockers: [{ sourceDate: TUE, targetDate: NEXT_TUE, reason: 'source-protected' }]
    });
    expect(server.calls).toEqual([]);
    expect(server.rowsFor('a').map((row) => row.id)).toEqual(['planned', 'weight-only']);
    expect(server.rowsFor('b')).toEqual([]);
  });

  it('rolls back the whole batch when the second row conflicts or a protected row is reported', async () => {
    const first = makeWorkout('move-mon', MON);
    const second = makeWorkout('move-tue', TUE);
    const source = makeClient('Source', 'a', [first, second]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticGroupServer();
    server.seedClient('a', 'v1');
    server.seedClient('b', 'v1');
    server.seed('a', first, 'v1');
    server.seed('a', second, 'v1');
    server.conflictSecondRow = true;

    const outcome = await attempt(server, source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ]);

    expect(outcome).toEqual({
      status: 'failed', code: 'stale', message: GROUP_MOVE_MESSAGES.stale
    });
    expect(server.rowsFor('a').map((row) => [row.id, row.date])).toEqual([
      ['move-mon', MON], ['move-tue', TUE]
    ]);
    expect(server.rowsFor('b')).toEqual([]);
    expect(server.calls).toHaveLength(1);

    const secondServer = new SyntheticGroupServer();
    secondServer.seedClient('a', 'v1');
    secondServer.seedClient('b', 'v1');
    secondServer.seed('a', first, 'v1');
    secondServer.seed('a', second, 'v1');
    secondServer.protectedIds.add('move-tue');
    const protectedOutcome = await attempt(secondServer, source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ]);
    expect(protectedOutcome).toEqual({
      status: 'failed', code: 'protected', message: GROUP_MOVE_MESSAGES.protected
    });
    expect(secondServer.rowsFor('a').map((row) => row.id)).toEqual(['move-mon', 'move-tue']);
    expect(secondServer.rowsFor('b')).toEqual([]);
  });

  it('refuses an occupied destination, stale client, revoked permission and missing version without local changes', async () => {
    const first = makeWorkout('move-mon', MON);
    const source = makeClient('Source', 'a', [first]);
    const destination = makeClient('Target', 'b', []);
    const makeServer = () => {
      const server = new SyntheticGroupServer();
      server.seedClient('a', 'v1');
      server.seedClient('b', 'v1');
      server.seed('a', first, 'v1');
      return server;
    };
    const pairs = [{ sourceDate: MON, targetDate: NEXT_MON }];

    const occupied = makeServer();
    occupied.occupiedKeys.add('b:' + NEXT_MON);
    expect(await attempt(occupied, source, destination, pairs)).toEqual({
      status: 'failed', code: 'occupied', message: GROUP_MOVE_MESSAGES.occupied
    });
    expect(occupied.rowsFor('a').map((row) => row.id)).toEqual(['move-mon']);
    expect(occupied.rowsFor('b')).toEqual([]);

    const staleClient = makeServer();
    expect(await attempt(staleClient, source, destination, pairs, { clientVersion: 'v-old' })).toEqual({
      status: 'failed', code: 'stale', message: GROUP_MOVE_MESSAGES.stale
    });
    expect(staleClient.rowsFor('a').map((row) => row.id)).toEqual(['move-mon']);

    const denied = makeServer();
    denied.denyPermission = true;
    expect(await attempt(denied, source, destination, pairs)).toEqual({
      status: 'failed', code: 'forbidden', message: GROUP_MOVE_MESSAGES.forbidden
    });
    expect(denied.rowsFor('a').map((row) => row.id)).toEqual(['move-mon']);
    expect(denied.rowsFor('b')).toEqual([]);

    const missingVersion = makeServer();
    expect(await attempt(missingVersion, source, destination, pairs, { readVersion: () => undefined })).toEqual({
      status: 'failed', code: 'unsaved', message: GROUP_MOVE_MESSAGES.unsaved
    });
    expect(missingVersion.calls).toEqual([]);
  });

  it('distinguishes a network drop before commit from a response lost after commit', async () => {
    const first = makeWorkout('move-mon', MON);
    const second = makeWorkout('move-tue', TUE);
    const source = makeClient('Source', 'a', [first, second]);
    const destination = makeClient('Target', 'b', []);
    const pairs = [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ];

    const before = new SyntheticGroupServer();
    before.seedClient('a', 'v1');
    before.seedClient('b', 'v1');
    before.seed('a', first, 'v1');
    before.seed('a', second, 'v1');
    before.dropBeforeCommit = true;
    expect(await attempt(before, source, destination, pairs)).toEqual({
      status: 'failed', code: 'network', message: GROUP_MOVE_MESSAGES.network
    });
    expect(before.rowsFor('a').map((row) => row.id)).toEqual(['move-mon', 'move-tue']);
    expect(before.rowsFor('b')).toEqual([]);

    const after = new SyntheticGroupServer();
    after.seedClient('a', 'v1');
    after.seedClient('b', 'v1');
    after.seed('a', first, 'v1');
    after.seed('a', second, 'v1');
    after.dropAfterCommit = true;
    const recovered = await attempt(after, source, destination, pairs);
    expect(recovered.status).toBe('moved');
    if (recovered.status !== 'moved') return;
    expect(recovered.workouts.map((entry) => entry.workout.id)).toEqual(['move-mon', 'move-tue']);
    expect(recovered.workouts.every((entry) => entry.version === 'v2')).toBe(true);
    expect(after.rowsFor('a')).toEqual([]);
    expect(after.rowsFor('b').map((row) => [row.id, row.date, row.updated_at])).toEqual([
      ['move-mon', NEXT_MON, 'v2'],
      ['move-tue', NEXT_TUE, 'v2']
    ]);
    expect(after.rows.size).toBe(2);
  });

  it('reports ambiguous without local success when both the response and readback fail', async () => {
    const first = makeWorkout('move-mon', MON);
    const second = makeWorkout('move-tue', TUE);
    const source = makeClient('Source', 'a', [first, second]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticGroupServer();
    server.seedClient('a', 'v1');
    server.seedClient('b', 'v1');
    server.seed('a', first, 'v1');
    server.seed('a', second, 'v1');
    server.dropAfterCommit = true;
    server.readThrows = true;
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const outcome = await attempt(server, source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ]);

    expect(outcome).toEqual({
      status: 'failed', code: 'ambiguous', message: GROUP_MOVE_MESSAGES.ambiguous
    });
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    expect(server.rows.size).toBe(2);
    expect(server.rowsFor('a')).toEqual([]);
    expect(server.rowsFor('b').map((row) => row.id)).toEqual(['move-mon', 'move-tue']);
  });

  it('is idempotent on an exact repeated request and keeps one row per workout', async () => {
    const first = makeWorkout('move-mon', MON);
    const second = makeWorkout('move-tue', TUE);
    const source = makeClient('Source', 'a', [first, second]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticGroupServer();
    server.seedClient('a', 'v1');
    server.seedClient('b', 'v1');
    server.seed('a', first, 'v1');
    server.seed('a', second, 'v1');
    const pairs = [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ];

    const firstOutcome = await attempt(server, source, destination, pairs);
    const secondOutcome = await attempt(server, source, destination, pairs, { readVersion: () => 'v1' });

    expect(firstOutcome).toEqual(secondOutcome);
    expect(server.rows.size).toBe(2);
    expect(server.rowsFor('b').map((row) => [row.id, row.date, row.updated_at])).toEqual([
      ['move-mon', NEXT_MON, 'v2'],
      ['move-tue', NEXT_TUE, 'v2']
    ]);
    expect(server.rowsFor('a')).toEqual([]);
  });

  it('does not mutate local profiles before the request resolves and a fresh session sees the committed batch', async () => {
    const first = makeWorkout('move-mon', MON);
    const second = makeWorkout('move-tue', TUE);
    const source = makeClient('Source', 'a', [first, second]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticGroupServer();
    server.seedClient('a', 'v1');
    server.seedClient('b', 'v1');
    server.seed('a', first, 'v1');
    server.seed('a', second, 'v1');
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);
    const baseTransport = server.transport();
    let releaseCommit: (() => void) | undefined;
    let releaseResponse: (() => void) | undefined;
    const gated: GroupWorkoutMoveTransport = {
      move: async (payload) => {
        await new Promise<void>((resolve) => { releaseCommit = resolve; });
        const result = await baseTransport.move(payload);
        await new Promise<void>((resolve) => { releaseResponse = resolve; });
        return result;
      },
      readWorkouts: baseTransport.readWorkouts
    };
    const pending = moveWorkoutsGroupAtomically({
      source,
      destination,
      pairs: [
        { sourceDate: MON, targetDate: NEXT_MON },
        { sourceDate: TUE, targetDate: NEXT_TUE }
      ],
      getWorkoutVersion: (id) => server.rows.get(id)?.updated_at,
      getClientVersion: (id) => server.clients.get(id)?.updated_at,
      transport: gated
    });
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(server.rowsFor('a').map((row) => row.id)).toEqual(['move-mon', 'move-tue']);
    releaseCommit?.();
    for (let i = 0; i < 20 && server.rowsFor('a').length > 0; i += 1) await Promise.resolve();
    for (let i = 0; i < 20 && !releaseResponse; i += 1) await Promise.resolve();
    expect(server.rowsFor('a')).toEqual([]);
    expect(server.rowsFor('b').map((row) => row.id)).toEqual(['move-mon', 'move-tue']);
    const fresh = server.freshClients([source, destination]);
    expect(fresh[0].workouts).toEqual([]);
    expect(fresh[1].workouts?.map((workout) => [workout.id, workout.date])).toEqual([
      ['move-mon', NEXT_MON], ['move-tue', NEXT_TUE]
    ]);
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    releaseResponse?.();
    const outcome = await pending;
    expect(outcome.status).toBe('moved');
    expect(JSON.stringify(source)).toBe(sourceBefore);
  });

  it('never claims success for an incomplete acknowledgement without exact readback', async () => {
    const first = makeWorkout('move-mon', MON);
    const second = makeWorkout('move-tue', TUE);
    const source = makeClient('Source', 'a', [first, second]);
    const destination = makeClient('Target', 'b', []);
    const server = new SyntheticGroupServer();
    server.seedClient('a', 'v1');
    server.seedClient('b', 'v1');
    server.seed('a', first, 'v1');
    server.seed('a', second, 'v1');
    const base = server.transport();
    const transport: GroupWorkoutMoveTransport = {
      move: async (payload) => {
        const acks = await base.move(payload);
        return acks ? acks.slice(0, 1) : acks;
      },
      readWorkouts: base.readWorkouts
    };
    const outcome = await moveWorkoutsGroupAtomically({
      source,
      destination,
      pairs: [
        { sourceDate: MON, targetDate: NEXT_MON },
        { sourceDate: TUE, targetDate: NEXT_TUE }
      ],
      getWorkoutVersion: (id) => server.rows.get(id)?.updated_at,
      getClientVersion: (id) => server.clients.get(id)?.updated_at,
      transport
    });
    // Full exact readback confirms both rows moved, so this is safe success.
    expect(outcome.status).toBe('moved');
    if (outcome.status !== 'moved') return;
    expect(outcome.workouts.map((entry) => entry.workout.id)).toEqual(['move-mon', 'move-tue']);

    const broken = new SyntheticGroupServer();
    broken.seedClient('a', 'v1');
    broken.seedClient('b', 'v1');
    broken.seed('a', first, 'v1');
    broken.seed('a', second, 'v1');
    const brokenOutcome = await moveWorkoutsGroupAtomically({
      source,
      destination,
      pairs: [{ sourceDate: MON, targetDate: NEXT_MON }],
      getWorkoutVersion: () => 'v1',
      getClientVersion: (id) => broken.clients.get(id)?.updated_at,
      transport: {
        move: async () => null,
        readWorkouts: async () => []
      }
    });
    expect(brokenOutcome).toEqual({
      status: 'failed', code: 'ambiguous', message: GROUP_MOVE_MESSAGES.ambiguous
    });
    expect(broken.rowsFor('a').map((row) => row.id)).toEqual(['move-mon', 'move-tue']);
  });
});
