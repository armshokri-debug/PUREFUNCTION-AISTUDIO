import { describe, expect, it } from 'vitest';
import { ClientProfile, SetLog, Workout, WorkoutBlock } from '../../types';
import { cloneWorkout } from '../workouts';
import {
  copyWorkoutSelection,
  isValidWorkoutDate,
  moveWorkoutSelection,
  moveWorkoutSelectionBetweenClients,
  weekSelectionPairs
} from '../workoutSelection';
import { INITIAL_CLIENTS } from '../../data/mockData';

const baseClient = { ...INITIAL_CLIENTS[0], workouts: [] } as ClientProfile;

function logged(kg: number | null, n: number, over: Partial<SetLog> = {}): SetLog {
  return { setNumber: n, kg, reps: null, completed: false, ...over };
}

function block(id: string, over: Partial<WorkoutBlock> = {}): WorkoutBlock {
  return {
    id,
    exerciseId: 'ex-goblet-squat',
    name: 'Goblet Squat',
    sets: 3,
    reps: '8-10',
    loadKg: 30,
    restSec: 90,
    notes: 'Brace before each rep',
    loggedSets: [logged(30, 1), logged(30, 2), logged(30, 3)],
    ...over
  };
}

function wo(date: string, over: Partial<Workout> = {}): Workout {
  return {
    id: `w-${date}`,
    date,
    title: 'Lower Strength',
    focus: 'Strength',
    coachNotes: 'Keep the tempo',
    durationMin: 45,
    status: 'planned',
    blocks: [block(`b-${date}`)],
    ...over
  };
}

function client(id: string, workouts: Workout[]): ClientProfile {
  return { ...baseClient, id, name: `Client ${id}`, workouts };
}

/* 2026-12-21 is a Monday; 2027-01-04 is the Monday of the first week of 2027. */
const MON = '2026-12-21';
const TUE = '2026-12-22';
const WED = '2026-12-23';
const NEXT_MON = '2026-12-28';
const NEXT_TUE = '2026-12-29';
const NEXT_WED = '2026-12-30';

describe('isValidWorkoutDate', () => {
  it('accepts only real calendar days in ISO form', () => {
    expect(isValidWorkoutDate('2026-12-21')).toBe(true);
    expect(isValidWorkoutDate('2026-02-30')).toBe(false);
    expect(isValidWorkoutDate('2026-02-29')).toBe(false);
    expect(isValidWorkoutDate('2028-02-29')).toBe(true);
    expect(isValidWorkoutDate('2026-2-1')).toBe(false);
    expect(isValidWorkoutDate('')).toBe(false);
  });
});

describe('weekSelectionPairs', () => {
  it('maps selected weekdays onto an arbitrary target week, normalised to Monday', () => {
    expect(weekSelectionPairs([WED, MON], MON, '2026-12-30')).toEqual([
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: WED, targetDate: NEXT_WED }
    ]);
    expect(weekSelectionPairs([MON, WED], MON, MON)).toEqual([
      { sourceDate: MON, targetDate: MON },
      { sourceDate: WED, targetDate: WED }
    ]);
  });

  it('crosses month and year boundaries by weekday', () => {
    expect(weekSelectionPairs([MON, WED], MON, '2027-01-06')).toEqual([
      { sourceDate: MON, targetDate: '2027-01-04' },
      { sourceDate: WED, targetDate: '2027-01-06' }
    ]);
  });

  it('deduplicates source dates and ignores dates outside the source week', () => {
    expect(weekSelectionPairs([WED, WED, '2026-12-20', '2026-12-28', 'bad'], MON, NEXT_MON)).toEqual([
      { sourceDate: WED, targetDate: NEXT_WED }
    ]);
  });

  it('returns no pairs for an invalid week start', () => {
    expect(weekSelectionPairs([MON], 'bad', NEXT_MON)).toEqual([]);
    expect(weekSelectionPairs([MON], MON, '2026-02-30')).toEqual([]);
  });
});

