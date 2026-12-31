import { describe, expect, it } from 'vitest';
import { ClientProfile, Workout, WorkoutBlock } from '../../types';
import {
  addDays,
  applyBlockPatch,
  applyCustomEditor,
  blockHasRecordedResults,
  blockIsReplaceable,
  copyWeek,
  copyWorkouts,
  customExercise,
  customWorkoutBlock,
  cloneWorkout,
  effectiveStatus,
  emptySets,
  hasDuplicateBlockName,
  hasEditedLoads,
  lastPerformance,
  migrateClient,
  orderLabels,
  workoutExerciseGroups,
  restAfterExercise,
  parseReps,
  setHasLoggedData,
  startOfWeek,
  suggestLoad,
  upsertWorkout,
  transferWorkout,
  workoutOn,
  weekDates
} from '../workouts';
import { parseVideoLink } from '../media';
import { KG_TO_LB, formatWeight, kgToLb, lbToKg, roundLb } from '../units';
import { INITIAL_CLIENTS } from '../../data/mockData';

const baseClient = { ...INITIAL_CLIENTS[0], workouts: [] } as ClientProfile;

function wo(date: string, over: Partial<Workout> = {}): Workout {
  return {
    id: `w-${date}`,
    date,
    title: 'Lower',
    focus: '',
    status: 'planned',
    blocks: [
      {
        id: `b-${date}`,
        exerciseId: 'ex-goblet-squat',
        name: 'Goblet Squat',
        sets: 3,
        reps: '8-10',
        loadKg: 30,
        restSec: 90,
        notes: '',
        loggedSets: [1, 2, 3].map((n) => ({ setNumber: n, kg: 30, reps: null, completed: false }))
      }
    ],
    ...over
  };
}

describe('dates', () => {
  it('weeks start on Monday', () => {
    expect(startOfWeek('2026-10-25')).toBe('2026-10-19'); // Sunday → previous Monday
    expect(startOfWeek('2026-10-19')).toBe('2026-10-19');
    expect(weekDates('2026-10-19')).toHaveLength(7);
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09'); // DST change day
  });
});

describe('prescriptions', () => {
  it('parses rep text', () => {
    expect(parseReps('8')).toEqual({ kind: 'reps', min: 8, max: 8 });
    expect(parseReps('8-10')).toEqual({ kind: 'reps', min: 8, max: 10 });
    expect(parseReps('10–8')).toEqual({ kind: 'reps', min: 8, max: 10 });
    expect(parseReps('30s').kind).toBe('time');
    expect(parseReps('AMRAP').kind).toBe('amrap');
  });

  it('uses the same membership for every exercise in a three-movement superset', () => {
    const blocks = [{}, { supersetWithPrevious: true }, { supersetWithPrevious: true }, {}];
    const groups = workoutExerciseGroups(blocks);
    expect(groups.map(g => [g.label, g.inSuperset, g.startsSuperset, g.groupSize])).toEqual([
      ['A1', true, true, 3], ['A2', true, false, 3], ['A3', true, false, 3], ['B', false, false, 1]
    ]);
    expect(workoutExerciseGroups([{}, {supersetWithPrevious: false}, {supersetWithPrevious: true}])
      .map(g => [g.label, g.inSuperset])).toEqual([['A', false], ['B1', true], ['B2', true]]);
    expect(workoutExerciseGroups([{supersetWithPrevious: true}])[0].inSuperset).toBe(false);
  });

  it('labels supersets A1/A2', () => {
    expect(orderLabels([{}, { supersetWithPrevious: true }, {}, {}, { supersetWithPrevious: true }])).toEqual([
      'A1',
      'A2',
      'B',
      'C1',
      'C2'
    ]);
  });

  it('waits until the final superset exercise before starting the rest timer', () => {
    const blocks = [
      { id: 'a1' }, { id: 'a2', supersetWithPrevious: true },
      { id: 'a3', supersetWithPrevious: true }, { id: 'b' }
    ];
    expect(restAfterExercise(blocks, 'a1')).toBe(false);
    expect(restAfterExercise(blocks, 'a2')).toBe(false);
    expect(restAfterExercise(blocks, 'a3')).toBe(true);
    expect(restAfterExercise(blocks, 'b')).toBe(true);
    expect(restAfterExercise(blocks, 'not-present')).toBe(false);
  });

  it('prescribes a named exercise without adding it to the exercise library', () => {
    const block = customWorkoutBlock('  Stability   Ball Body Saw  ');
    expect(block.name).toBe('Stability Ball Body Saw');
    expect(block.exerciseId).toBe('manual:stability ball body saw');
    expect(block.loggedSets).toHaveLength(block.sets);
    expect(block.loggedSets.every((s) => !s.completed)).toBe(true);
    expect(customWorkoutBlock('stability ball body saw').exerciseId).toBe(block.exerciseId);

    const original = wo('2026-11-27', { blocks: [block, { ...wo('2026-11-27').blocks[0], supersetWithPrevious: true }] });
    expect(orderLabels(original.blocks)).toEqual(['A1', 'A2']);
    const copied = cloneWorkout(original, '2026-12-04');
    expect(copied.blocks.map((b) => b.exerciseId)).toEqual(original.blocks.map((b) => b.exerciseId));
    expect(copied.blocks[0].name).toBe(block.name);
    expect(copied.blocks[1].supersetWithPrevious).toBe(true);
    expect(copied.blocks[0].id).not.toBe(block.id);
  });

  it('refuses blank, control-character or oversized custom movement names', () => {
    for (const bad of ['', '  ', 'x', 'a'.repeat(121), 'Bad\\u0000Name']) {
      expect(() => customWorkoutBlock(bad.replace('\\u0000', '\u0000'))).toThrow();
    }
  });
});

describe('weight unit conversions (kg <-> lb)', () => {
  it('converts kg to lb and lb to kg using 1 kg = 2.20462 lb', () => {
    expect(KG_TO_LB).toBe(2.20462);
    expect(kgToLb(100)).toBeCloseTo(220.462, 3);
    expect(lbToKg(220.462)).toBe(100);
    expect(lbToKg(kgToLb(60))).toBe(60);
    expect(roundLb(80)).toBe(176.4);
    expect(formatWeight(80)).toBe('176.4 lb');
  });

  it('preserves 100, 102.5, and 135 at 1 decimal when converting lbToKg then kgToLb', () => {
    for (const lb of [100, 102.5, 135]) {
      const kg = lbToKg(lb);
      expect(Number(kgToLb(kg).toFixed(1))).toBe(lb);
      expect(roundLb(kg)).toBe(lb);
    }
  });
});

describe('load suggestions (double progression)', () => {
  const block = { reps: '8-10', sets: 3 };
  const perf = (reps: number[], extra = {}) => ({
    date: '2026-10-12',
    sets: reps.map((r) => ({ kg: 60, reps: r })),
    reps: '8-10',
    plannedSets: 3,
    ...extra
  });

  it('adds 5 lb step (rounded to nearest 2.5 lb, saved as kg) for lower body when every set hit top of range at RPE ≤ 8', () => {
    const s = suggestLoad(block, perf([10, 10, 10], { rpe: 8 }), 'Lower');
    // 60 kg = 132.28 lb + 5 lb -> rounded to nearest 2.5 lb = 137.5 lb -> saved as lbToKg(137.5)
    expect(s).toMatchObject({ action: 'increase', kg: lbToKg(137.5) });
    expect(s?.reason).toContain('+5 lb');
  });
  it('adds 2.5 lb step (rounded to nearest 2.5 lb, saved as kg) for upper body', () => {
    // 60 kg = 132.28 lb + 2.5 lb -> rounded to nearest 2.5 lb = 135 lb -> saved as lbToKg(135)
    expect(suggestLoad(block, perf([10, 10, 10]), 'Upper')).toMatchObject({
      action: 'increase',
      kg: lbToKg(135)
    });
  });
  it('uses 2.5 lb steps for small loads (< 45 lb) even on lower body', () => {
    // 10 kg = 22.05 lb + 2.5 lb -> rounded to nearest 2.5 lb = 25 lb -> saved as lbToKg(25)
    const light = { ...perf([10, 10, 10]), sets: [10, 10, 10].map((r) => ({ kg: 10, reps: r })) };
    expect(suggestLoad(block, light, 'Lower')).toMatchObject({ kg: lbToKg(25) });
  });
  it('holds when effort was too high', () => {
    expect(suggestLoad(block, perf([10, 10, 10], { rpe: 9.5 }), 'Lower')?.action).toBe('hold');
  });
  it('holds when pain was reported', () => {
    const s = suggestLoad(block, perf([10, 10, 10], { pain: true }), 'Lower');
    expect(s?.action).toBe('hold');
    expect(s?.reason).toMatch(/Pain/);
  });
  it('holds inside the range (add reps first)', () => {
    expect(suggestLoad(block, perf([10, 9, 8]), 'Lower')).toMatchObject({ action: 'hold', kg: 60 });
  });
  it('reduces after missed reps at max effort (rounded to nearest 2.5 lb, saved as kg)', () => {
    // 60 kg = 132.28 lb * 0.95 = 125.66 lb -> nearest 2.5 lb = 125 lb -> saved as lbToKg(125)
    expect(suggestLoad(block, perf([7, 6, 6], { rpe: 10 }), 'Lower')).toMatchObject({
      action: 'reduce',
      kg: lbToKg(125)
    });
  });
  it('needs all planned sets before increasing', () => {
    expect(suggestLoad(block, perf([10, 10]), 'Lower')?.action).toBe('hold');
  });
  it('no suggestion without history, for bodyweight or timed work', () => {
    expect(suggestLoad(block, null)).toBeNull();
    expect(suggestLoad({ reps: '30s', sets: 3 }, perf([30, 30, 30]))).toBeNull();
    const bw = { ...perf([10, 10, 10]), sets: [10, 10, 10].map((r) => ({ kg: 0, reps: r })) };
    expect(suggestLoad(block, bw)).toBeNull();
  });
});

