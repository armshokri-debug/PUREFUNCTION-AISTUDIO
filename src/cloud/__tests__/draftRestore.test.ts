import { describe, expect, it } from 'vitest';
import { planDraftRestore } from '../draftRestore';
import { clientRow, workoutRow } from '../rows';
import type { ClientProfile, Workout } from '../../types';
import type { PendingClientDraft, PendingDrafts, PendingWorkoutDraft } from '../draftRecovery';

const profile = (id: string, over: Partial<ClientProfile> = {}): ClientProfile => ({
  id,
  name: `Client ${id}`,
  email: `${id}@example.com`,
  avatarId: 'a',
  phaseNumber: 1,
  phaseName: 'Reposition',
  currentWeek: 1,
  adherenceCompleted: 0,
  adherenceTotal: 0,
  nextAssessmentDays: 0,
  unreadMessages: 0,
  inBody: {
    weight: 0, skeletalMuscleMass: 0, bodyFatMass: 0, bodyFatPercent: 0, visceralFatLevel: null,
    bmr: 0, inBodyScore: 0,
    segments: { leftArm: 0, rightArm: 0, trunk: 0, leftLeg: 0, rightLeg: 0 },
    printoutUploaded: false
  },
  rom: [],
  priTests: [],
  gaitPosture: [],
  strengthTests: [],
  videos: [],
  progressHistory: [],
  monthlyReports: { 1: null as never, 2: null as never, 3: null as never },
  workouts: [],
  ...over
}) as ClientProfile;

const workout = (id: string, date: string, over: Partial<Workout> = {}): Workout => ({
  id, date, title: `Session ${id}`, focus: '', status: 'planned',
  blocks: [{ id: `b-${id}`, exerciseId: 'ex-1', name: 'Squat', sets: 3, reps: '8', loadKg: 20, restSec: 90, notes: '', loggedSets: [] }],
  ...over
});

// JSON.stringify round trip is enough here; the planner does not care about
// key order, only that the row parses back to the right shape.
const stable = (value: unknown) => JSON.stringify(value);

const clientEntry = (c: ClientProfile, version?: string): PendingClientDraft =>
  ({ id: c.id, row: stable(clientRow(c)), version });
const workoutEntry = (clientId: string, w: Workout, version?: string): PendingWorkoutDraft =>
  ({ id: w.id, clientId, row: stable(workoutRow(clientId, w)), version });

const draft = (clients: PendingClientDraft[], workouts: PendingWorkoutDraft[]): PendingDrafts =>
  ({ version: 1, userId: 'user-a', savedAt: Date.now(), clients, workouts });

