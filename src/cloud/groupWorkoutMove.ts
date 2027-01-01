/**
 * Atomic multi-workout cross-client move through the additive
 * `public.pf_move_workouts_between_clients` RPC.
 *
 * The RPC checks permission for both clients, expected versions for both
 * clients and every workout row, locks rows in a fixed order and applies every
 * move in one transaction (all or nothing). The caller changes local state
 * only after the server acknowledged every row, or after an exact full readback
 * proved an ambiguous response committed all rows.
 *
 * The browser UI keeps cross-client moves restricted to one workout until the
 * SQL is installed and the feature gate is explicitly approved. This module
 * never falls back to independent per-row PATCH requests.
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
import { isVersionConflictCode } from './versionConflict';

export interface GroupWorkoutMoveItem {
  id: string;
  sourceDate: string;
  targetDate: string;
  expectedVersion: string;
}

export interface GroupWorkoutMovePayload {
  sourceClientId: string;
  destinationClientId: string;
  sourceVersion: string;
  destinationVersion: string;
  moves: GroupWorkoutMoveItem[];
}

export interface GroupWorkoutMoveAcknowledgement {
  workout_id: string;
  updated_version: string;
}

export interface GroupWorkoutMoveTransport {
  /** Single transactional RPC call; null/undefined means no positive acknowledgement. */
  move: (payload: GroupWorkoutMovePayload) => Promise<GroupWorkoutMoveAcknowledgement[] | null>;
  /** Scoped read of the requested rows, used only to resolve an ambiguous result. */
  readWorkouts: (ids: string[]) => Promise<WorkoutRow[]>;
}

export type GroupWorkoutMoveFailureCode =
  | 'unsupported'
  | 'invalid'
  | 'unsaved'
  | 'occupied'
  | 'protected'
  | 'forbidden'
  | 'stale'
  | 'missing'
  | 'network'
  | 'ambiguous'
  | 'session';

export const GROUP_MOVE_MESSAGES: Record<GroupWorkoutMoveFailureCode, string> = {
  unsupported: 'Moving several workouts between clients is not enabled on this server. Nothing moved.',
  invalid: 'The selected workouts cannot be moved. Nothing moved.',
  unsaved: 'A selected workout or client is not saved yet. Wait for saving or reload before moving.',
  occupied: 'One destination day already has a workout. Nothing moved.',
  protected: 'A selected workout has recorded results and cannot be moved. Nothing moved.',
  forbidden: 'You do not have permission to move these workouts or add them to that client. Nothing moved.',
  stale: 'A selected workout or client changed on another device. Nothing moved. Reload and try again.',
  missing: 'A selected workout or client is no longer available. Nothing moved.',
  network: 'The move was not saved. Nothing moved.',
  ambiguous: 'Connection lost before the move was confirmed. Reload to check whether it moved.',
  session: 'Your session changed. Reload before moving workouts.'
};

export type GroupWorkoutMoveOutcome =
  | { status: 'blocked'; blockers: WorkoutSelectionBlocker[] }
  | { status: 'moved'; workouts: { workout: Workout; version: string }[] }
  | { status: 'failed'; code: GroupWorkoutMoveFailureCode; message: string };

export interface GroupWorkoutMoveInput {
  source: ClientProfile;
  destination: ClientProfile;
  pairs: WorkoutSelectionPair[];
  getWorkoutVersion: (workoutId: string) => string | undefined;
  getClientVersion: (clientId: string) => string | undefined;
  transport: GroupWorkoutMoveTransport;
  requireActive?: () => void;
}

export interface PlannedGroupMove {
  item: GroupWorkoutMoveItem;
  sourceWorkout: Workout;
  movedWorkout: Workout;
  sourceRow: WorkoutRow;
  expectedRow: WorkoutRow;
}

function failed(code: GroupWorkoutMoveFailureCode, message = GROUP_MOVE_MESSAGES[code]): GroupWorkoutMoveOutcome {
  return { status: 'failed', code, message };
}