describe('history & copying', () => {
  it('copies multiline warm-up instructions independently of general workout notes', () => {
    const warmUp = 'Bike 5 min\nHip mobility: 2 × 8 each side\nActivation: 2 × 30s';
    const original = wo('2026-12-01', { warmUp, coachNotes: 'Keep good alignment' });
    const result = cloneWorkout(original, '2026-12-02');
    expect(result.warmUp).toBe(warmUp);
    expect(result.coachNotes).toBe('Keep good alignment');
    expect(result.blocks).toHaveLength(original.blocks.length);
    expect(cloneWorkout(wo('2026-12-01'), '2026-12-02').warmUp).toBeUndefined();
    const moved = transferWorkout({ ...baseClient, workouts: [original] }, original.date, '2026-12-03', 'move');
    expect(moved.status).toBe('done');
    expect(workoutOn(moved.client, '2026-12-03')?.warmUp).toBe(warmUp);
  });

  it('finds the last logged performance before a date', () => {
    const done = wo('2026-10-12', {
      status: 'completed',
      blocks: [
        {
          ...wo('x').blocks[0],
          rpe: 8,
          loggedSets: [
            { setNumber: 1, kg: 30, reps: 10, completed: true },
            { setNumber: 2, kg: 30, reps: 9, completed: true },
            { setNumber: 3, kg: 30, reps: null, completed: false }
          ]
        }
      ]
    });
    const c = upsertWorkout(upsertWorkout(baseClient, done), wo('2026-10-19'));
    const p = lastPerformance(c, 'ex-goblet-squat', '2026-10-19');
    expect(p?.date).toBe('2026-10-12');
    expect(p?.sets).toEqual([
      { kg: 30, reps: 10 },
      { kg: 30, reps: 9 }
    ]);
    expect(lastPerformance(c, 'ex-goblet-squat', '2026-10-12')).toBeNull();
  });

  it('copies a week without overwriting existing workouts — logged or planned', () => {
    let c = upsertWorkout(baseClient, wo('2026-10-19'));
    c = upsertWorkout(c, wo('2026-10-21'));
    c = upsertWorkout(c, wo('2026-10-28', { status: 'completed' })); // already done next Wed
    const r = copyWeek(c, '2026-10-19', '2026-10-26');
    // Only the empty Monday is copied; the occupied Wednesday is skipped.
    expect(r.copied).toBe(1);
    expect(r.skipped).toBe(1);
    const mon = r.client.workouts!.find((w) => w.date === '2026-10-26')!;
    expect(mon.status).toBe('planned');
    expect(mon.id).not.toBe('w-2026-10-19');
    expect(mon.blocks[0].loggedSets.every((s) => !s.completed)).toBe(true);
    // The completed Wednesday is completely untouched — no appended blocks.
    const occupied = workoutOn(r.client, '2026-10-28')!;
    expect(occupied.status).toBe('completed');
    expect(occupied.blocks).toEqual(workoutOn(c, '2026-10-28')!.blocks);
    // Idempotent: a second copy finds the Monday already populated.
    expect(copyWeek(r.client, '2026-10-19', '2026-10-26').copied).toBe(0);
    // Replace mode still refuses to overwrite a logged day.
    const replaced = copyWeek(c, '2026-10-19', '2026-10-26', true);
    expect(replaced.skipped).toBe(1);
    expect(workoutOn(replaced.client, '2026-10-28')).toEqual(workoutOn(c, '2026-10-28'));
  });

  it('skips a planned (not just completed) destination workout in append mode', () => {
    let c = upsertWorkout(baseClient, wo('2026-10-19'));
    c = upsertWorkout(c, wo('2026-10-26', { status: 'planned' })); // planned destination Mon
    const r = copyWeek(c, '2026-10-19', '2026-10-26');
    expect(r.copied).toBe(0);
    expect(r.skipped).toBe(1);
    // The planned destination is unchanged — no appended blocks.
    const mon = workoutOn(r.client, '2026-10-26')!;
    expect(mon.blocks).toEqual(wo('2026-10-26', { status: 'planned' }).blocks);
  });

  it('leaves an occupied destination workout byte-identical in the default copy mode', () => {
    const occupied: Workout = {
      ...wo('2026-10-26', { status: 'planned' }),
      id: 'occupied-kept',
      title: 'Coach wrote this',
      focus: 'Carry',
      coachNotes: 'Keep this session as written',
      durationMin: 35,
      blocks: [
        {
          ...wo('2026-10-26').blocks[0],
          id: 'occupied-block',
          notes: 'Do not relabel me',
          loggedSets: [
            { setNumber: 1, kg: 32.5, reps: 8, completed: true, durationSec: 45 },
            { setNumber: 2, kg: null, reps: null, completed: false }
          ],
          rpe: 8,
          clientNote: 'Felt heavy'
        }
      ]
    };
    // Monday 19th copies to Monday 26th, which already holds the coach's day.
    const source = upsertWorkout(baseClient, wo('2026-10-19'));
    const c = upsertWorkout(source, occupied);
    const snapshot = JSON.stringify(workoutOn(c, '2026-10-26'));
    const r = copyWeek(c, '2026-10-19', '2026-10-26');
    expect(r.copied).toBe(0);
    expect(r.skipped).toBe(1);
    // Default copy mode never touches the occupied day: same ID, title, notes,
    // block IDs, logged results and coach metadata.
    expect(JSON.stringify(workoutOn(r.client, '2026-10-26'))).toBe(snapshot);
    // The explicit replace mode keeps its own guard: recorded results still stop
    // it, so the occupied day survives that path too.
    expect(JSON.stringify(workoutOn(copyWeek(c, '2026-10-19', '2026-10-26', true).client, '2026-10-26'))).toBe(snapshot);
  });

  it('copies only empty destination days with exact prescriptions and leaves the source week untouched', () => {
    const sourceMon: Workout = {
      ...wo('2026-10-19'),
      id: 'source-mon',
      title: 'Source Monday',
      focus: 'Strength',
      coachNotes: 'Keep the tempo',
      durationMin: 45,
      blocks: [
        {
          ...wo('2026-10-19').blocks[0],
          id: 'source-mon-a1',
          notes: 'Brace before each rep',
          loggedSets: [
            { setNumber: 1, kg: 30, reps: 10, completed: true },
            { setNumber: 2, kg: 30, reps: null, completed: false },
            { setNumber: 3, kg: 30, reps: null, completed: false }
          ]
        },
        {
          ...wo('2026-10-19').blocks[0],
          id: 'source-mon-a2',
          exerciseId: 'ex-push-up',
          name: 'Push-up',
          sets: 2,
          reps: '12',
          loadKg: 0,
          restSec: 60,
          notes: 'Slow lowering',
          supersetWithPrevious: true,
          loggedSets: [
            { setNumber: 1, kg: 0, reps: 12, completed: true },
            { setNumber: 2, kg: 0, reps: null, completed: false }
          ]
        }
      ]
    };
    const sourceFri: Workout = {
      ...wo('2026-10-23'),
      id: 'source-fri',
      title: 'Source Friday',
      blocks: [{ ...wo('2026-10-23').blocks[0], id: 'source-fri-b1', notes: 'Move well' }]
    };
    const occupied: Workout = {
      ...wo('2026-10-28', { status: 'completed' }),
      id: 'occupied-wed',
      title: 'Coach made Wednesday',
      focus: 'Keep everything',
      coachNotes: 'Do not overwrite this session',
      durationMin: 50,
      completedAt: '2026-10-28T17:00:00.000Z',
      sessionRpe: 8,
      clientFeedback: 'Felt strong',
      blocks: [
        {
          ...wo('2026-10-28').blocks[0],
          id: 'occupied-b1',
          loggedSets: [{ setNumber: 1, kg: 30, reps: 10, completed: true, durationSec: 45 }],
          rpe: 8,
          pain: false,
          clientNote: 'Good'
        },
        {
          ...wo('2026-10-28').blocks[0],
          id: 'occupied-b2',
          name: 'Row',
          supersetWithPrevious: true,
          loggedSets: [{ setNumber: 1, kg: 20, reps: 10, completed: true }]
        }
      ]
    };
    let c = upsertWorkout(baseClient, sourceMon);
    c = upsertWorkout(c, wo('2026-10-21'));
    c = upsertWorkout(c, sourceFri);
    c = upsertWorkout(c, occupied);
    const sourceBefore = JSON.stringify(
      c.workouts!.filter((w) => w.date >= '2026-10-19' && w.date <= '2026-10-25')
    );
    const occupiedBefore = JSON.stringify(workoutOn(c, '2026-10-28'));

    const r = copyWeek(c, '2026-10-19', '2026-10-26');
    expect(r.copied).toBe(2);
    expect(r.skipped).toBe(1);

    const mon = workoutOn(r.client, '2026-10-26')!;
    expect(mon.id).not.toBe(sourceMon.id);
    expect(mon.status).toBe('planned');
    expect(mon.title).toBe('Source Monday');
    expect(mon.focus).toBe('Strength');
    expect(mon.coachNotes).toBe('Keep the tempo');
    expect(mon.durationMin).toBe(45);
    expect(mon.completedAt).toBeUndefined();
    expect(mon.sessionRpe).toBeUndefined();
    expect(mon.clientFeedback).toBeUndefined();
    expect(mon.blocks.map((b) => [
      b.exerciseId, b.name, b.sets, b.reps, b.loadKg, b.restSec, b.notes, Boolean(b.supersetWithPrevious)
    ])).toEqual([
      ['ex-goblet-squat', 'Goblet Squat', 3, '8-10', 30, 90, 'Brace before each rep', false],
      ['ex-push-up', 'Push-up', 2, '12', 0, 60, 'Slow lowering', true]
    ]);
    expect(mon.blocks.map((b) => b.id)).not.toEqual(sourceMon.blocks.map((b) => b.id));
    expect(mon.blocks.every((b) => b.loggedSets.length === b.sets &&
      b.loggedSets.every((s) => !s.completed && s.reps === null && s.durationSec === undefined))).toBe(true);
    expect(mon.blocks.every((b) => b.rpe === undefined && b.pain === undefined && b.clientNote === undefined)).toBe(true);

    const fri = workoutOn(r.client, '2026-10-30')!;
    expect(fri.title).toBe('Source Friday');
    expect(fri.blocks[0].name).toBe('Goblet Squat');
    expect(fri.blocks[0].notes).toBe('Move well');
    expect(fri.blocks[0].id).not.toBe('source-fri-b1');

    // Occupied destination and the source week are byte-for-byte unchanged.
    expect(JSON.stringify(workoutOn(r.client, '2026-10-28'))).toBe(occupiedBefore);
    expect(JSON.stringify(
      r.client.workouts!.filter((w) => w.date >= '2026-10-19' && w.date <= '2026-10-25')
    )).toBe(sourceBefore);

    // Repeating the same copy changes nothing and creates no duplicate days.
    const beforeRepeat = JSON.stringify(r.client.workouts);
    const again = copyWeek(r.client, '2026-10-19', '2026-10-26');
    expect(again.copied).toBe(0);
    expect(again.skipped).toBe(3);
    expect(JSON.stringify(again.client.workouts)).toBe(beforeRepeat);
    expect(r.client.workouts!.filter((w) => w.date === '2026-10-26')).toHaveLength(1);
    expect(r.client.workouts!.filter((w) => w.date === '2026-10-30')).toHaveLength(1);
  });

  it('moves a planned workout to an empty day without losing its prescription or ID', () => {
    const source = wo('2026-11-24', {
      title: 'Lower + stability',
      focus: 'Strength',
      coachNotes: 'Follow A1/A2 in order',
      durationMin: 50,
      blocks: [
        { ...wo('2026-11-24').blocks[0], notes: 'Control the tempo', restSec: 75 },
        { ...wo('2026-11-24').blocks[0], id: 'b-a2', name: 'Stability Ball Body Saw', exerciseId: 'manual:stability ball body saw', sets: 4, reps: '12-15', loadKg: 0, notes: 'Superset with squat', supersetWithPrevious: true }
      ]
    });
    const base = upsertWorkout(baseClient, source);
    const result = transferWorkout(base, '2026-11-24', '2026-11-26', 'move');
    expect(result.status).toBe('done');
    expect(workoutOn(result.client, '2026-11-24')).toBeUndefined();
    expect(workoutOn(result.client, '2026-11-26')).toEqual({ ...source, date: '2026-11-26' });
    expect(workoutOn(base, '2026-11-24')).toEqual(source);
    expect(result.client.workouts).toHaveLength(1);
  });

  it('copies a full workout independently without altering source prescriptions or copying results', () => {
    const source = wo('2026-11-24', {
      coachNotes: 'Keep shoulders stable',
      durationMin: 40,
      blocks: [
        { ...wo('2026-11-24').blocks[0], notes: 'Use controlled reps', loggedSets: [{setNumber:1,kg:30,reps:10,completed:true},{setNumber:2,kg:30,reps:null,completed:false},{setNumber:3,kg:30,reps:null,completed:false}] },
        { ...wo('2026-11-24').blocks[0], id: 'superset-next', supersetWithPrevious: true, notes: 'Alternate sets' }
      ]
    });
    const base = upsertWorkout(baseClient, source);
    const result = transferWorkout(base, '2026-11-24', '2026-11-26', 'copy');
    expect(result.status).toBe('done');
    const copied = workoutOn(result.client, '2026-11-26')!;
    expect(workoutOn(result.client, '2026-11-24')).toEqual(source);
    expect(copied.id).not.toBe(source.id);
    expect(copied.blocks.map(b => b.id)).not.toEqual(source.blocks.map(b => b.id));
    expect(copied.blocks.map(b => [b.exerciseId,b.name,b.sets,b.reps,b.loadKg,b.restSec,b.notes,b.supersetWithPrevious]))
      .toEqual(source.blocks.map(b => [b.exerciseId,b.name,b.sets,b.reps,b.loadKg,b.restSec,b.notes,b.supersetWithPrevious]));
    expect(copied.blocks.flatMap(b => b.loggedSets).every(s => !s.completed && s.reps === null)).toBe(true);
    expect(copied.coachNotes).toBe(source.coachNotes);
    expect(copied.durationMin).toBe(source.durationMin);
  });

  it('requires confirmation before replacing a planned day, preserving destination ID for copies', () => {
    const source = wo('2026-11-24', { title: 'Source' });
    const existing = wo('2026-11-26', { title: 'Do not overwrite' });
    const base = upsertWorkout(upsertWorkout(baseClient, source), existing);
    const guard = transferWorkout(base, source.date, existing.date, 'copy');
    expect(guard.status).toBe('destination-occupied');
    expect(guard.client).toBe(base);
    const confirmed = transferWorkout(base, source.date, existing.date, 'copy', true);
    expect(confirmed.status).toBe('done');
    expect(workoutOn(confirmed.client, existing.date)?.title).toBe('Source');
    expect(workoutOn(confirmed.client, existing.date)?.id).toBe(existing.id);
    expect(workoutOn(confirmed.client, source.date)).toEqual(source);
  });

  it('never replaces logged destinations or moves completed/partially logged source workouts', () => {
    const source = wo('2026-11-24');
    const logged = wo('2026-11-26', { blocks: [{...wo('2026-11-26').blocks[0], loggedSets: [{setNumber:1,kg:30,reps:10,completed:true}]}] });
    const base = upsertWorkout(upsertWorkout(baseClient, source), logged);
    for (const replaceExisting of [false, true]) {
      expect(transferWorkout(base, source.date, logged.date, 'move', replaceExisting)).toEqual({client:base,status:'destination-protected'});
      expect(transferWorkout(base, source.date, logged.date, 'copy', replaceExisting)).toEqual({client:base,status:'destination-protected'});
    }
    const completed = upsertWorkout(baseClient, wo('2026-11-24', {status:'completed'}));
    expect(transferWorkout(completed,'2026-11-24','2026-11-26','move').status).toBe('source-protected');
    const partial = upsertWorkout(baseClient, wo('2026-11-24', { blocks: [{...wo('2026-11-24').blocks[0], loggedSets: [{setNumber:1,kg:30,reps:9,completed:false}]}] }));
    expect(transferWorkout(partial,'2026-11-24','2026-11-26','move').status).toBe('source-protected');
    expect(transferWorkout(base,'2026-11-24','2026-11-24','copy').status).toBe('same-day');
    expect(transferWorkout(base,'2026-11-23','2026-11-25','move').status).toBe('missing-source');
  });

  it('one workout per day', () => {
    const c = upsertWorkout(upsertWorkout(baseClient, wo('2026-10-19')), { ...wo('2026-10-19'), id: 'other' });
    expect(c.workouts!.filter((w) => w.date === '2026-10-19')).toHaveLength(1);
  });

  it('past planned workout with nothing logged shows as missed', () => {
    expect(effectiveStatus(wo('2026-10-12'), '2026-10-19')).toBe('missed');
    expect(effectiveStatus(wo('2026-10-19'), '2026-10-19')).toBe('planned');
  });
});