describe('draft restore planning', () => {
  it('applies a version-matched local edit and skips a stale one', () => {
    const c = profile('c1');
    const edited = profile('c1', { name: 'Renamed on this device' });
    const roster = [c];
    const versions = new Map([['c1', 'v2']]);
    const fresh = draft([clientEntry(edited, 'v2')], []);
    const plan = planDraftRestore(fresh, roster, { clientVersions: versions, workoutVersions: new Map() });
    expect(plan.clients).toHaveLength(1);
    expect(plan.clients[0].data.name).toBe('Renamed on this device');
    expect(plan.skipped).toBe(0);

    // The server moved on while this device was away: the draft is stale and
    // must never be applied or auto-retried.
    const stale = draft([clientEntry(edited, 'v1')], []);
    const stalePlan = planDraftRestore(stale, roster, { clientVersions: versions, workoutVersions: new Map() });
    expect(stalePlan.clients).toHaveLength(0);
    expect(stalePlan.skipped).toBe(1);
  });

  it('restores an unacknowledged create, never a remotely deleted record', () => {
    const created = profile('c-new');
    const plan = planDraftRestore(
      draft([clientEntry(created)], []),
      [profile('c1')],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: new Map() }
    );
    expect(plan.creates).toHaveLength(1);
    expect(plan.creates[0].id).toBe('c-new');
    expect(plan.skipped).toBe(0);

    // The same id was acknowledged before but is absent now: deleted elsewhere.
    const acknowledged = profile('c-deleted');
    const deletedPlan = planDraftRestore(
      draft([clientEntry(acknowledged, 'v3')], []),
      [profile('c1')],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: new Map() }
    );
    expect(deletedPlan.creates).toHaveLength(0);
    expect(deletedPlan.skipped).toBe(1);
  });

  it('applies a version-matched workout edit, skips a stale one and a versionless one', () => {
    const c = profile('c1', { workouts: [workout('w1', '2026-12-11')] });
    const edited = workout('w1', '2026-12-11', { status: 'completed', completedAt: '2026-12-11T09:00:00Z' });
    const versions = new Map([['w1', 'wv5']]);
    const plan = planDraftRestore(
      draft([], [workoutEntry('c1', edited, 'wv5')]),
      [c],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: versions }
    );
    expect(plan.workoutEdits).toHaveLength(1);
    expect(plan.workoutEdits[0].data.status).toBe('completed');
    expect(plan.skipped).toBe(0);

    const stalePlan = planDraftRestore(
      draft([], [workoutEntry('c1', edited, 'wv1')]),
      [c],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: versions }
    );
    expect(stalePlan.workoutEdits).toHaveLength(0);
    expect(stalePlan.skipped).toBe(1);

    const versionlessPlan = planDraftRestore(
      draft([], [workoutEntry('c1', edited)]),
      [c],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: versions }
    );
    expect(versionlessPlan.workoutEdits).toHaveLength(0);
    expect(versionlessPlan.skipped).toBe(1);
  });

  it('inserts a pending workout only when the date is free and the parent exists', () => {
    const c = profile('c1', { workouts: [workout('w1', '2026-12-10')] });
    const planned = workout('w2', '2026-12-11');
    const plan = planDraftRestore(
      draft([], [workoutEntry('c1', planned)]),
      [c],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: new Map([['w1', 'wv1']]) }
    );
    expect(plan.workoutInserts).toHaveLength(1);
    expect(plan.skipped).toBe(0);

    // Concurrency: another device scheduled a workout into the same slot while
    // this session was gone. The draft must not create a duplicate session.
    const occupied = profile('c1', { workouts: [workout('w1', '2026-12-10'), workout('w9', '2026-12-11')] });
    const duplicatePlan = planDraftRestore(
      draft([], [workoutEntry('c1', planned)]),
      [occupied],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: new Map() }
    );
    expect(duplicatePlan.workoutInserts).toHaveLength(0);
    expect(duplicatePlan.skipped).toBe(1);
  });

  it('skips workouts whose parent is neither in the roster nor restored, and keeps them when the parent is restored in the same plan', () => {
    const created = profile('c-new');
    const planned = workout('w2', '2026-12-11');
    const orphan = planDraftRestore(
      draft([], [workoutEntry('c-missing', planned)]),
      [profile('c1')],
      { clientVersions: new Map(), workoutVersions: new Map() }
    );
    expect(orphan.workoutInserts).toHaveLength(0);
    expect(orphan.skipped).toBe(1);

    const attached = planDraftRestore(
      draft([clientEntry(created)], [workoutEntry('c-new', planned)]),
      [profile('c1')],
      { clientVersions: new Map(), workoutVersions: new Map() }
    );
    expect(attached.creates).toHaveLength(1);
    expect(attached.workoutInserts).toHaveLength(1);
    expect(attached.workoutInserts[0].client_id).toBe('c-new');
    expect(attached.skipped).toBe(0);
  });

  it('skips unreadable or mismatched entries instead of guessing', () => {
    const c = profile('c1');
    const broken = draft(
      [
        { id: 'c1', row: '{not json', version: 'v1' },
        { id: 'c1', row: JSON.stringify({ id: 'other', email: 'c1@example.com', data: {} }), version: 'v1' },
        clientEntry(c, 'v1')
      ],
      [{ id: 'w1', clientId: 'wrong', row: JSON.stringify({ id: 'w1', client_id: 'c1', date: '2026-12-11', data: {} }), version: 'wv' }]
    );
    const plan = planDraftRestore(broken, [c], {
      clientVersions: new Map([['c1', 'v1']]),
      workoutVersions: new Map()
    });
    expect(plan.clients).toHaveLength(1);
    expect(plan.creates).toHaveLength(0);
    expect(plan.workoutEdits).toHaveLength(0);
    expect(plan.workoutInserts).toHaveLength(0);
    expect(plan.skipped).toBe(3);
  });

  it('never plans a deletion: a locally removed record stays out of the plan and the roster is untouched', () => {
    const kept = profile('c1');
    const gone = profile('c-gone', { name: 'Removed locally' });
    const plan = planDraftRestore(
      draft([clientEntry(kept, 'v1'), clientEntry(gone, 'v9')], []),
      [kept],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: new Map() }
    );
    expect(plan.clients.map((r) => r.id)).toEqual(['c1']);
    expect(plan.creates).toHaveLength(0);
    expect(plan.skipped).toBe(1);
  });

  it('never resurrects a previously acknowledged workout that no longer exists on the server', () => {
    const c = profile('c1');
    const deleted = workout('w-gone', '2026-12-11');
    const plan = planDraftRestore(
      draft([], [workoutEntry('c1', deleted, 'wv1')]),
      [c],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: new Map() }
    );
    // It was acknowledged before (version stored) but is absent now: it was
    // deleted elsewhere. Neither an edit nor a re-insert may apply.
    expect(plan.workoutEdits).toHaveLength(0);
    expect(plan.workoutInserts).toHaveLength(0);
    expect(plan.skipped).toBe(1);
  });

  it('rejects workout entries whose stored identity does not match the entry', () => {
    const c = profile('c1', { workouts: [workout('w1', '2026-12-11')] });
    const versions = new Map([['w1', 'wv1']]);
    const context = { clientVersions: new Map([['c1', 'v1']]), workoutVersions: versions };
    // The stored row's client_id disagrees with the draft entry's client.
    const wrongClient = planDraftRestore(
      draft([], [{ id: 'w1', clientId: 'c2', row: stable(workoutRow('c1', workout('w1', '2026-12-11'))), version: 'wv1' }]),
      [c, profile('c2')],
      context
    );
    expect(wrongClient.workoutEdits).toHaveLength(0);
    expect(wrongClient.workoutInserts).toHaveLength(0);
    expect(wrongClient.skipped).toBe(1);
    // The stored row's id disagrees with the draft entry's id.
    const wrongId = planDraftRestore(
      draft([], [{ id: 'w-other', clientId: 'c1', row: stable(workoutRow('c1', workout('w1', '2026-12-11'))), version: 'wv1' }]),
      [c],
      context
    );
    expect(wrongId.workoutEdits).toHaveLength(0);
    expect(wrongId.skipped).toBe(1);
  });

  it('rejects a version-matched edit when the server copy moved to another client or another date', () => {
    const edited = workout('w1', '2026-12-11');
    const versions = new Map([['w1', 'wv1']]);
    // Ownership moved: the server copy now belongs to c2, the draft to c1.
    const moved = profile('c2', { workouts: [workout('w1', '2026-12-11')] });
    const ownershipPlan = planDraftRestore(
      draft([], [workoutEntry('c1', edited, 'wv1')]),
      [profile('c1'), moved],
      { clientVersions: new Map([['c1', 'v1'], ['c2', 'v1']]), workoutVersions: versions }
    );
    expect(ownershipPlan.workoutEdits).toHaveLength(0);
    expect(ownershipPlan.workoutInserts).toHaveLength(0);
    expect(ownershipPlan.skipped).toBe(1);
    // The date moved: the server copy now sits on a different day.
    const rescheduled = profile('c1', { workouts: [workout('w1', '2026-12-12')] });
    const datePlan = planDraftRestore(
      draft([], [workoutEntry('c1', edited, 'wv1')]),
      [rescheduled],
      { clientVersions: new Map([['c1', 'v1']]), workoutVersions: versions }
    );
    expect(datePlan.workoutEdits).toHaveLength(0);
    expect(datePlan.workoutInserts).toHaveLength(0);
    expect(datePlan.skipped).toBe(1);
  });
});