describe('copyWorkoutSelection', () => {
  it('copies one workout as an independent planned clone with every prescription intact', () => {
    const sourceWorkout: Workout = wo(MON, {
      id: 'src-mon',
      title: 'Lower A',
      focus: 'Strength',
      coachNotes: 'Own the tempo',
      durationMin: 50,
      status: 'completed',
      completedAt: '2026-12-21T18:00:00.000Z',
      sessionRpe: 8,
      clientFeedback: 'Felt strong',
      blocks: [
        block('src-b1', {
          loggedSets: [logged(32, 1, { reps: 10, completed: true }), logged(32, 2, { reps: 9, completed: true })],
          rpe: 8,
          pain: false,
          clientNote: 'Good'
        }),
        block('src-b2', {
          exerciseId: 'ex-push-up',
          name: 'Push-up',
          supersetWithPrevious: true,
          sets: 2,
          reps: '30s',
          loadKg: 0,
          restSec: 45,
          notes: 'Slow lowering',
          loggedSets: [logged(0, 1, { durationSec: 30, completed: true }), logged(0, 2)]
        })
      ]
    });
    const source = client('a', [sourceWorkout, wo(WED, { id: 'src-wed' })]);
    const before = JSON.stringify(source);

    const result = copyWorkoutSelection(source, source, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(result.changed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.blockers).toEqual([]);
    expect(JSON.stringify(source)).toBe(before);
    expect(result.client).not.toBe(source);

    const copy = result.client.workouts?.find((w) => w.date === NEXT_MON);
    expect(copy).toBeDefined();
    expect(copy!.id).not.toBe(sourceWorkout.id);
    expect(copy!.date).toBe(NEXT_MON);
    expect(copy!.title).toBe(sourceWorkout.title);
    expect(copy!.focus).toBe(sourceWorkout.focus);
    expect(copy!.coachNotes).toBe(sourceWorkout.coachNotes);
    expect(copy!.durationMin).toBe(sourceWorkout.durationMin);
    expect(copy!.status).toBe('planned');
    expect(copy!.completedAt).toBeUndefined();
    expect(copy!.sessionRpe).toBeUndefined();
    expect(copy!.clientFeedback).toBeUndefined();
    expect(copy!.blocks).toHaveLength(2);
    expect(copy!.blocks[0].id).not.toBe('src-b1');
    expect(copy!.blocks[1].id).not.toBe('src-b2');
    expect(copy!.blocks[0].id).not.toBe(copy!.blocks[1].id);
    expect(copy!.blocks.map((b) => [
      b.exerciseId, b.name, b.sets, b.reps, b.loadKg, b.restSec, b.notes, b.supersetWithPrevious ?? false
    ])).toEqual([
      ['ex-goblet-squat', 'Goblet Squat', 3, '8-10', 30, 90, 'Brace before each rep', false],
      ['ex-push-up', 'Push-up', 2, '30s', 0, 45, 'Slow lowering', true]
    ]);
    expect(copy!.blocks[0].loggedSets).toHaveLength(3);
    expect(copy!.blocks[0].loggedSets.every((s) => !s.completed && s.reps === null && s.kg === 30)).toBe(true);
    expect(copy!.blocks[0].loggedSets.some((s) => s.durationSec != null)).toBe(false);
    expect(copy!.blocks[0].rpe).toBeUndefined();
    expect(copy!.blocks[0].pain).toBeUndefined();
    expect(copy!.blocks[0].clientNote).toBeUndefined();
    expect(copy!.blocks[1].loggedSets).toHaveLength(2);
    expect(copy!.blocks[1].loggedSets.every((s) => !s.completed && s.reps === null && s.kg === null)).toBe(true);
    // The source day is untouched byte-for-byte.
    expect(JSON.stringify(result.client.workouts?.find((w) => w.date === MON)))
      .toBe(JSON.stringify(sourceWorkout));
  });

  it('skips an occupied planned target and leaves it byte-for-byte', () => {
    const source = client('a', [wo(MON, { id: 'src-mon' })]);
    const existingPlan = wo(NEXT_MON, { id: 'dest-existing', title: 'Coach plan', blocks: [block('dest-b')] });
    const destination = client('b', [existingPlan]);
    const before = JSON.stringify(destination);

    const result = copyWorkoutSelection(source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(result.changed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.blockers).toEqual([
      { sourceDate: MON, targetDate: NEXT_MON, reason: 'destination-occupied' }
    ]);
    expect(JSON.stringify(result.client)).toBe(before);
    expect(result.client).toBe(destination);
  });

  it('skips a target with recorded results or only edited loads, preserving every result', () => {
    const source = client('a', [wo(MON, { id: 'src-mon' }), wo(TUE, { id: 'src-tue' })]);
    const completed = wo(NEXT_MON, {
      id: 'dest-completed',
      status: 'completed',
      completedAt: '2026-12-28T18:00:00.000Z',
      sessionRpe: 7,
      clientFeedback: 'Solid',
      blocks: [block('dest-cb', {
        loggedSets: [logged(32, 1, { reps: 10, completed: true })],
        rpe: 8
      })]
    });
    const edited = wo(NEXT_TUE, {
      id: 'dest-edited',
      blocks: [block('dest-eb', {
        loadKg: 30,
        loggedSets: [logged(40, 1), logged(40, 2), logged(40, 3)]
      })]
    });
    const destination = client('b', [completed, edited]);
    const before = JSON.stringify(destination);

    const result = copyWorkoutSelection(source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ]);

    expect(result.changed).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.blockers.map((b) => b.reason))
      .toEqual(['destination-protected', 'destination-protected']);
    expect(JSON.stringify(result.client)).toBe(before);
    expect(JSON.stringify(result.client.workouts)).toBe(JSON.stringify(destination.workouts));
  });

  it('copies every empty target and skips only the occupied one', () => {
    const source = client('a', [
      wo(MON, { id: 'src-mon', title: 'Mon plan' }),
      wo(TUE, { id: 'src-tue', title: 'Tue plan' }),
      wo(WED, { id: 'src-wed', title: 'Wed plan' })
    ]);
    const occupied = wo(NEXT_TUE, { id: 'dest-tue', title: 'Coach Tue' });
    const destination = client('b', [occupied]);
    const before = JSON.stringify(destination);

    const result = copyWorkoutSelection(source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE },
      { sourceDate: WED, targetDate: NEXT_WED }
    ]);

    expect(result.changed).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.blockers).toEqual([
      { sourceDate: TUE, targetDate: NEXT_TUE, reason: 'destination-occupied' }
    ]);
    expect(result.client.workouts?.find((w) => w.date === NEXT_MON)?.title).toBe('Mon plan');
    expect(result.client.workouts?.find((w) => w.date === NEXT_WED)?.title).toBe('Wed plan');
    expect(JSON.stringify(result.client.workouts?.find((w) => w.date === NEXT_TUE)))
      .toBe(JSON.stringify(occupied));
    expect(JSON.stringify(destination)).toBe(before);
  });

  it('copies to another client without touching the source or any other client', () => {
    const sourceWorkouts = [wo(MON, { id: 'src-mon', title: 'Source Mon' })];
    const destinationWorkouts = [wo(WED, { id: 'dest-wed', title: 'Destination Wed' })];
    const source = client('a', sourceWorkouts);
    const destination = client('b', destinationWorkouts);
    const other = client('c', [wo(MON, { id: 'other-mon', title: 'Other Mon' })]);
    const sourceBefore = JSON.stringify(source);
    const otherBefore = JSON.stringify(other);
    const destinationBefore = JSON.stringify(destination);

    const result = copyWorkoutSelection(source, destination, [{ sourceDate: MON, targetDate: NEXT_MON }]);

    expect(result.changed).toBe(1);
    expect(result.client.id).toBe('b');
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(other)).toBe(otherBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    expect(result.client.workouts).toHaveLength(2);
    const copied = result.client.workouts?.find((w) => w.date === NEXT_MON);
    expect(copied?.id).not.toBe('src-mon');
    expect(copied?.title).toBe('Source Mon');
    expect(copied?.status).toBe('planned');
    expect(JSON.stringify(result.client.workouts?.find((w) => w.date === WED)))
      .toBe(JSON.stringify(destinationWorkouts[0]));
  });

  it('is idempotent: repeating the same copy skips occupied targets and changes nothing', () => {
    const source = client('a', [wo(MON, { id: 'src-mon' }), wo(TUE, { id: 'src-tue' })]);
    const validPairs = [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ];
    const first = copyWorkoutSelection(source, client('b', []), validPairs);
    expect(first.changed).toBe(2);
    const afterFirst = JSON.stringify(first.client);

    const second = copyWorkoutSelection(source, first.client, validPairs);

    expect(second.changed).toBe(0);
    expect(second.skipped).toBe(2);
    expect(second.blockers.map((b) => b.reason))
      .toEqual(['destination-occupied', 'destination-occupied']);
    expect(JSON.stringify(second.client)).toBe(afterFirst);
    expect(second.client).toBe(first.client);
    expect(source.workouts).toHaveLength(2);
  });

  it('blocks invalid dates, missing sources, same-day and duplicates with no writes', () => {
    const source = client('a', [wo(MON, { id: 'src-mon' }), wo(TUE, { id: 'src-tue' })]);
    const before = JSON.stringify(source);

    const invalid = copyWorkoutSelection(source, source, [{ sourceDate: MON, targetDate: '2026-02-30' }]);
    expect(invalid.changed).toBe(0);
    expect(invalid.skipped).toBe(1);
    expect(invalid.blockers).toEqual([{ sourceDate: MON, targetDate: '2026-02-30', reason: 'invalid-date' }]);

    const missing = copyWorkoutSelection(source, source, [{ sourceDate: WED, targetDate: NEXT_WED }]);
    expect(missing.changed).toBe(0);
    expect(missing.blockers).toEqual([{ sourceDate: WED, targetDate: NEXT_WED, reason: 'source-missing' }]);

    const sameDay = copyWorkoutSelection(source, source, [{ sourceDate: MON, targetDate: MON }]);
    expect(sameDay.changed).toBe(0);
    expect(sameDay.blockers).toEqual([{ sourceDate: MON, targetDate: MON, reason: 'same-day' }]);

    const duplicateSource = copyWorkoutSelection(source, source, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: MON, targetDate: NEXT_TUE }
    ]);
    expect(duplicateSource.changed).toBe(0);
    expect(duplicateSource.skipped).toBe(2);
    expect(duplicateSource.blockers.map((b) => b.reason))
      .toEqual(['duplicate-source', 'duplicate-source']);

    const duplicateTarget = copyWorkoutSelection(source, source, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_MON }
    ]);
    expect(duplicateTarget.changed).toBe(0);
    expect(duplicateTarget.skipped).toBe(2);
    expect(duplicateTarget.blockers.map((b) => b.reason))
      .toEqual(['duplicate-target', 'duplicate-target']);

    expect(JSON.stringify(source)).toBe(before);
    expect(source.workouts).toHaveLength(2);
  });
});