describe('workout destination integrity', () => {
  const loggedWorkout = (date: string): Workout =>
    wo(date, {
      id: `w-logged-${date}`,
      status: 'completed',
      blocks: [
        {
          ...wo(date).blocks[0],
          id: `b-logged-${date}`,
          loggedSets: [
            { setNumber: 1, kg: 30, reps: 10, completed: true },
            { setNumber: 2, kg: 30, reps: 9, completed: false },
            { setNumber: 3, kg: 30, reps: null, completed: false }
          ]
        }
      ]
    });

  it('copies a day into an empty destination and leaves an occupied day byte-identical', () => {
    const source = wo('2026-11-24', { title: 'Source day' });
    const occupied = wo('2026-11-26', {
      id: 'kept-row', title: 'Coach wrote this', focus: 'Carry', coachNotes: 'Keep me as written'
    });
    const base = upsertWorkout(upsertWorkout(baseClient, source), occupied);
    const snapshot = JSON.stringify(workoutOn(base, '2026-11-26'));

    const r = copyWorkouts(base, [{ from: source, toDate: '2026-11-26' }]);
    expect(r.copied).toBe(0);
    expect(r.skipped).toBe(1);
    // Nothing changed locally, so cloud sync writes nothing for this copy.
    expect(r.client).toBe(base);
    expect(JSON.stringify(workoutOn(r.client, '2026-11-26'))).toBe(snapshot);

    const empty = copyWorkouts(base, [{ from: source, toDate: '2026-11-27' }]);
    expect(empty.copied).toBe(1);
    expect(workoutOn(empty.client, '2026-11-27')?.title).toBe('Source day');
    expect(workoutOn(empty.client, '2026-11-24')).toEqual(source);
  });

  it('replaces a planned day only with an explicit replace, keeping its row ID, and never touches results', () => {
    const source = wo('2026-11-24', { title: 'Source day' });
    const planned = wo('2026-11-26', { id: 'kept-row', title: 'Old plan' });
    const base = upsertWorkout(upsertWorkout(baseClient, source), planned);

    const guard = copyWorkouts(base, [{ from: source, toDate: '2026-11-26' }]);
    expect(guard.copied).toBe(0);
    expect(workoutOn(guard.client, '2026-11-26')?.title).toBe('Old plan');

    const replaced = copyWorkouts(base, [{ from: source, toDate: '2026-11-26' }], true);
    expect(replaced.copied).toBe(1);
    const day = workoutOn(replaced.client, '2026-11-26')!;
    expect(day.id).toBe('kept-row');
    expect(day.title).toBe('Source day');
    expect(workoutOn(replaced.client, '2026-11-24')).toEqual(source);

    // Recorded results are protected even in explicit replace mode.
    const withResults = upsertWorkout(base, loggedWorkout('2026-11-26'));
    const keep = JSON.stringify(workoutOn(withResults, '2026-11-26'));
    const refusedResults = copyWorkouts(withResults, [{ from: source, toDate: '2026-11-26' }], true);
    expect(refusedResults.copied).toBe(0);
    expect(JSON.stringify(workoutOn(refusedResults.client, '2026-11-26'))).toBe(keep);

    // A manually entered load is a client edit too.
    const edited = upsertWorkout(
      base,
      wo('2026-11-26', {
        id: 'edited-row',
        blocks: [
          {
            ...wo('2026-11-26').blocks[0],
            id: 'edited-block',
            loggedSets: [{ setNumber: 1, kg: 45, reps: null, completed: false }]
          }
        ]
      })
    );
    const keepEdited = JSON.stringify(workoutOn(edited, '2026-11-26'));
    const refusedEdited = copyWorkouts(edited, [{ from: source, toDate: '2026-11-26' }], true);
    expect(refusedEdited.copied).toBe(0);
    expect(JSON.stringify(workoutOn(refusedEdited.client, '2026-11-26'))).toBe(keepEdited);

    // Copying a day onto itself writes nothing.
    const sameDay = copyWorkouts(base, [{ from: source, toDate: '2026-11-24' }], true);
    expect(sameDay.copied).toBe(0);
    expect(sameDay.client).toBe(base);
  });

  it('refuses a move onto an occupied day before any change, with or without replace', () => {
    const source = wo('2026-11-24', { title: 'Move me' });
    const occupied = wo('2026-11-26', { id: 'dest-row', title: 'Existing plan' });
    const base = upsertWorkout(upsertWorkout(baseClient, source), occupied);
    for (const replace of [false, true]) {
      const result = transferWorkout(base, '2026-11-24', '2026-11-26', 'move', replace);
      expect(result.status).toBe('destination-occupied');
      // The whole client is returned untouched — no local change, no row delete.
      expect(result.client).toBe(base);
      expect(workoutOn(result.client, '2026-11-24')).toEqual(source);
      expect(workoutOn(result.client, '2026-11-26')).toEqual(occupied);
    }
  });

  it('moves to an empty day by changing only the date and keeping the workout ID', () => {
    const source = wo('2026-11-24', { title: 'Move me' });
    const base = upsertWorkout(baseClient, source);
    const result = transferWorkout(base, '2026-11-24', '2026-11-26', 'move');
    expect(result.status).toBe('done');
    expect(workoutOn(result.client, '2026-11-24')).toBeUndefined();
    const moved = workoutOn(result.client, '2026-11-26')!;
    expect(moved.id).toBe(source.id);
    expect(moved).toEqual({ ...source, date: '2026-11-26' });
  });

  it('protects an edited load when a copy would replace a planned day', () => {
    const source = wo('2026-11-24', { title: 'Source' });
    const edited = wo('2026-11-26', {
      id: 'dest',
      blocks: [
        {
          ...wo('2026-11-26').blocks[0],
          loggedSets: [{ setNumber: 1, kg: 40, reps: null, completed: false }]
        }
      ]
    });
    const base = upsertWorkout(upsertWorkout(baseClient, source), edited);
    expect(hasEditedLoads(edited)).toBe(true);
    expect(transferWorkout(base, '2026-11-24', '2026-11-26', 'copy', true))
      .toEqual({ client: base, status: 'destination-protected' });
  });

  it('does not mistake a zero bodyweight load for a client-edited load', () => {
    const bodyweight = wo('2026-11-26', {
      id: 'bw',
      blocks: [
        { ...wo('2026-11-26').blocks[0], id: 'bw-block', loadKg: 0, loggedSets: emptySets(3, 0) }
      ]
    });
    expect(hasEditedLoads(bodyweight)).toBe(false);
    const source = wo('2026-11-19', { title: 'Copy me' });
    const base = upsertWorkout(upsertWorkout(baseClient, bodyweight), source);

    const direct = copyWorkouts(base, [{ from: source, toDate: '2026-11-26' }], true);
    expect(direct.copied).toBe(1);

    // The same day is still eligible for an explicit template week replace.
    const week = copyWeek(base, '2026-11-19', '2026-11-26', true);
    expect(week.copied).toBe(1);
  });

  it('keeps completed and partially logged sets intact when sets or prescribed load change', () => {
    const workout: Workout = wo('2026-11-24', {
      blocks: [
        {
          ...wo('2026-11-24').blocks[0],
          id: 'b1',
          sets: 3,
          loadKg: 30,
          loggedSets: [
            { setNumber: 1, kg: 30, reps: 8, completed: true },
            { setNumber: 2, kg: 27.5, reps: 6, completed: false },
            { setNumber: 3, kg: 30, reps: null, completed: false }
          ]
        }
      ]
    });

    const raised = applyBlockPatch(workout, 'b1', { loadKg: 40 });
    const block = raised.blocks[0];
    expect(block.loadKg).toBe(40);
    // A completed set and a partially logged set keep the client's own values.
    expect(block.loggedSets[0]).toEqual({ setNumber: 1, kg: 30, reps: 8, completed: true });
    expect(block.loggedSets[1]).toEqual({ setNumber: 2, kg: 27.5, reps: 6, completed: false });
    // An untouched set follows the new prescription.
    expect(block.loggedSets[2]).toEqual({ setNumber: 3, kg: 40, reps: null, completed: false });
    // The original workout is never mutated.
    expect(workout.blocks[0].loggedSets[2].kg).toBe(30);

    // Lowering the prescribed count never drops a logged set.
    const reduced = applyBlockPatch(raised, 'b1', { sets: 1 });
    expect(reduced.blocks[0].sets).toBe(1);
    expect(reduced.blocks[0].loggedSets).toHaveLength(2);
    expect(reduced.blocks[0].loggedSets[0]).toEqual({ setNumber: 1, kg: 30, reps: 8, completed: true });

    // Raising the count appends empty sets at the prescribed load.
    const added = applyBlockPatch(workout, 'b1', { sets: 4 });
    expect(added.blocks[0].loggedSets).toHaveLength(4);
    expect(added.blocks[0].loggedSets[3]).toEqual({ setNumber: 4, kg: 30, reps: null, completed: false });
  });

  it('keeps weight-only logged sets when changing one exercise during a session', () => {
    const initial = wo('2026-11-24');
    const initialBlock = initial.blocks[0];
    const otherBlock = { ...initialBlock, id: 'other', name: 'Other exercise' };
    const workout: Workout = {
      ...initial,
      blocks: [
        {
          ...initialBlock,
          loggedSets: [
            { setNumber: 1, kg: 30, reps: 8, completed: true },
            { setNumber: 2, kg: 30, reps: null, completed: false },
            { setNumber: 3, kg: 25, reps: null, completed: false }
          ]
        },
        otherBlock
      ]
    };

    const edited = applyBlockPatch(workout, initialBlock.id, {
      sets: 1, reps: '10', loadKg: 35, restSec: 60, notes: 'Adjusted during session'
    });

    expect(edited.blocks[0]).toMatchObject({
      id: initialBlock.id, sets: 1, reps: '10', loadKg: 35, restSec: 60, notes: 'Adjusted during session'
    });
    expect(edited.blocks[0].loggedSets).toEqual([
      { setNumber: 1, kg: 30, reps: 8, completed: true },
      { setNumber: 2, kg: 35, reps: null, completed: false },
      { setNumber: 3, kg: 25, reps: null, completed: false }
    ]);
    expect(edited.blocks[1]).toBe(otherBlock);
    expect(workout.blocks[0].loggedSets[1].kg).toBe(30);
    expect(applyBlockPatch(workout, initialBlock.id, { sets: 1 }).blocks[0].loggedSets)
      .toEqual(workout.blocks[0].loggedSets);
  });

  it('keeps a bodyweight block replaceable after its prescribed load changes', () => {
    const bodyweight: Workout = wo('2026-11-24', {
      blocks: [
        { ...wo('2026-11-24').blocks[0], id: 'bw', loadKg: 0, loggedSets: emptySets(3, 0) }
      ]
    });
    const raised = applyBlockPatch(bodyweight, 'bw', { loadKg: 12 });
    expect(raised.blocks[0].loggedSets.every((s) => s.kg === 12)).toBe(true);
    expect(blockIsReplaceable(raised, raised.blocks[0])).toBe(true);
  });

  it('treats any recorded result as protection for one movement', () => {
    const base = wo('2026-11-24').blocks[0];
    expect(blockHasRecordedResults(base)).toBe(false);
    expect(blockHasRecordedResults({ ...base, loggedSets: emptySets(3, 30) })).toBe(false);
    expect(blockHasRecordedResults({ ...base, loggedSets: [{ setNumber: 1, kg: 30, reps: 8, completed: false }] })).toBe(true);
    expect(blockHasRecordedResults({ ...base, loggedSets: [{ setNumber: 1, kg: 30, reps: null, completed: false, durationSec: 45 }] })).toBe(true);
    expect(blockHasRecordedResults({ ...base, loggedSets: [{ setNumber: 1, kg: 45, reps: null, completed: false }] })).toBe(true);
    expect(blockHasRecordedResults({ ...base, rpe: 8 })).toBe(true);
    expect(blockHasRecordedResults({ ...base, pain: true })).toBe(true);
    expect(blockHasRecordedResults({ ...base, clientNote: 'Felt strong' })).toBe(true);
    expect(setHasLoggedData({ setNumber: 1, kg: null, reps: null, completed: false, durationLeftSec: 20 })).toBe(true);
    expect(setHasLoggedData({ setNumber: 1, kg: 30, reps: null, completed: false })).toBe(false);
  });
});

