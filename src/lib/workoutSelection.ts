import { ClientProfile, Workout } from '../types';
import {
  addDays, cloneWorkout, hasEditedLoads, hasResults, startOfWeek, upsertWorkout, workoutOn
} from './workouts';

/* ===========================================================================
 * Multi-workout selection: copy several dated workouts at once, move them as
 * one all-or-nothing batch. Pure helpers only: no React, no Supabase, no
 * browser state, so the same rules run in the UI and in unit tests.
 * ======================================================================== */

/** A selected source day and the calendar day it is copied or moved to. */
export interface WorkoutSelectionPair {
  sourceDate: string;
  targetDate: string;
}

export type WorkoutSelectionBlockReason =
  | 'invalid-date'
  | 'source-missing'
  | 'source-protected'
  | 'same-day'
  | 'destination-occupied'
  | 'destination-protected'
  | 'target-overlaps-source'
  | 'duplicate-target'
  | 'duplicate-source'
  | 'cross-client-single-only';

export interface WorkoutSelectionBlocker {
  sourceDate: string;
  targetDate?: string;
  reason: WorkoutSelectionBlockReason;
}

/** What the caller shows and counts; copy returns the updated destination as well. */
export interface WorkoutSelectionOutcome {
  changed: number;
  skipped: number;
  blockers: WorkoutSelectionBlocker[];
}

export interface WorkoutSelectionResult extends WorkoutSelectionOutcome {
  client: ClientProfile;
}

export interface WorkoutSelectionMoveResult extends WorkoutSelectionOutcome {
  source: ClientProfile;
  destination: ClientProfile;
}

/** Real calendar day in YYYY-MM-DD form (same rule the date inputs use). */
export function isValidWorkoutDate(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && addDays(date, 0) === date;
}

/** Calendar-day number in UTC, so DST changes never shift a day count. */
function dayNumber(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

function countBy(dates: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const date of dates) counts.set(date, (counts.get(date) ?? 0) + 1);
  return counts;
}

function occupancyReason(workout: Workout): WorkoutSelectionBlockReason {
  return hasResults(workout) || hasEditedLoads(workout) ? 'destination-protected' : 'destination-occupied';
}

/** Maps selected days of one week onto the same weekdays of another week.
 * The target week is normalised to its Monday, any valid date is accepted as
 * the target, duplicate source dates are removed and dates outside the source
 * week are ignored. */
export function weekSelectionPairs(
  sourceDates: string[],
  sourceWeekStart: string,
  targetWeekStart: string
): WorkoutSelectionPair[] {
  if (!isValidWorkoutDate(sourceWeekStart) || !isValidWorkoutDate(targetWeekStart)) return [];
  const sourceMonday = startOfWeek(sourceWeekStart);
  const targetMonday = startOfWeek(targetWeekStart);
  const seen = new Set<string>();
  const pairs: WorkoutSelectionPair[] = [];
  for (const date of sourceDates) {
    if (!isValidWorkoutDate(date) || seen.has(date)) continue;
    const offset = dayNumber(date) - dayNumber(sourceMonday);
    if (offset < 0 || offset > 6) continue;
    seen.add(date);
    pairs.push({ sourceDate: date, targetDate: addDays(targetMonday, offset) });
  }
  return pairs.sort((a, b) => a.sourceDate.localeCompare(b.sourceDate));
}

/**
 * Copies the selected workouts into the destination calendar.
 *
 * Default-only: an occupied destination day is skipped byte-for-byte (planned
 * or with results) and never overwritten. Every copy is an independent clone
 * with fresh workout and block IDs, `planned` status and empty logged sets;
 * prescriptions, notes, loads, order and superset links are preserved. The
 * source client is never modified, and no duplicate target row is created.
 */