function normalized(row: WorkoutRow): Workout {
  return { ...row.data, id: row.id, date: row.date };
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String((error as { message?: unknown } | null | undefined)?.message ?? '');
}

/**
 * Applies all server-confirmed moved workouts to the local roster at once:
 * removes the stable IDs from the source calendar and places them on their
 * destination days. No other client or workout is touched.
 */
export function applyGroupWorkoutMove(
  list: ClientProfile[],
  sourceClientId: string,
  destinationClientId: string,
  workouts: Workout[]
): ClientProfile[] {
  const movedIds = new Set(workouts.map((w) => w.id));
  const movedDates = new Set(workouts.map((w) => w.date));
  if (sourceClientId === destinationClientId) {
    return list.map((client) => client.id !== sourceClientId ? client : {
      ...client,
      workouts: sortWorkouts([
        ...(client.workouts ?? []).filter((w) => !movedIds.has(w.id) && !movedDates.has(w.date)),
        ...workouts
      ])
    });
  }
  return list.map((client) => {
    if (client.id === sourceClientId) {
      return { ...client, workouts: (client.workouts ?? []).filter((w) => !movedIds.has(w.id)) };
    }
    if (client.id === destinationClientId) {
      return {
        ...client,
        workouts: sortWorkouts([
          ...(client.workouts ?? []).filter((w) => !movedIds.has(w.id) && !movedDates.has(w.date)),
          ...workouts
        ])
      };
    }
    return client;
  });
}

export function planGroupWorkoutMove(
  source: ClientProfile,
  destination: ClientProfile,
  pairs: WorkoutSelectionPair[],
  getWorkoutVersion: (workoutId: string) => string | undefined
): { ok: true; planned: PlannedGroupMove[] } | { ok: false; outcome: GroupWorkoutMoveOutcome } {
  const plan = moveWorkoutSelectionBetweenClients(source, destination, pairs, { allowCrossClientGroup: true });
  if (plan.changed === 0) return { ok: false, outcome: { status: 'blocked', blockers: plan.blockers } };
  if (source.id === destination.id) {
    return { ok: false, outcome: failed('invalid', 'Choose a different destination client. Nothing moved.') };
  }
  const planned: PlannedGroupMove[] = [];
  for (const pair of pairs) {
    const sourceWorkout = (source.workouts ?? []).find((w) => w.date === pair.sourceDate);
    if (!sourceWorkout) {
      return { ok: false, outcome: { status: 'blocked', blockers: [{ ...pair, reason: 'source-missing' }] } };
    }
    const expectedVersion = getWorkoutVersion(sourceWorkout.id);
    if (!expectedVersion) return { ok: false, outcome: failed('unsaved') };
    const movedWorkout: Workout = { ...sourceWorkout, date: pair.targetDate };
    planned.push({
      item: {
        id: sourceWorkout.id,
        sourceDate: pair.sourceDate,
        targetDate: pair.targetDate,
        expectedVersion
      },
      sourceWorkout,
      movedWorkout,
      sourceRow: workoutRow(source.id, sourceWorkout),
      expectedRow: workoutRow(destination.id, movedWorkout)
    });
  }
  planned.sort((a, b) => a.item.id.localeCompare(b.item.id));
  return { ok: true, planned };
}

