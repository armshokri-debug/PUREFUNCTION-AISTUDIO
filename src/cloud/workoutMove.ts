/**
 * Atomic cross-client workout move.
 *
 * A cross-client move is one conditional PATCH of a single workout row:
 *   UPDATE workouts SET client_id = destination, date = target, data = ...
 *   WHERE id = ? AND client_id = source AND updated_at = expected version
 * PostgreSQL applies that as one statement, so it is all-or-nothing:
 *  - RLS checks the old row (source client access) and the new row
 *    (destination client access) in the same statement;
 *  - the unique (client_id, date) constraint refuses a destination day that
 *    was filled concurrently;
 *  - updated_at is the moved row's version, so a concurrent edit is refused;
 *  - the row keeps its stable ID: no delete and no insert are sent.
 *
 * The caller changes local state only after the server acknowledges the row.
 * An ambiguous network failure is resolved by reading the row back: moved ->
 * success, still at source -> failure, unreadable -> unconfirmed with no local
 * change so a fresh session reads the real server state.
 *
 * Moving several workouts between two clients is not one statement; the domain
 * helper restricts cross-client moves to one workout until an atomic multi-row
 * server operation exists.
 */
import { ClientProfile, Workout } from '../types';
import {
  moveWorkoutSelectionBetweenClients,
  type WorkoutSelectionBlocker,
  type WorkoutSelectionPair
} from '../lib/workoutSelection';
import { sortWorkouts, workoutRow, type WorkoutRow } from './rows';
import { stableStringify } from './supabase';
import { isSessionChangeError } from './recordSync';

export interface WorkoutMoveTransport {
  /** Conditional move of one row; null means no row matched the filters. */
  update: (row: WorkoutRow, expectedVersion: string, sourceClientId: string) => Promise<WorkoutRow | null>;
  /** Scoped readback of one row by id, used only to resolve an ambiguous result. */
  read: (id: string) => Promise<WorkoutRow | null>;
}

export type WorkoutMoveFailureCode =
  | 'unsaved'
  | 'occupied'
  | 'forbidden'
  | 'stale'
  | 'missing'
  | 'network'
  | 'ambiguous'
  | 'session';

export const WORKOUT_MOVE_MESSAGES: Record<WorkoutMoveFailureCode, string> = {
  unsaved: 'This workout is not saved yet. Wait for saving or reload before moving it.',
  occupied: 'The destination day already has a workout. Nothing moved.',
  forbidden: 'You do not have permission to move this workout or add it to that client. Nothing moved.',
  stale: 'This workout changed on another device. Nothing moved. Reload and try again.',
  missing: 'The workout or destination client is no longer available. Nothing moved.',
  network: 'The move was not saved. Nothing moved.',
  ambiguous: 'Connection lost before the move was confirmed. Reload to check whether it moved.',
  session: 'Your session changed. Reload before moving workouts.'
};

export type WorkoutMoveOutcome =
  | { status: 'blocked'; blockers: WorkoutSelectionBlocker[] }
  | { status: 'moved'; workout: Workout; version: string }
  | { status: 'failed'; code: WorkoutMoveFailureCode; message: string };

export interface WorkoutMoveInput {
  source: ClientProfile;
  destination: ClientProfile;
  pairs: WorkoutSelectionPair[];
  /** Last server-acknowledged version of the moving workout row. */
  getVersion: (workoutId: string) => string | undefined;
  transport: WorkoutMoveTransport;
  requireActive?: () => void;
}