export function copyWorkoutSelection(
  source: ClientProfile,
  destination: ClientProfile,
  pairs: WorkoutSelectionPair[]
): WorkoutSelectionResult {
  const blockers: WorkoutSelectionBlocker[] = [];
  const sourceCounts = countBy(pairs.map((pair) => pair.sourceDate));
  const targetCounts = countBy(pairs.map((pair) => pair.targetDate));
  let next = destination;
  let changed = 0;
  let skipped = 0;

  for (const pair of pairs) {
    const { sourceDate, targetDate } = pair;
    if (!isValidWorkoutDate(sourceDate) || !isValidWorkoutDate(targetDate)) {
      blockers.push({ sourceDate, targetDate, reason: 'invalid-date' });
      skipped++;
      continue;
    }
    if ((sourceCounts.get(sourceDate) ?? 0) > 1) {
      blockers.push({ sourceDate, targetDate, reason: 'duplicate-source' });
      skipped++;
      continue;
    }
    if ((targetCounts.get(targetDate) ?? 0) > 1) {
      blockers.push({ sourceDate, targetDate, reason: 'duplicate-target' });
      skipped++;
      continue;
    }
    if (sourceDate === targetDate) {
      blockers.push({ sourceDate, targetDate, reason: 'same-day' });
      skipped++;
      continue;
    }
    // The source is always read from the untouched source client, even when
    // source and destination are the same client.
    const from = workoutOn(source, sourceDate);
    if (!from) {
      blockers.push({ sourceDate, targetDate, reason: 'source-missing' });
      skipped++;
      continue;
    }
    const occupied = workoutOn(next, targetDate);
    if (occupied) {
      blockers.push({ sourceDate, targetDate, reason: occupancyReason(occupied) });
      skipped++;
      continue;
    }
    next = upsertWorkout(next, cloneWorkout(from, targetDate));
    changed++;
  }

  return { client: next, changed, skipped, blockers };
}

/**
 * Moves the selected workouts inside one client's calendar as one batch.
 *
 * All-or-nothing: if any source is missing, completed, logged or carries
 * edited loads, if any destination is occupied, or if a destination day is
 * another selected source day (a swap or cycle, which the per-row sync cannot
 * do atomically), the original client object comes back untouched. A moved
 * workout keeps its stable ID and every field except its date.
 */
export function moveWorkoutSelection(
  client: ClientProfile,
  pairs: WorkoutSelectionPair[]
): WorkoutSelectionResult {
  if (pairs.length === 0) return { client, changed: 0, skipped: 0, blockers: [] };
  const blockers: WorkoutSelectionBlocker[] = [];
  const sourceCounts = countBy(pairs.map((pair) => pair.sourceDate));
  const targetCounts = countBy(pairs.map((pair) => pair.targetDate));
  const selectedSources = new Set(pairs.map((pair) => pair.sourceDate));

  for (const pair of pairs) {
    const { sourceDate, targetDate } = pair;
    if (!isValidWorkoutDate(sourceDate) || !isValidWorkoutDate(targetDate)) {
      blockers.push({ sourceDate, targetDate, reason: 'invalid-date' });
      continue;
    }
    if ((sourceCounts.get(sourceDate) ?? 0) > 1) {
      blockers.push({ sourceDate, targetDate, reason: 'duplicate-source' });
      continue;
    }
    if ((targetCounts.get(targetDate) ?? 0) > 1) {
      blockers.push({ sourceDate, targetDate, reason: 'duplicate-target' });
      continue;
    }
    if (sourceDate === targetDate) {
      blockers.push({ sourceDate, targetDate, reason: 'same-day' });
      continue;
    }
    const source = workoutOn(client, sourceDate);
    if (!source) {
      blockers.push({ sourceDate, targetDate, reason: 'source-missing' });
      continue;
    }
    if (source.status !== 'planned' || hasResults(source) || hasEditedLoads(source)) {
      blockers.push({ sourceDate, targetDate, reason: 'source-protected' });
      continue;
    }
    if (selectedSources.has(targetDate)) {
      blockers.push({ sourceDate, targetDate, reason: 'target-overlaps-source' });
      continue;
    }
    const occupied = workoutOn(client, targetDate);
    if (occupied) {
      blockers.push({ sourceDate, targetDate, reason: occupancyReason(occupied) });
      continue;
    }
  }

  if (blockers.length > 0) return { client, changed: 0, skipped: pairs.length, blockers };

  const moved = pairs.map((pair) => {
    const source = workoutOn(client, pair.sourceDate) as Workout;
    return { ...source, date: pair.targetDate };
  });
  const remaining = (client.workouts ?? []).filter(
    (workout) => !selectedSources.has(workout.date)
  );
  const workouts = [...remaining, ...moved].sort((a, b) => a.date.localeCompare(b.date));
  return { client: { ...client, workouts }, changed: pairs.length, skipped: 0, blockers: [] };
}