describe('moveWorkoutSelection', () => {
  it('moves a planned workout to an empty day, keeping its ID and every field except the date', () => {
    const moving = wo(WED, { id: 'move-me', title: 'Move me' });
    const later = wo(NEXT_MON, { id: 'later', title: 'Later' });
    const source = client('a', [moving, later]);
    const before = JSON.stringify(source);

    const result = moveWorkoutSelection(source, [{ sourceDate: WED, targetDate: NEXT_TUE }]);

    expect(result.changed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.blockers).toEqual([]);
    expect(JSON.stringify(source)).toBe(before);
    expect(result.client).not.toBe(source);
    expect(result.client.workouts?.map((w) => w.date)).toEqual([NEXT_MON, NEXT_TUE]);
    const moved = result.client.workouts?.find((w) => w.date === NEXT_TUE);
    expect(moved).toEqual({ ...moving, date: NEXT_TUE });
    expect(moved?.id).toBe('move-me');
    expect(JSON.stringify(moved?.blocks)).toBe(JSON.stringify(moving.blocks));
    expect(result.client.workouts?.find((w) => w.date === WED)).toBeUndefined();
    expect(JSON.stringify(result.client.workouts?.find((w) => w.date === NEXT_MON))).toBe(JSON.stringify(later));
  });

  it('moves several planned workouts in one batch and sorts the calendar', () => {
    const source = client('a', [
      wo(MON, { id: 'move-mon', title: 'Mon' }),
      wo(TUE, { id: 'move-tue', title: 'Tue' }),
      wo(WED, { id: 'stay-wed', title: 'Stay' })
    ]);

    const result = moveWorkoutSelection(source, [
      { sourceDate: TUE, targetDate: NEXT_MON },
      { sourceDate: MON, targetDate: NEXT_TUE }
    ]);

    expect(result.changed).toBe(2);
    expect(result.client.workouts?.map((w) => [w.date, w.id])).toEqual([
      [WED, 'stay-wed'],
      [NEXT_MON, 'move-tue'],
      [NEXT_TUE, 'move-mon']
    ]);
  });

  it('refuses completed, partially logged or edited-load sources and occupied targets, changing nothing', () => {
    const cases: { name: string; source: Workout; target?: Workout; reason: string }[] = [
      {
        name: 'completed source',
        source: wo(MON, { id: 's', status: 'completed', completedAt: '2026-12-21T18:00:00.000Z' }),
        reason: 'source-protected'
      },
      {
        name: 'partially logged source',
        source: wo(MON, { id: 's', blocks: [block('b', { loggedSets: [logged(30, 1, { reps: 6, completed: true }), logged(30, 2), logged(30, 3)] })] }),
        reason: 'source-protected'
      },
      {
        name: 'edited-load source',
        source: wo(MON, { id: 's', blocks: [block('b', { loadKg: 30, loggedSets: [logged(40, 1), logged(40, 2), logged(40, 3)] })] }),
        reason: 'source-protected'
      },
      {
        name: 'occupied planned target',
        source: wo(MON, { id: 's' }),
        target: wo(NEXT_MON, { id: 't' }),
        reason: 'destination-occupied'
      },
      {
        name: 'target with recorded results',
        source: wo(MON, { id: 's' }),
        target: wo(NEXT_MON, { id: 't', status: 'completed', completedAt: '2026-12-28T18:00:00.000Z' }),
        reason: 'destination-protected'
      }
    ];
    for (const testCase of cases) {
      const workouts = [testCase.source, ...(testCase.target ? [testCase.target] : [])];
      const source = client('a', workouts);
      const before = JSON.stringify(source);

      const result = moveWorkoutSelection(source, [{ sourceDate: MON, targetDate: NEXT_MON }]);

      expect({
        case: testCase.name,
        changed: result.changed,
        skipped: result.skipped,
        reasons: result.blockers.map((b) => b.reason),
        sameClientReference: result.client === source,
        leftUntouched: JSON.stringify(source) === before
      }).toEqual({
        case: testCase.name,
        changed: 0,
        skipped: 1,
        reasons: [testCase.reason],
        sameClientReference: true,
        leftUntouched: true
      });
    }
  });

  it('is all-or-nothing: one blocked pair leaves every source untouched', () => {
    const source = client('a', [
      wo(MON, { id: 'move-mon' }),
      wo(TUE, { id: 'move-tue' }),
      wo(NEXT_TUE, { id: 'occupied-tue', title: 'Occupied' })
    ]);
    const before = JSON.stringify(source);

    const result = moveWorkoutSelection(source, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ]);

    expect(result.changed).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.blockers).toEqual([
      { sourceDate: TUE, targetDate: NEXT_TUE, reason: 'destination-occupied' }
    ]);
    expect(result.client).toBe(source);
    expect(JSON.stringify(source)).toBe(before);
    expect(source.workouts?.find((w) => w.date === MON)?.id).toBe('move-mon');
    expect(source.workouts?.find((w) => w.date === TUE)?.id).toBe('move-tue');
  });

  it('refuses swap or cycle targets and duplicate target days, removing no source', () => {
    const source = client('a', [
      wo(MON, { id: 'mon' }),
      wo(TUE, { id: 'tue' }),
      wo(WED, { id: 'wed' })
    ]);
    const before = JSON.stringify(source);

    const swap = moveWorkoutSelection(source, [
      { sourceDate: MON, targetDate: TUE },
      { sourceDate: TUE, targetDate: MON }
    ]);
    expect(swap.changed).toBe(0);
    expect(swap.skipped).toBe(2);
    expect(swap.blockers.map((b) => b.reason))
      .toEqual(['target-overlaps-source', 'target-overlaps-source']);
    expect(swap.client).toBe(source);
    expect(JSON.stringify(source)).toBe(before);
    expect(source.workouts?.map((w) => w.id)).toEqual(['mon', 'tue', 'wed']);

    const duplicateTarget = moveWorkoutSelection(source, [
      { sourceDate: MON, targetDate: NEXT_WED },
      { sourceDate: TUE, targetDate: NEXT_WED }
    ]);
    expect(duplicateTarget.changed).toBe(0);
    expect(duplicateTarget.skipped).toBe(2);
    expect(duplicateTarget.blockers.map((b) => b.reason))
      .toEqual(['duplicate-target', 'duplicate-target']);
    expect(JSON.stringify(source)).toBe(before);

    const duplicateSource = moveWorkoutSelection(source, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: MON, targetDate: NEXT_TUE }
    ]);
    expect(duplicateSource.changed).toBe(0);
    expect(duplicateSource.blockers.map((b) => b.reason))
      .toEqual(['duplicate-source', 'duplicate-source']);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('blocks invalid dates, missing sources and same-day moves with zero writes', () => {
    const source = client('a', [wo(MON, { id: 'mon' })]);
    const before = JSON.stringify(source);

    expect(moveWorkoutSelection(source, [{ sourceDate: MON, targetDate: '2026-02-30' }]).blockers)
      .toEqual([{ sourceDate: MON, targetDate: '2026-02-30', reason: 'invalid-date' }]);
    expect(moveWorkoutSelection(source, [{ sourceDate: TUE, targetDate: NEXT_TUE }]).blockers)
      .toEqual([{ sourceDate: TUE, targetDate: NEXT_TUE, reason: 'source-missing' }]);
    expect(moveWorkoutSelection(source, [{ sourceDate: MON, targetDate: MON }]).blockers)
      .toEqual([{ sourceDate: MON, targetDate: MON, reason: 'same-day' }]);

    const empty = moveWorkoutSelection(source, []);
    expect(empty.changed).toBe(0);
    expect(empty.skipped).toBe(0);
    expect(empty.blockers).toEqual([]);
    expect(empty.client).toBe(source);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('cloneWorkout used by copy keeps the source untouched', () => {
    const source = wo(MON, { id: 'src' });
    const copy = cloneWorkout(source, NEXT_MON);
    expect(JSON.stringify(source)).toBe(JSON.stringify(wo(MON, { id: 'src' })));
    expect(copy.id).not.toBe(source.id);
    expect(copy.status).toBe('planned');
  });
});