describe('migration from the old weekly template', () => {
  it('creates dated workouts this week plus last week from "last time" numbers', () => {
    const legacy = INITIAL_CLIENTS[0];
    const c = migrateClient(legacy, '2026-10-25');
    expect(c.weeklyWorkouts).toBeUndefined();
    // Sunday → plan next week, last week (this week) becomes history
    const monday = c.workouts!.find((w) => w.date === '2026-10-26')!;
    expect(monday.status).toBe('planned');
    const prev = c.workouts!.find((w) => w.date === '2026-10-19')!;
    expect(prev.status).toBe('completed');
    // Monday's goblet squat last week was 32.5 kg × 8, 8, 8
    const mondayPrev = prev.blocks.find((b) => b.exerciseId === 'ex-goblet-squat')!;
    expect(mondayPrev.loggedSets.map((s) => [s.kg, s.reps])).toEqual([
      [32.5, 8],
      [32.5, 8],
      [32.5, 8]
    ]);
    // the most recent goblet squat before this Monday is the one from later last week
    const p = lastPerformance(c, 'ex-goblet-squat', '2026-10-26');
    expect(p!.date > '2026-10-19' && p!.date < '2026-10-26').toBe(true);
    // early in the week the plan starts this week
    expect(migrateClient(legacy, '2026-10-20').workouts!.some((w) => w.date === '2026-10-19' && w.status === 'planned')).toBe(true);
    expect(migrateClient(c)).toBe(c); // idempotent
  });
});