/**
 * Moves one selected planned workout from one client to another as one
 * atomic server row update. The move keeps the workout's stable ID and every
 * field except its date; the destination day must be empty, and the source
 * must be an unprotected planned workout. Same-day moves between different
 * clients are allowed because the calendars are separate.
 *
 * Moving several workouts between two clients requires the additive atomic RPC;
 * by default this helper blocks it until the feature gate is explicitly enabled.
 * Same-client multi-day moves are unchanged.
 */
export function moveWorkoutSelectionBetweenClients(
  source: ClientProfile,
  destination: ClientProfile,
  pairs: WorkoutSelectionPair[],
  options: { allowCrossClientGroup?: boolean } = {}
): WorkoutSelectionMoveResult {
  if (pairs.length === 0) return { source, destination, changed: 0, skipped: 0, blockers: [] };
  if (source.id === destination.id) {
    const result = moveWorkoutSelection(source, pairs);
    return {
      source: result.client, destination: result.client,
      changed: result.changed, skipped: result.skipped, blockers: result.blockers
    };
  }
  if (pairs.length > 1 && !options.allowCrossClientGroup) {
    return {
      source,
      destination,
      changed: 0,
      skipped: pairs.length,
      blockers: pairs.map((pair) => ({
        sourceDate: pair.sourceDate, targetDate: pair.targetDate, reason: 'cross-client-single-only'
      }))
    };
  }
  const blockers: WorkoutSelectionBlocker[] = [];
  const sourceCounts = countBy(pairs.map((pair) => pair.sourceDate));
  const targetCounts = countBy(pairs.map((pair) => pair.targetDate));
  for (const pair of pairs) {
    const { sourceDate, targetDate } = pair;
    if (!isValidWorkoutDate(sourceDate) || !isValidWorkoutDate(targetDate)) {
      blockers.push({ sourceDate, targetDate, reason: 'invalid-date' });
      continue;
    }
    if ((sourceCounts.get(sourceDate) ?? 0) > 1) {
      blockers.push({ sourceDate, targetDate, reason: 'duplicate-source' });
      continue;
    }
    if ((targetCounts.get(targetDate) ?? 0) > 1) {
      blockers.push({ sourceDate, targetDate, reason: 'duplicate-target' });
      continue;
    }
    const from = workoutOn(source, sourceDate);
    if (!from) {
      blockers.push({ sourceDate, targetDate, reason: 'source-missing' });
      continue;
    }
    if (from.status !== 'planned' || hasResults(from) || hasEditedLoads(from)) {
      blockers.push({ sourceDate, targetDate, reason: 'source-protected' });
      continue;
    }
    const occupied = workoutOn(destination, targetDate);
    if (occupied) {
      blockers.push({ sourceDate, targetDate, reason: occupancyReason(occupied) });
      continue;
    }
  }
  if (blockers.length > 0) return { source, destination, changed: 0, skipped: pairs.length, blockers };

  const movedDates = new Set(pairs.map((pair) => pair.sourceDate));
  let nextDestination = destination;
  for (const pair of pairs) {
    const from = workoutOn(source, pair.sourceDate) as Workout;
    nextDestination = upsertWorkout(nextDestination, { ...from, date: pair.targetDate });
  }
  const remaining = (source.workouts ?? []).filter((workout) => !movedDates.has(workout.date));
  return {
    source: { ...source, workouts: remaining },
    destination: nextDestination,
    changed: pairs.length, skipped: 0, blockers: []
  };
}