describe('moveWorkoutSelectionBetweenClients', () => {
  it('moves an independent planned workout to another client keeping its ID, data and every field except date', () => {
    const moving = wo(MON, { id: 'move-between', title: 'Move between clients' });
    const source = client('a', [moving, wo(TUE, { id: 'stay-tue' })]);
    const destination = client('b', [wo(WED, { id: 'keep-wed' })]);
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const result = moveWorkoutSelectionBetweenClients(source, destination, [{ sourceDate: MON, targetDate: MON }]);

    expect(result.changed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.blockers).toEqual([]);
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    expect(result.source.workouts?.map((w) => w.id)).toEqual(['stay-tue']);
    expect(result.destination.workouts?.map((w) => w.date)).toEqual([MON, WED]);
    expect(result.destination.workouts?.find((w) => w.date === MON)).toEqual(moving);
    expect(result.source).not.toBe(source);
    expect(result.destination).not.toBe(destination);
  });

  it('blocks moving several workouts to another client, leaving both calendars untouched', () => {
    const source = client('a', [
      wo(MON, { id: 'move-mon', title: 'Mon' }),
      wo(TUE, { id: 'move-tue', title: 'Tue' }),
      wo(WED, { id: 'stay-wed', title: 'Stay' })
    ]);
    const destination = client('b', [wo(NEXT_MON, { id: 'keep-next-mon' })]);
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const result = moveWorkoutSelectionBetweenClients(source, destination, [
      { sourceDate: TUE, targetDate: NEXT_MON },
      { sourceDate: MON, targetDate: NEXT_TUE }
    ]);

    expect(result.changed).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.blockers).toEqual([
      { sourceDate: TUE, targetDate: NEXT_MON, reason: 'cross-client-single-only' },
      { sourceDate: MON, targetDate: NEXT_TUE, reason: 'cross-client-single-only' }
    ]);
    expect(result.source).toBe(source);
    expect(result.destination).toBe(destination);
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
  });

  it('blocks occupied/protected destinations and protected sources without changing either client', () => {
    const cases = [
      {
        name: 'occupied planned destination',
        source: wo(MON, { id: 's' }),
        target: wo(MON, { id: 't' }),
        reason: 'destination-occupied'
      },
      {
        name: 'destination with recorded results',
        source: wo(MON, { id: 's' }),
        target: wo(MON, { id: 't', status: 'completed', completedAt: '2026-12-21T18:00:00.000Z' }),
        reason: 'destination-protected'
      },
      {
        name: 'edited-load source',
        source: wo(MON, { id: 's', blocks: [block('b', { loadKg: 30, loggedSets: [logged(40, 1), logged(40, 2), logged(40, 3)] })] }),
        target: undefined,
        reason: 'source-protected'
      }
    ];
    for (const testCase of cases) {
      const source = client('a', [testCase.source]);
      const destination = client('b', testCase.target ? [testCase.target] : []);
      const sourceBefore = JSON.stringify(source);
      const destinationBefore = JSON.stringify(destination);

      const result = moveWorkoutSelectionBetweenClients(source, destination, [{ sourceDate: MON, targetDate: MON }]);

      expect({
        case: testCase.name,
        changed: result.changed,
        skipped: result.skipped,
        reasons: result.blockers.map((b) => b.reason),
        sameSource: result.source === source,
        sameDestination: result.destination === destination,
        sourceUntouched: JSON.stringify(source) === sourceBefore,
        destinationUntouched: JSON.stringify(destination) === destinationBefore
      }).toEqual({
        case: testCase.name,
        changed: 0,
        skipped: 1,
        reasons: [testCase.reason],
        sameSource: true,
        sameDestination: true,
        sourceUntouched: true,
        destinationUntouched: true
      });
    }
  });

  it('moves several workouts to another client only when the atomic RPC gate allows it', () => {
    const source = client('a', [
      wo(MON, { id: 'move-mon', title: 'Mon' }),
      wo(TUE, { id: 'move-tue', title: 'Tue' }),
      wo(WED, { id: 'stay-wed', title: 'Stay' })
    ]);
    const destination = client('b', [wo(NEXT_WED, { id: 'keep-next-wed' })]);
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const result = moveWorkoutSelectionBetweenClients(source, destination, [
      { sourceDate: TUE, targetDate: NEXT_MON },
      { sourceDate: MON, targetDate: NEXT_TUE }
    ], { allowCrossClientGroup: true });

    expect(result.changed).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.blockers).toEqual([]);
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
    expect(result.source.workouts?.map((w) => w.id)).toEqual(['stay-wed']);
    expect(result.destination.workouts?.map((w) => [w.date, w.id])).toEqual([
      [NEXT_MON, 'move-tue'],
      [NEXT_TUE, 'move-mon'],
      [NEXT_WED, 'keep-next-wed']
    ]);
  });

  it('is all-or-nothing for a gated cross-client group, including a weight-only logged load', () => {
    const planned = wo(MON, { id: 'planned' });
    const weighted = wo(TUE, {
      id: 'weighted',
      blocks: [block('w', { loadKg: 30, loggedSets: [logged(40, 1), logged(40, 2), logged(40, 3)] })]
    });
    const source = client('a', [planned, weighted]);
    const destination = client('b', []);
    const sourceBefore = JSON.stringify(source);
    const destinationBefore = JSON.stringify(destination);

    const result = moveWorkoutSelectionBetweenClients(source, destination, [
      { sourceDate: MON, targetDate: NEXT_MON },
      { sourceDate: TUE, targetDate: NEXT_TUE }
    ], { allowCrossClientGroup: true });

    expect(result.changed).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.blockers).toEqual([
      { sourceDate: TUE, targetDate: NEXT_TUE, reason: 'source-protected' }
    ]);
    expect(result.source).toBe(source);
    expect(result.destination).toBe(destination);
    expect(JSON.stringify(source)).toBe(sourceBefore);
    expect(JSON.stringify(destination)).toBe(destinationBefore);
  });

  it('keeps same-client moves on the existing same-day and overlap rules', () => {
    const source = client('a', [wo(MON, { id: 'mon' }), wo(TUE, { id: 'tue' })]);
    const same = moveWorkoutSelectionBetweenClients(source, source, [{ sourceDate: MON, targetDate: MON }]);
    expect(same.blockers.map((b) => b.reason)).toEqual(['same-day']);
    expect(same.changed).toBe(0);
    expect(same.source).toBe(source);
  });
});