export async function moveWorkoutsGroupAtomically(input: GroupWorkoutMoveInput): Promise<GroupWorkoutMoveOutcome> {
  const {
    source, destination, pairs, getWorkoutVersion, getClientVersion, transport, requireActive
  } = input;
  const active = () => { requireActive?.(); };

  try {
    active();
    const plannedResult = planGroupWorkoutMove(source, destination, pairs, getWorkoutVersion);
    if (!plannedResult.ok) return plannedResult.outcome;
    const planned = plannedResult.planned;
    const sourceVersion = getClientVersion(source.id);
    const destinationVersion = getClientVersion(destination.id);
    if (!sourceVersion || !destinationVersion) return failed('unsaved');
    active();

    const payload: GroupWorkoutMovePayload = {
      sourceClientId: source.id,
      destinationClientId: destination.id,
      sourceVersion,
      destinationVersion,
      moves: planned.map((entry) => entry.item)
    };

    const completeAcknowledgement = (acks: GroupWorkoutMoveAcknowledgement[] | null):
      { workout: Workout; version: string }[] | null => {
      if (!acks || acks.length !== planned.length) return null;
      const versions = new Map<string, string>();
      for (const ack of acks) {
        if (!ack || typeof ack.workout_id !== 'string' || typeof ack.updated_version !== 'string'
            || !ack.updated_version) return null;
        if (!planned.some((entry) => entry.item.id === ack.workout_id)) return null;
        if (versions.has(ack.workout_id)) return null;
        versions.set(ack.workout_id, ack.updated_version);
      }
      if (versions.size !== planned.length) return null;
      const result: { workout: Workout; version: string }[] = [];
      for (const entry of planned) {
        const version = versions.get(entry.item.id);
        if (!version) return null;
        result.push({ workout: entry.movedWorkout, version });
      }
      return result;
    };

    const resolveFromReadback = async (
      context: 'error' | 'incomplete-ack'
    ): Promise<GroupWorkoutMoveOutcome> => {
      let rows: WorkoutRow[];
      try {
        rows = await transport.readWorkouts(planned.map((entry) => entry.item.id));
        active();
      } catch (error) {
        if (isSessionChangeError(error)) throw error;
        return failed('ambiguous');
      }
      if (!Array.isArray(rows)) return failed('ambiguous');
      const byId = new Map<string, WorkoutRow>();
      for (const row of rows) {
        if (row && typeof row.id === 'string') byId.set(row.id, row);
      }
      let movedExact = 0;
      let sourceExact = 0;
      let sourceChanged = false;
      const movedResults: { workout: Workout; version: string }[] = [];
      for (const entry of planned) {
        const row = byId.get(entry.item.id);
        if (!row) continue;
        const rowData = stableStringify(row.data);
        if (row.client_id === destination.id && row.date === entry.item.targetDate &&
            rowData === stableStringify(entry.movedWorkout)) {
          movedExact += 1;
          if (row.updated_at) {
            movedResults.push({ workout: normalized(row), version: row.updated_at });
          }
        } else if (row.client_id === source.id && row.date === entry.item.sourceDate &&
                   rowData === stableStringify(entry.sourceWorkout)) {
          if (row.updated_at === entry.item.expectedVersion) sourceExact += 1;
          else sourceChanged = true;
        } else {
          sourceChanged = true;
        }
      }
      if (movedExact === planned.length && movedResults.length === planned.length) {
        return { status: 'moved', workouts: movedResults };
      }
      if (sourceExact === planned.length) {
        return context === 'error' ? failed('network') : failed('ambiguous');
      }
      if (sourceChanged) return failed('stale');
      return failed('ambiguous');
    };

    let acks: GroupWorkoutMoveAcknowledgement[] | null;
    try {
      acks = await transport.move(payload);
      active();
    } catch (error) {
      if (isSessionChangeError(error)) throw error;
      const code = codeOf(error);
      const message = messageOf(error);
      if (code === '42501' || /Client unavailable/i.test(message)) return failed('forbidden');
      if (code === '23505' || /Destination day occupied/i.test(message)) return failed('occupied');
      if (code === '23503') return failed('missing');
      if (code === '22023' || code === '22007' || code === '22008') return failed('invalid');
      if (code === 'PGRST202' || (/pf_move_workouts_between_clients/i.test(message) &&
          /(not find|does not exist|schema cache)/i.test(message))) {
        return failed('unsupported');
      }
      if (/recorded results/i.test(message)) return failed('protected');
      if (isVersionConflictCode(code) || /(?:Workout|Client) changed/i.test(message)) {
        return failed('stale');
      }
      return resolveFromReadback('error');
    }

    const acknowledged = completeAcknowledgement(acks);
    if (acknowledged) return { status: 'moved', workouts: acknowledged };
    return resolveFromReadback('incomplete-ack');
  } catch (error) {
    if (isSessionChangeError(error)) throw error;
    return failed('network');
  }
}