describe('video links', () => {
  it('accepts YouTube, Vimeo, Drive and direct files; rejects others', () => {
    expect(parseVideoLink('https://youtu.be/dQw4w9WgXcQ')).toMatchObject({ ok: true, video: { kind: 'youtube' } });
    expect(parseVideoLink('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toMatchObject({ ok: true });
    expect(parseVideoLink('https://vimeo.com/558288571')).toMatchObject({ ok: true, video: { kind: 'vimeo', src: '558288571' } });
    expect(parseVideoLink('https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing')).toMatchObject({ ok: true, video: { kind: 'drive' } });
    expect(parseVideoLink('https://cdn.example.com/a/squat.mp4')).toMatchObject({ ok: true, video: { kind: 'url' } });
    expect(parseVideoLink('https://example.com/page').ok).toBe(false);
    expect(parseVideoLink('http://cdn.example.com/a.mp4').ok).toBe(false);
  });
});

import { compareAssessments, saveAssessment, verdict } from '../assessments';
import { createClientProfile } from '../clients';

describe('assessments', () => {
  const base = createClientProfile({ name: 'Ryan', email: 'r@x.com', phaseNumber: 1, phaseName: 'Reposition' });
  const vals = (weight: number, hipL: number, hipR: number, squatKg: number) => ({
    inBody: { ...base.inBody, weight, bodyFatPercent: 20 },
    rom: [{ id: 'r1', name: 'Hip IR', left: hipL, right: hipR }],
    priTests: [],
    gaitPosture: [],
    strengthTests: [{ id: 's1', exercise: 'Squat', loadKg: squatKg, reps: 5 }],
    videos: []
  });

  it('saves dated records with week numbers; same day replaces', () => {
    let c = saveAssessment(base, vals(80, 30, 40, 60), '2026-10-01');
    c = saveAssessment(c, vals(79, 36, 40, 65), '2026-10-29');
    c = saveAssessment(c, vals(78.5, 37, 40, 65), '2026-10-29');
    expect(c.assessments!.map((a) => [a.date, a.week])).toEqual([
      ['2026-10-01', 0],
      ['2026-10-29', 4]
    ]);
    expect(c.assessments![1].inBody.weight).toBe(78.5);
  });

  it('compares two assessments with direction-aware verdicts', () => {
    let c = saveAssessment(base, vals(80, 30, 40, 60), '2026-10-01');
    c = saveAssessment(c, vals(79, 36, 40, 65), '2026-10-29');
    const rows = compareAssessments(c.assessments![0], c.assessments![1]);
    const get = (l: string) => rows.find((r) => r.label === l)!;
    expect(verdict(get('Weight'))).toBe('better');
    expect(get('Hip IR — asymmetry')).toMatchObject({ before: 25, after: 10 });
    expect(verdict(get('Hip IR — asymmetry'))).toBe('better');
    expect(verdict(get('Squat (est. 1RM)'))).toBe('better');
    expect(verdict(get('Body fat'))).toBe('same');
    expect(verdict(get('InBody score'))).toBeNull(); // not measured
  });
});

import { goalStatus } from '../assessments';

describe('goals', () => {
  const base = createClientProfile({ name: 'G', email: 'g@x.com', phaseNumber: 1, phaseName: 'Reposition' });
  const snap = (hipL: number, kg: number) => ({
    inBody: { ...base.inBody, weight: kg },
    rom: [{ id: 'r1', name: 'Hip IR', left: hipL, right: 40 }],
    priTests: [], gaitPosture: [], strengthTests: [], videos: []
  });
  it('tracks progress toward a lower-is-better target from the latest assessment', () => {
    let c = saveAssessment(base, snap(30, 82), '2026-10-01');
    const goal = { id: 'g', metricKey: 'rom:Hip IR:asym', label: 'Hip IR asymmetry', unit: '%', direction: 'down' as const, start: 25, target: 10, createdAt: '2026-10-01' };
    expect(goalStatus(goal, c.assessments!)).toMatchObject({ current: 25, percent: 0, achieved: false });
    c = saveAssessment(c, snap(34, 81), '2026-10-29'); // 15%
    expect(goalStatus(goal, c.assessments!)).toMatchObject({ current: 15, percent: 67, achieved: false, asOf: '2026-10-29' });
    c = saveAssessment(c, snap(37, 80), '2026-11-26'); // 8%
    expect(goalStatus(goal, c.assessments!)).toMatchObject({ achieved: true, percent: 100 });
    const w = { ...goal, metricKey: 'body:weight', direction: 'down' as const, start: 82, target: 78 };
    expect(goalStatus(w, c.assessments!).percent).toBe(50);
  });
});

import { isNewRecord, personalRecords } from '../records';

describe('personal records', () => {
  const base = createClientProfile({ name: 'P', email: 'p@x.com', phaseNumber: 1, phaseName: 'Reposition' });
  const done = (date: string, sets: [number, number][]): Workout => ({
    id: 'w' + date, date, title: '', focus: '', status: 'completed',
    blocks: [{ id: 'b' + date, exerciseId: 'ex-curl', name: 'Biceps Curl', sets: sets.length, reps: '8', loadKg: 0, restSec: 60, notes: '',
      loggedSets: sets.map(([kg, reps], i) => ({ setNumber: i + 1, kg, reps, completed: true })) }]
  });
  it('takes the best estimated 1RM from logs and hand-entered records', () => {
    let c: ClientProfile = { ...base, workouts: [done('2026-10-05', [[12, 10], [14, 6]]), done('2026-10-12', [[15, 5]])] };
    let r = personalRecords(c);
    expect(r).toHaveLength(1);
    // est. 1RM: 12×10 = 16, 14×6 = 16.8, 15×5 = 17.5 → 15 kg × 5 is the best
    expect(r[0]).toMatchObject({ kg: 15, reps: 5, date: '2026-10-12', heaviestKg: 15, source: 'logged', best1RM: 17.5 });
    c = { ...c, manualRecords: [{ id: 'm1', exerciseId: 'ex-curl', name: 'Biceps Curl', kg: 20, reps: 3, addedBy: 'client' }] };
    r = personalRecords(c);
    expect(r[0]).toMatchObject({ kg: 20, reps: 3, source: 'manual', heaviestKg: 20 });
  });
  it('flags a new record only when it beats the earlier best', () => {
    const c: ClientProfile = { ...base, workouts: [done('2026-10-05', [[12, 10]])] };
    expect(isNewRecord(c, 'ex-curl', 'Biceps Curl', '2026-10-12', 14, 10)).toBe(true);
    expect(isNewRecord(c, 'ex-curl', 'Biceps Curl', '2026-10-12', 12, 9)).toBe(false);
    expect(isNewRecord(c, 'ex-squat', 'Squat', '2026-10-12', 100, 5)).toBe(false); // first time
  });
});

import { linearTrend, measureSeries, strengthSeries } from '../trends';

describe('trends', () => {
  it('fits a weekly rate through the points', () => {
    const t = linearTrend([
      { date: '2026-10-01', value: 82 },
      { date: '2026-10-15', value: 81 },
      { date: '2026-10-29', value: 80 }
    ])!;
    expect(t.perWeek).toBeCloseTo(-0.5, 5);
    expect(t.total).toBe(-2);
    expect(linearTrend([{ date: '2026-10-01', value: 1 }])).toBeNull();
  });
  it('builds series from assessments and logged workouts', () => {
    const base = createClientProfile({ name: 'T', email: 't@x.com', phaseNumber: 1, phaseName: 'Reposition' });
    let c = saveAssessment(base, { inBody: { ...base.inBody, weight: 82 }, rom: [], priTests: [], gaitPosture: [], strengthTests: [], videos: [] }, '2026-10-01');
    c = saveAssessment(c, { inBody: { ...base.inBody, weight: 80 }, rom: [], priTests: [], gaitPosture: [], strengthTests: [], videos: [] }, '2026-10-29');
    expect(measureSeries(c, 'body:weight')).toEqual([
      { date: '2026-10-01', value: 82 },
      { date: '2026-10-29', value: 80 }
    ]);
    c = { ...c, workouts: [
      { id: 'a', date: '2026-10-05', title: '', focus: '', status: 'completed', blocks: [{ id: 'b', exerciseId: 'sq', name: 'Squat', sets: 2, reps: '5', loadKg: 0, restSec: 0, notes: '', loggedSets: [{ setNumber: 1, kg: 100, reps: 5, completed: true }, { setNumber: 2, kg: 105, reps: 3, completed: true }] }] }
    ] };
    const s = strengthSeries(c, 'sq');
    expect(s.topKg).toEqual([{ date: '2026-10-05', value: 105 }]);
    expect(s.e1rm[0].value).toBeCloseTo(116.7, 1);
  });
});

import { axisOf, patternSpectrum } from '../patterns';

describe('pattern spectrum', () => {
  it('classifies exercises into movement families', () => {
    expect(axisOf({ pattern: 'Pull', bodyPart: 'Upper' } as never, 'x')).toBe('Pull');
    expect(axisOf(undefined, 'Left AIC Split Squat')).toBe('Single leg');
    expect(axisOf(undefined, 'Goblet Squat')).toBe('Squat');
    expect(axisOf(undefined, 'Romanian Deadlift')).toBe('Hinge');
    expect(axisOf(undefined, '90/90 Hip Lift')).toBe('Mobility & breathing');
    expect(axisOf(undefined, 'Cable Pallof Press')).toBe('Core');
  });
  it('counts sets per family and flags gaps', () => {
    const base = createClientProfile({ name: 'S', email: 's@x.com', phaseNumber: 1, phaseName: 'Reposition' });
    const blk = (name: string, sets: number) => ({ id: name, exerciseId: name, name, sets, reps: '8', loadKg: 0, restSec: 0, notes: '', loggedSets: [] });
    const c = { ...base, workouts: [{ id: 'w', date: '2026-10-20', title: '', focus: '', status: 'planned' as const, blocks: [blk('Goblet Squat', 3), blk('DB Bench Press', 4), blk('Push-up', 2), blk('Single-Arm Row', 3)] }] };
    const s = patternSpectrum(c, () => undefined, '2026-10-19', '2026-10-25');
    expect(s.sets).toMatchObject({ Squat: 3, Push: 6, Pull: 3, Hinge: 0 });
    expect(s.insights.join(' ')).toMatch(/No hinge, single leg, core, mobility & breathing work/);
    expect(s.insights.join(' ')).toMatch(/Push : pull is 2.0 : 1/);
  });
});

import { buildReport } from '../report';

describe('progress report', () => {
  it('summarises two assessments, sessions and new records in between', () => {
    const base = createClientProfile({ name: 'R', email: 'r@x.com', phaseNumber: 1, phaseName: 'Reposition' });
    const v = (w: number, hipL: number) => ({ inBody: { ...base.inBody, weight: w, skeletalMuscleMass: 30 }, rom: [{ id: 'r', name: 'Hip IR', left: hipL, right: 40 }], priTests: [], gaitPosture: [], strengthTests: [], videos: [] });
    let c = saveAssessment(base, v(82, 30), '2026-10-01');
    c = saveAssessment(c, v(80, 36), '2026-10-29');
    const blk = (kg: number) => ({ id: 'b' + kg, exerciseId: 'sq', name: 'Squat', sets: 1, reps: '5', loadKg: kg, restSec: 0, notes: '', loggedSets: [{ setNumber: 1, kg, reps: 5, completed: true }] });
    c = { ...c, workouts: [
      { id: 'a', date: '2026-09-20', title: '', focus: '', status: 'completed', blocks: [blk(80)] },
      { id: 'b', date: '2026-10-08', title: '', focus: '', status: 'completed', blocks: [blk(90)] },
      { id: 'c', date: '2026-10-15', title: '', focus: '', status: 'missed', blocks: [] }
    ] };
    const r = buildReport(c, c.assessments![0], c.assessments![1]);
    expect(r.weeks).toBe(4);
    expect(r.month).toBe(1);
    expect(r.highlights.map((h) => h.label)).toContain('Hip IR — asymmetry');
    expect(r.sessions).toEqual({ completed: 1, scheduled: 2, percent: 50 });
    expect(r.newRecords).toHaveLength(1);
    expect(r.newRecords[0].record.kg).toBe(90);
    expect(r.newRecords[0].previous?.kg).toBe(80);
  });

  it('copies an individual workout to an empty destination without modifying the source', () => {
    const source = wo('2026-11-24', {
      title: 'Deadlift day', focus: 'Posterior chain', coachNotes: 'Brace before each rep',
      durationMin: 45, blocks: [
        { id: 'blk-dl', exerciseId: 'ex-rdl', name: 'RDL', sets: 4, reps: '8', loadKg: 60, restSec: 90, notes: '', loggedSets: [] }
      ]
    });
    const base = upsertWorkout(baseClient, source);
    const result = transferWorkout(base, '2026-11-24', '2026-11-27', 'copy');
    expect(result.status).toBe('done');
    const copied = workoutOn(result.client, '2026-11-27')!;
    expect(copied.title).toBe('Deadlift day');
    expect(copied.coachNotes).toBe('Brace before each rep');
    expect(copied.durationMin).toBe(45);
    expect(copied.blocks).toHaveLength(1);
    expect(copied.blocks[0].exerciseId).toBe('ex-rdl');
    expect(copied.blocks[0].loggedSets.every(s => !s.completed)).toBe(true);
    // The source workout is completely unchanged.
    expect(workoutOn(result.client, '2026-11-24')).toEqual(source);
    // The copied workout has a different ID (independent record).
    expect(copied.id).not.toBe(source.id);
  });

  describe('custom exercise creation and persistence', () => {
    it('creates a deterministic Exercise with coach ownership markers', () => {
      const exercise = customExercise('Pallof Press with Rotation');
      expect(exercise.id).toBe('manual:pallof press with rotation');
      expect(exercise.name).toBe('Pallof Press with Rotation');
      expect(exercise.isCustom).toBe(true);
      expect(exercise.source).toBe('coach');
      expect(exercise.bodyPart).toBe('Full Body');
    });

    it('normalizes whitespace: same name with extra spaces → same ID (no duplicates)', () => {
      const a = customExercise('Pallof  Press');
      const b = customExercise('Pallof Press');
      expect(a.id).toBe(b.id);
    });

    it('is case-insensitive: same name different case → same ID', () => {
      const a = customExercise('pallof press');
      const b = customExercise('PALLOF PRESS');
      expect(a.id).toBe(b.id);
    });

    it('rejects names shorter than 2 or longer than 120 characters', () => {
      expect(() => customExercise('x')).toThrow();
      expect(() => customExercise('x'.repeat(121))).toThrow();
    });

    it('creates a workout block from the exercise with correct defaults', () => {
      const block = customWorkoutBlock('Pallof Press');
      expect(block.exerciseId).toBe('manual:pallof press');
      expect(block.name).toBe('Pallof Press');
      expect(block.sets).toBe(3);
      // defaultBlockFor gives a general default rep range, matching every
      // other coach-added block.
      expect(block.reps).toBe('8-10');
      expect(block.loggedSets.every(s => !s.completed)).toBe(true);
    });

    it('applies an explicit classification from the existing taxonomy', () => {
      const exercise = customExercise('Nasal Inhale Drill', { pattern: 'Breathing', bodyPart: 'Core', equipment: 'Bodyweight' });
      expect(exercise.pattern).toBe('Breathing');
      expect(exercise.bodyPart).toBe('Core');
      expect(exercise.equipment).toBe('Bodyweight');
      // The deterministic ID stays name-only.
      expect(exercise.id).toBe('manual:nasal inhale drill');
    });

    it('keeps the deterministic ID independent of classification', () => {
      const plain = customExercise('Hindu Calisthenic Flow');
      const classified = customExercise('Hindu Calisthenic Flow', { pattern: 'Push', bodyPart: 'Upper' });
      expect(plain.id).toBe(classified.id);
      expect(plain.pattern).toBeUndefined();
      expect(classified.pattern).toBe('Push');
      // Editing the classification changes future uses only, never the ID.
      expect(customExercise('Hindu Calisthenic Flow', { pattern: 'Pull' }).id).toBe(plain.id);
    });

    it('lets the pattern drive the workout block defaults', () => {
      const breathing = customWorkoutBlock('Nasal Inhale Drill', { pattern: 'Breathing' });
      expect(breathing.reps).toBe('5');
      expect(breathing.exerciseId).toBe('manual:nasal inhale drill');
      const mobility = customWorkoutBlock('Ankle CAR Ladder', { pattern: 'Mobility', equipment: 'Bodyweight' });
      expect(mobility.reps).toBe('8');
      expect(mobility.loadKg).toBe(0);
      expect(mobility.restSec).toBe(45);
    });

    it('classifies a classified custom exercise for progression analytics', () => {
      // Without an explicit pattern, an unmatched name stays unclassified…
      const unclassified = axisOf(customExercise('Hindu Calisthenic Flow'), 'Hindu Calisthenic Flow');
      expect(unclassified).toBeNull();
      // …and the chosen pattern classifies it into the same movement families
      // every library exercise uses.
      expect(axisOf(customExercise('Hindu Calisthenic Flow', { pattern: 'Push' }), 'Hindu Calisthenic Flow')).toBe('Push');
      expect(axisOf(customExercise('Hindu Calisthenic Flow', { pattern: 'Lunge / Single Leg' }), 'Hindu Calisthenic Flow')).toBe('Single leg');
      expect(axisOf(customExercise('Hindu Calisthenic Flow', { pattern: 'Breathing' }), 'Hindu Calisthenic Flow')).toBe('Mobility & breathing');
    });
  });

  describe('workout-only replacement safety', () => {
    const planned = () => wo('2026-12-20');
    const withBlock = (patch: Partial<WorkoutBlock>): Workout => {
      const w = planned();
      return { ...w, blocks: [{ ...w.blocks[0], ...patch }] };
    };

    it('allows replacing a movement with no recorded result of any kind', () => {
      expect(blockIsReplaceable(planned(), planned().blocks[0])).toBe(true);
      // Prescribed load only: the untouched placeholder sets are not results.
      const loaded = withBlock({ loadKg: 40, loggedSets: emptySets(3, 40) });
      expect(blockIsReplaceable(loaded, loaded.blocks[0])).toBe(true);
    });

    it('refuses when a set is completed or partially logged', () => {
      const completed = withBlock({ loggedSets: [{ setNumber: 1, kg: 40, reps: 8, completed: true }] });
      expect(blockIsReplaceable(completed, completed.blocks[0])).toBe(false);
      // Partially logged: reps recorded but the set not ticked off yet.
      const partial = withBlock({ loggedSets: [{ setNumber: 1, kg: 40, reps: 6, completed: false }] });
      expect(blockIsReplaceable(partial, partial.blocks[0])).toBe(false);
    });

    it('refuses when a time-based result was recorded', () => {
      // A timed set is a result even before it is marked complete.
      const timed = withBlock({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false, durationSec: 45 }] });
      expect(blockIsReplaceable(timed, timed.blocks[0])).toBe(false);
      const perSide = withBlock({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false, durationLeftSec: 30, durationRightSec: 31 }] });
      expect(blockIsReplaceable(perSide, perSide.blocks[0])).toBe(false);
    });

    it('refuses when the client changed a load away from the prescription', () => {
      const heavier = withBlock({ loadKg: 40, loggedSets: [{ setNumber: 1, kg: 45, reps: null, completed: false }] });
      expect(blockIsReplaceable(heavier, heavier.blocks[0])).toBe(false);
      // The prescription itself is not a result: the same load is allowed.
      const same = withBlock({ loadKg: 40, loggedSets: [{ setNumber: 1, kg: 40, reps: null, completed: false }] });
      expect(blockIsReplaceable(same, same.blocks[0])).toBe(true);
    });

    it('refuses when RPE, pain or a client note exists', () => {
      for (const patch of [{ rpe: 8 }, { pain: true }, { clientNote: 'Sharp pain on the left' }]) {
        const w = withBlock(patch);
        expect(blockIsReplaceable(w, w.blocks[0])).toBe(false);
      }
    });

    it('refuses once the session itself carries results', () => {
      const completed = { ...planned(), status: 'completed' as const };
      expect(blockIsReplaceable(completed, completed.blocks[0])).toBe(false);
      const stamped = { ...planned(), completedAt: '2026-12-20T10:00:00.000Z' };
      expect(blockIsReplaceable(stamped, stamped.blocks[0])).toBe(false);
      const rated = { ...planned(), sessionRpe: 7 };
      expect(blockIsReplaceable(rated, rated.blocks[0])).toBe(false);
      const feedback = { ...planned(), clientFeedback: 'Felt strong' };
      expect(blockIsReplaceable(feedback, feedback.blocks[0])).toBe(false);
    });

    it('detects a duplicate movement name, ignoring case and spacing', () => {
      const blocks = [wo('2026-12-20').blocks[0], { ...wo('2026-12-20').blocks[0], id: 'b-two', name: 'Wall  Sit' }];
      expect(hasDuplicateBlockName(blocks, 'wall sit')).toBe(true);
      expect(hasDuplicateBlockName(blocks, '  WALL   SIT ')).toBe(true);
      // The movement being replaced never blocks itself, but others still do.
      expect(hasDuplicateBlockName(blocks, 'Wall Sit', 'b-two')).toBe(false);
      expect(hasDuplicateBlockName(blocks, 'Goblet Squat', 'b-two')).toBe(true);
      expect(hasDuplicateBlockName([blocks[0]], 'Goblet Squat', blocks[0].id)).toBe(false);
      expect(hasDuplicateBlockName(blocks, 'Single-leg RDL')).toBe(false);
      expect(hasDuplicateBlockName(blocks, '   ')).toBe(false);
    });
  });

  describe('open custom-exercise editor against newer state', () => {
    const base = wo('2026-12-20');
    const editor = { clientId: 'c1', date: '2026-12-20', workoutId: 'w-2026-12-20' };
    const replaceEditor = { ...editor, blockId: 'b-2026-12-20' };
    const draft = { name: 'Copenhagen Plank Hold', notes: 'Brace the near side', sets: 3, reps: '30s' };

    it('refuses when the selected client changed: another client never owns the workout', () => {
      const otherClient = [{ ...wo('2026-12-20'), id: 'w-someone-else' }];
      expect(applyCustomEditor(otherClient, editor, draft)).toEqual({ ok: false, reason: 'workout-changed' });
      expect(applyCustomEditor(undefined, editor, draft)).toEqual({ ok: false, reason: 'workout-changed' });
    });

    it('refuses when the selected date changed', () => {
      expect(applyCustomEditor([base], { ...editor, date: '2026-12-27' }, draft))
        .toEqual({ ok: false, reason: 'workout-changed' });
    });

    it('refuses when the workout was replaced or removed before saving', () => {
      // A re-created workout on the same day gets a fresh id (blankWorkout).
      expect(applyCustomEditor([{ ...base, id: 'w-recreated' }], editor, draft))
        .toEqual({ ok: false, reason: 'workout-changed' });
      expect(applyCustomEditor([], editor, draft)).toEqual({ ok: false, reason: 'workout-changed' });
    });

    it('refuses when the target block was removed, and writes nothing', () => {
      expect(applyCustomEditor([base], { ...replaceEditor, blockId: 'b-removed' }, draft))
        .toEqual({ ok: false, reason: 'block-removed' });
    });

    it('refuses replacement once any result exists on the target block', () => {
      const withBlock = (patch: Partial<WorkoutBlock>): Workout => ({ ...base, blocks: [{ ...base.blocks[0], ...patch }] });
      const cases: Workout[] = [
        withBlock({ loggedSets: [{ setNumber: 1, kg: 30, reps: 8, completed: true }] }),
        withBlock({ loggedSets: [{ setNumber: 1, kg: 30, reps: 6, completed: false }] }),
        withBlock({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false, durationSec: 45 }] }),
        withBlock({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false, durationLeftSec: 30, durationRightSec: 31 }] }),
        withBlock({ loggedSets: [{ setNumber: 1, kg: 35, reps: null, completed: false }] }),
        withBlock({ rpe: 8 }),
        withBlock({ pain: true }),
        withBlock({ clientNote: 'Sharp pinch' }),
        { ...base, status: 'completed' as const },
        { ...base, completedAt: '2026-12-20T10:00:00.000Z' },
        { ...base, sessionRpe: 7 },
        { ...base, clientFeedback: 'Felt strong' }
      ];
      for (const workout of cases) {
        expect(applyCustomEditor([workout], replaceEditor, draft)).toEqual({ ok: false, reason: 'block-has-results' });
      }
    });

    it('refuses a duplicate movement name and never mutates its inputs', () => {
      // The movement being replaced never blocks itself, so the duplicate is
      // another block sharing the new display name.
      const two: Workout = { ...base, blocks: [
        base.blocks[0],
        { ...base.blocks[0], id: 'b-second', name: 'Bulgarian Split Squat', exerciseId: 'ex-sls', sets: 3, reps: '10-12', loadKg: 15, restSec: 60, notes: '', loggedSets: emptySets(3, 15) }
      ] };
      const frozen = JSON.stringify([two]);
      expect(applyCustomEditor([two], { ...replaceEditor, blockId: 'b-second' }, { ...draft, name: 'goblet   squat' }))
        .toEqual({ ok: false, reason: 'duplicate-name' });
      expect(JSON.stringify([two])).toBe(frozen);
    });

    it('applies a replacement in place with identity, order, superset and prescribed load kept', () => {
      const workout: Workout = { ...base, blocks: [
        base.blocks[0],
        { id: 'b-a2', exerciseId: 'ex-row', name: 'Chest Supported Row', sets: 4, reps: '12', loadKg: 25, restSec: 75, notes: '', loggedSets: emptySets(4, 25) },
        { id: 'b-a3', exerciseId: 'manual:stability ball body saw', name: 'Stability Ball Body Saw', sets: 3, reps: '10', loadKg: 0, restSec: 45, notes: '', supersetWithPrevious: true, loggedSets: emptySets(3, null) }
      ] };
      const result = applyCustomEditor([workout], { ...replaceEditor, blockId: 'b-a2' }, draft);
      if (!result.ok) throw new Error('expected the replacement to apply');
      expect(result.workout.id).toBe(workout.id);
      expect(result.workout.title).toBe(workout.title);
      expect(result.workout.blocks.map(b => b.id)).toEqual([base.blocks[0].id, 'b-a2', 'b-a3']);
      // Neighbouring movements keep their exact objects, superset link included.
      expect(result.workout.blocks[0]).toBe(workout.blocks[0]);
      expect(result.workout.blocks[2]).toBe(workout.blocks[2]);
      expect(result.workout.blocks[2].supersetWithPrevious).toBe(true);
      const replaced = result.workout.blocks[1];
      expect(replaced.exerciseId).toBe('manual:copenhagen plank hold');
      expect(replaced.name).toBe('Copenhagen Plank Hold');
      expect(replaced.sets).toBe(3);
      expect(replaced.reps).toBe('30s');
      expect(replaced.notes).toBe('Brace the near side');
      expect(replaced.loadKg).toBe(25);
      expect(replaced.restSec).toBe(75);
      expect(replaced.loggedSets).toEqual(emptySets(3, 25));
      expect(replaced.supersetWithPrevious).toBeFalsy();
      // The source workout object is never touched.
      expect(workout.blocks).toHaveLength(3);
      expect(workout.blocks[1].name).toBe('Chest Supported Row');
    });

    it('applies a new movement after the existing blocks without touching the inputs', () => {
      const workouts = [base];
      const frozen = JSON.stringify(workouts);
      const result = applyCustomEditor(workouts, editor, draft);
      if (!result.ok) throw new Error('expected the creation to apply');
      expect(JSON.stringify(workouts)).toBe(frozen);
      expect(result.workout.id).toBe(base.id);
      expect(result.workout.blocks[0]).toEqual(base.blocks[0]);
      const added = result.workout.blocks[1];
      expect(added.id).not.toBe(base.blocks[0].id);
      expect(added.name).toBe('Copenhagen Plank Hold');
      expect(added.sets).toBe(3);
      expect(added.reps).toBe('30s');
      expect(added.notes).toBe('Brace the near side');
      expect(added.loggedSets).toEqual(emptySets(3, null));
    });

    it('a valid save still succeeds after a refusal', () => {
      const logged = { ...base, blocks: [{ ...base.blocks[0], loggedSets: [{ setNumber: 1, kg: 30, reps: 8, completed: true }] }] };
      expect(applyCustomEditor([logged], replaceEditor, draft)).toEqual({ ok: false, reason: 'block-has-results' });
      // The coach reopens the editor on the still-unlogged movement next to it.
      const two = { ...base, blocks: [
        base.blocks[0],
        { ...base.blocks[0], id: 'b-second', name: 'Bulgarian Split Squat', exerciseId: 'ex-sls', sets: 3, reps: '10-12', loadKg: 15, restSec: 60, notes: '', loggedSets: emptySets(3, 15) }
      ] };
      expect(applyCustomEditor([two], { ...replaceEditor, blockId: 'b-second' }, draft).ok).toBe(true);
    });
  });
});
