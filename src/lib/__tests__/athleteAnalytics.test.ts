import { describe, expect, it } from 'vitest';
import type { ClientProfile, SetLog, Workout, WorkoutBlock } from '../../types';
import { analyticsExercises, comparisonRanges, recordedReps, summarizeTraining, workoutsInRange } from '../athleteAnalytics';
import { loggedExercises, strengthSeries } from '../trends';
import { personalRecords } from '../records';

const set = (reps: number | null, kg: number | null = 20, extra: Partial<SetLog> = {}): SetLog =>
  ({ setNumber: 1, kg, reps, completed: true, ...extra });
const block = (loggedSets: SetLog[], extra: Partial<WorkoutBlock> = {}): WorkoutBlock =>
  ({ id: 'b', exerciseId: 'squat', name: 'Squat', sets: 3, reps: '5', loadKg: 99, restSec: 0, notes: '', loggedSets, ...extra });
const workout = (date: string, blocks: WorkoutBlock[], status: Workout['status'] = 'planned', id = date): Workout =>
  ({ id, date, title: 'Training', focus: '', status, blocks });

describe('athlete training analytics', () => {
  const today = '2026-03-18';
  const range = { from: '2026-03-01', to: '2026-03-31' };
  const report = (rows: Workout[], exercise?: string) => summarizeTraining(rows, range, today, exercise);

  it('distinguishes scheduled, explicitly completed, due, partial and future workouts', () => {
    const r = report([
      workout('2026-03-03', [block([set(5, 40)])], 'completed'),
      workout('2026-03-05', [block([set(5)])]),
      workout('2026-03-08', [block([])]),
      workout('2026-03-18', [block([])]),
      workout('2026-03-20', [block([set(9, 99)])], 'completed'),
      workout('2026-03-22', [], 'planned')
    ]);
    expect(r).toMatchObject({ scheduled: 5, completed: 1, due: 3, partial: 1, missed: 1, upcoming: 2,
      completedSets: 2, trainingDays: 2, weightedSets: 2, volumeKg: 300 });
  });

  it('uses logged values only and keeps repetitions, weighted volume and timed results separate', () => {
    const rows = [workout('2026-03-02', [
      block([set(4, 25, { durationSec: 30 }), set(8, 0), set(6, null), set(null, 80), set(4, Infinity), set(4, 99, { completed: false }),
        set(2.5), set(0), set(-1), set(15, 30)]),
      block([set(60, 90), set(99, 44, { durationSec: 55 }), set(null, null, { durationLeftSec: 20 }),
        set(null, null, { durationRightSec: 25 })], { id: 'timed', reps: '30s' })
    ])];
    const r = report(rows);
    expect(r).toMatchObject({ volumeKg: 4906, weightedSets: 3 });
    expect(r.series).toEqual({ loadKg: [{ date: '2026-03-02', value: 44 }],
      estimateKg: [{ date: '2026-03-02', value: 25 * (1 + 4 / 30) }], reps: [{ date: '2026-03-02', value: 99 }],
      volumeKg: [{ date: '2026-03-02', value: 4906 }], seconds: [{ date: '2026-03-02', value: 60 }],
      leftSeconds: [{ date: '2026-03-02', value: 20 }], rightSeconds: [{ date: '2026-03-02', value: 25 }] });
    expect(recordedReps(block([], { reps: '2 minutes' }), set(65))).toBeNull();
    expect(recordedReps(block([], { reps: '30s' }), set(9, 40, { durationSec: 45 }))).toBe(9);
    expect(recordedReps(block([], { reps: '30s' }), set(9, 40, { durationSec: null }))).toBe(9);
    expect(report([workout('2026-03-04', [block([set(45)], { reps: '30s per side' })])]).series.seconds).toEqual([]);
  });

  it('excludes out-of-range workouts, filters by stable exercise ID, groups days, and picks deterministic records', () => {
    const rows = [
      workout('2026-03-01', [block([set(3, 10)], { exerciseId: 'other' }), block([set(4, 40)])], 'completed'),
      workout('2026-03-01', [block([set(5, 40)])], 'completed', 'second'),
      workout('2026-02-28', [block([set(9, 90)])], 'completed')
    ];
    expect(analyticsExercises(rows).map(e => e.id).sort()).toEqual(['other', 'squat']);
    expect(workoutsInRange(rows, range, 'other').map(w => w.id)).toEqual(['2026-03-01']);
    expect(report(rows, 'squat')).toMatchObject({ scheduled: 2, trainingDays: 1, volumeKg: 360,
      records: [{ id: 'squat', date: '2026-03-01', kg: 40, reps: 5 }] });
    expect(report([], 'squat')).toMatchObject({ scheduled: 0, trainingDays: 0, volumeKg: null, records: [] });
  });

  it('aligns calendar comparisons across DST, month ends and a year boundary', () => {
    expect(comparisonRanges('2026-03-18', 'week')).toEqual({
      current: { from: '2026-03-16', to: '2026-03-18' }, previous: { from: '2026-03-09', to: '2026-03-11' }
    });
    expect(comparisonRanges('2024-03-31', 'month')).toEqual({
      current: { from: '2024-03-01', to: '2024-03-29' }, previous: { from: '2024-02-01', to: '2024-02-29' }
    });
    expect(comparisonRanges('2026-01-03', 'month').previous).toEqual({ from: '2025-12-01', to: '2025-12-03' });
  });

  it('keeps the existing records and progression charts free of timed-load artefacts', () => {
    const client = { workouts: [workout('2026-03-02', [
      block([set(60, 100)], { reps: '30s' }), block([set(5, 20)]), block([set(7, 10)])
    ])] } as ClientProfile;
    expect(loggedExercises(client)[0].sessions).toBe(1);
    expect(personalRecords(client)[0].heaviestKg).toBe(20);
    expect(strengthSeries(client, 'squat').topKg[0].value).toBe(20);
  });
});