function failed(code: WorkoutMoveFailureCode, message = WORKOUT_MOVE_MESSAGES[code]): WorkoutMoveOutcome {
  return { status: 'failed', code, message };
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

function normalized(row: WorkoutRow): Workout {
  return { ...row.data, id: row.id, date: row.date };
}

function sameRow(a: WorkoutRow, b: WorkoutRow): boolean {
  return a.id === b.id && a.client_id === b.client_id && a.date === b.date &&
    stableStringify(a.data) === stableStringify(b.data);
}

/**
 * Applies a server-confirmed moved workout to the local roster: removes the
 * stable ID from the source calendar and places it on the destination day.
 */
export function applyWorkoutMove(
  list: ClientProfile[],
  sourceClientId: string,
  destinationClientId: string,
  workout: Workout
): ClientProfile[] {
  if (sourceClientId === destinationClientId) {
    return list.map((client) => client.id !== sourceClientId ? client : {
      ...client,
      workouts: sortWorkouts([
        ...(client.workouts ?? []).filter((w) => w.id !== workout.id && w.date !== workout.date),
        workout
      ])
    });
  }
  return list.map((client) => {
    if (client.id === sourceClientId) {
      return { ...client, workouts: (client.workouts ?? []).filter((w) => w.id !== workout.id) };
    }
    if (client.id === destinationClientId) {
      return {
        ...client,
        workouts: sortWorkouts([
          ...(client.workouts ?? []).filter((w) => w.id !== workout.id && w.date !== workout.date),
          workout
        ])
      };
    }
    return client;
  });
}

/**
 * Runs one cross-client move against the transport. Never mutates the input
 * profiles: the caller commits only a `moved` outcome.
 */
export async function moveWorkoutAtomically(input: WorkoutMoveInput): Promise<WorkoutMoveOutcome> {
  const { source, destination, pairs, getVersion, transport, requireActive } = input;
  const active = () => { requireActive?.(); };

  try {
    active();
    const plan = moveWorkoutSelectionBetweenClients(source, destination, pairs);
    if (plan.changed === 0) return { status: 'blocked', blockers: plan.blockers };
    if (plan.changed !== 1 || pairs.length !== 1) {
      return {
        status: 'blocked',
        blockers: plan.blockers.length ? plan.blockers : pairs.map((pair) => ({
          ...pair, reason: 'cross-client-single-only' as const
        }))
      };
    }

    const pair = pairs[0];
    const from = (source.workouts ?? []).find((workout) => workout.date === pair.sourceDate);
    if (!from) {
      return { status: 'blocked', blockers: [{ ...pair, reason: 'source-missing' }] };
    }
    const moved: Workout = { ...from, date: pair.targetDate };
    const expectedRow = workoutRow(destination.id, moved);
    const sourceRow = workoutRow(source.id, from);
    const version = getVersion(from.id);
    if (!version) return failed('unsaved');
    active();

    const resolveFromReadback = async (
      context: 'no-row' | 'error'
    ): Promise<WorkoutMoveOutcome> => {
      let current: WorkoutRow | null;
      try {
        current = await transport.read(expectedRow.id);
        active();
      } catch (error) {
        if (isSessionChangeError(error)) throw error;
        return failed('ambiguous');
      }
      if (!current) return failed('missing');
      if (sameRow(current, expectedRow)) {
        if (!current.updated_at) return failed('ambiguous');
        return { status: 'moved', workout: normalized(current), version: current.updated_at };
      }
      if (current.client_id === source.id && current.date === pair.sourceDate) {
        if (current.updated_at === version && sameRow(current, sourceRow)) {
          return failed(context === 'error' ? 'network' : 'forbidden');
        }
        return failed('stale');
      }
      if (current.client_id === destination.id && current.date === pair.targetDate) {
        return failed('ambiguous');
      }
      return failed('stale');
    };

    let updated: WorkoutRow | null;
    try {
      updated = await transport.update(expectedRow, version, source.id);
      active();
    } catch (error) {
      if (isSessionChangeError(error)) throw error;
      const code = codeOf(error);
      if (code === '23505') return failed('occupied');
      if (code === '42501') return failed('forbidden');
      if (code === '40001' || code === 'PT409') return failed('stale');
      if (code === '23503') return failed('missing');
      // Unknown/network failures are resolved from the server row itself.
      return resolveFromReadback('error');
    }

    if (updated) {
      if (sameRow(updated, expectedRow) && updated.updated_at) {
        return { status: 'moved', workout: normalized(updated), version: updated.updated_at };
      }
      return failed('ambiguous');
    }
    // Zero rows matched: stale version, source access denied, deleted row, or
    // the move already committed before an earlier ambiguous response.
    return resolveFromReadback('no-row');
  } catch (error) {
    if (isSessionChangeError(error)) throw error;
    return failed('network');
  }
}
