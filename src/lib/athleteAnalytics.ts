import type { SetLog, Workout, WorkoutBlock } from '../types';
import { addDays, estimated1RM, hasResults, parseReps, startOfWeek } from './workouts';

export type DateRange = { from?: string; to: string };
export const positive = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Legacy timed blocks stored elapsed seconds in reps when durationSec was absent. */
function legacyTimedSeconds(block: WorkoutBlock, set: SetLog) {
  return parseReps(block.reps).kind === 'time' && set.durationSec === undefined &&
    set.durationLeftSec == null && set.durationRightSec == null;
}

export function recordedReps(block: WorkoutBlock, set: SetLog): number | null {
  if (!set.completed || !positive(set.reps) || !Number.isSafeInteger(set.reps)) return null;
  // Explicit reps and duration can coexist, including on a time prescription.
  return legacyTimedSeconds(block, set) ? null : set.reps;
}

function recordedSeconds(block: WorkoutBlock, set: SetLog) {
  if (!set.completed) return null;
  if (positive(set.durationSec)) return set.durationSec;
  return legacyTimedSeconds(block, set) && !/side/i.test(block.reps) &&
    positive(set.reps) ? set.reps : null;
}

export function workoutsInRange(workouts: readonly Workout[], range: DateRange, exercise?: string) {
  return workouts.filter(w => w.date <= range.to && (!range.from || w.date >= range.from) &&
    w.blocks.some(b => !exercise || b.exerciseId === exercise));
}

export function analyticsExercises(workouts: readonly Workout[]) {
  const names = new Map<string, string>();
  for (const w of workouts) for (const b of w.blocks) {
    if (b.exerciseId) names.set(b.exerciseId, b.name);
  }
  return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export type ExerciseMetric = 'loadKg' | 'estimateKg' | 'reps' | 'volumeKg' | 'seconds' | 'leftSeconds' | 'rightSeconds';
const keys: ExerciseMetric[] = ['loadKg', 'estimateKg', 'reps', 'volumeKg', 'seconds', 'leftSeconds', 'rightSeconds'];

export function summarizeTraining(workouts: readonly Workout[], range: DateRange, today: string, exercise?: string) {
  const sessions = workoutsInRange(workouts, range, exercise);
  const completed = sessions.filter(w => w.date <= today && w.status === 'completed').length;
  const due = sessions.filter(w => w.date < today || (w.date === today && w.status !== 'planned')).length;
  const upcoming = sessions.filter(w => w.date >= today && (w.date > today || w.status === 'planned')).length;
  let weightedSets = 0, volumeKg = 0, completedSets = 0, partial = 0, missed = 0;
  let painSessions = 0;
  const activeDates = new Set<string>();
  const records = new Map<string, { id: string; name: string; date: string; kg: number; reps: number }>();
  const series = new Map<string, Partial<Record<ExerciseMetric, number>>>();
  for (const w of sessions) {
    if (w.date > today) continue;
    const blocks = w.blocks.filter(b => !exercise || b.exerciseId === exercise);
    let logged = false;
    const day = series.get(w.date) ?? {};
    const max = (key: ExerciseMetric, value: number) => { day[key] = Math.max(day[key] ?? 0, value); };
    for (const b of blocks) for (const s of b.loggedSets) {
      if (!s.completed) continue;
      logged = true;
      completedSets++;
      const reps = recordedReps(b, s);
      const seconds = recordedSeconds(b, s);
      if (seconds !== null) max('seconds', seconds);
      if (positive(s.durationLeftSec)) max('leftSeconds', s.durationLeftSec);
      if (positive(s.durationRightSec)) max('rightSeconds', s.durationRightSec);
      if (reps === null) continue;
      max('reps', reps);
      if (positive(s.kg) && Number.isFinite(s.kg * reps)) {
        const old = records.get(b.exerciseId);
        if (!old || s.kg > old.kg || (s.kg === old.kg && (reps > old.reps || (reps === old.reps && w.date < old.date)))) {
          records.set(b.exerciseId, { id: b.exerciseId, name: b.name, date: w.date, kg: s.kg, reps });
        }
        weightedSets++;
        volumeKg += s.kg * reps;
        day.volumeKg = (day.volumeKg ?? 0) + s.kg * reps;
        max('loadKg', s.kg);
        if (reps <= 10) max('estimateKg', estimated1RM(s.kg, reps));
      }
    }
    series.set(w.date, day);
    if (logged || w.status === 'completed') activeDates.add(w.date);
    const relevantResults = exercise ? hasResults({ ...w, blocks, sessionRpe: undefined, clientFeedback: undefined }) : hasResults(w);
    if (w.status === 'planned' && relevantResults) partial++;
    if (w.status === 'missed' || (w.date < today && w.status === 'planned' && !relevantResults)) missed++;
    if (blocks.some(b => b.pain === true)) painSessions++;
  }

  return { scheduled: sessions.length, completed, due, upcoming, partial, missed, painSessions, completedSets,
    trainingDays: activeDates.size, weightedSets, records: [...records.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)), volumeKg: weightedSets ? volumeKg : null,
    series: Object.fromEntries(keys.map<MetricSeriesEntry>(key => [key, [...series].sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([date, row]) => row[key] === undefined ? [] : [{ date, value: row[key] }])])) as Record<ExerciseMetric, { date: string; value: number }[]> };
}
type MetricSeriesEntry = [ExerciseMetric, { date: string; value: number }[]];

/** Compare like-for-like calendar days within the current and previous periods. */
export function comparisonRanges(end: string, period: 'week' | 'month') {
  if (period === 'week') {
    const from = startOfWeek(end);
    return { current: { from, to: end }, previous: { from: addDays(from, -7), to: addDays(end, -7) } };
  }
  const from = end.slice(0, 7) + '-01';
  const previousEnd = addDays(from, -1);
  const previousFrom = previousEnd.slice(0, 7) + '-01';
  const matchedDay = String(Math.min(Number(end.slice(-2)), Number(previousEnd.slice(-2)))).padStart(2, '0');
  return { current: { from, to: from.slice(0, -2) + matchedDay },
    previous: { from: previousFrom, to: previousFrom.slice(0, -2) + matchedDay } };
}
