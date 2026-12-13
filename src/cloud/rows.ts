/**
 * Shared row shapes for the cloud store: one row per client (profile without
 * workouts) and one row per workout, so a coach editing a program and a client
 * logging a session never overwrite each other's rows.
 *
 * These helpers are the single definition of what "the current state of a
 * record" means. Both the store and the per-record persistence engine
 * (`recordSync.ts`) build and compare rows through them, so a record's pending
 * status can never depend on which side computed it.
 */
import { ClientProfile, Workout } from '../types';
import { stableStringify } from './supabase';

export interface ClientRow {
  updated_at?: string;
  id: string;
  email: string;
  data: Omit<ClientProfile, 'workouts' | 'weeklyWorkouts'>;
}
export interface WorkoutRow {
  updated_at?: string;
  id: string;
  client_id: string;
  date: string;
  data: Workout;
}

export const clientRow = (c: ClientProfile): ClientRow => {
  const { workouts: _w, weeklyWorkouts: _ww, coachNotes: _notes, ...doc } = c;
  return { id: c.id, email: (c.email ?? '').trim().toLowerCase(), data: doc };
};
export const workoutRow = (clientId: string, w: Workout): WorkoutRow => ({
  id: w.id,
  client_id: clientId,
  date: w.date,
  data: w
});

export const sortWorkouts = (list: Workout[]) => [...list].sort((a, b) => a.date.localeCompare(b.date));

/** What the server last acknowledged, keyed by record id. */
export interface SyncMaps {
  pushedClients: Map<string, string>;
  pushedWorkouts: Map<string, string>;
  clientVersions: Map<string, string>;
  workoutVersions: Map<string, string>;
}

const NO_HELD: ReadonlySet<string> = new Set<string>();

/**
 * True when any record still differs from the last state the server
 * acknowledged — including records held for review. Held records never
 * auto-persist (a conflict needs the user), but their unsaved local state is
 * real work and must report as pending instead of silently disappearing.
 */
export function hasPendingChanges(
  list: ClientProfile[],
  maps: SyncMaps,
  isCoach: boolean,
  heldClients: ReadonlySet<string> = NO_HELD,
  heldWorkouts: ReadonlySet<string> = NO_HELD
): boolean {
  const liveClientIds = new Set(list.map((c) => c.id));
  if (isCoach) {
    for (const id of maps.pushedClients.keys()) {
      if (!liveClientIds.has(id) && !heldClients.has(id)) return true;
    }
  }
  const liveWorkoutIds = new Set<string>();
  for (const c of list) {
    if (!heldClients.has(c.id) && maps.pushedClients.get(c.id) !== stableStringify(clientRow(c))) return true;
    for (const w of c.workouts ?? []) {
      liveWorkoutIds.add(w.id);
      if (!heldWorkouts.has(w.id) && maps.pushedWorkouts.get(w.id) !== stableStringify(workoutRow(c.id, w))) return true;
    }
  }
  if (isCoach) {
    for (const id of maps.pushedWorkouts.keys()) {
      if (!liveWorkoutIds.has(id) && !heldWorkouts.has(id)) return true;
    }
  }
  return false;
}