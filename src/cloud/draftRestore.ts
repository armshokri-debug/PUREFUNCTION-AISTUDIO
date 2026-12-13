/**
 * Recovery planning for stored drafts of unsaved changes.
 *
 * `draftRecovery.ts` stores a bounded snapshot of still-unsaved records for one
 * account in this browser. This module turns such a snapshot into a restore
 * plan against a freshly loaded, RLS-scoped roster, with fail-closed rules so
 * restoring can never overwrite newer server state or replay conflicts:
 *
 *  - a stored local edit is applied only when the server row still carries the
 *    exact version the draft was based on. A newer version means another device
 *    changed the record while this one was away — the entry is stale and is
 *    skipped, never written;
 *  - a client the server never acknowledged (no version, no row) is restored
 *    as a create; the persistence engine's exact scoped readback keeps the
 *    create idempotent, so it cannot become a duplicate;
 *  - a row that was acknowledged before but is gone from the roster was deleted
 *    elsewhere: drafts never resurrect deleted records — this holds for clients
 *    and for previously acknowledged workouts alike;
 *  - a stored workout edit is applied only when the server copy still belongs
 *    to the same client on the same date as the draft row: a workout moved to
 *    another client or another date while this device was away is stale;
 *  - a stored workout insert is applied only when its parent client exists (or
 *    is being restored in the same plan) and no other workout already occupies
 *    that client and date, so a restore cannot create duplicate sessions;
 *  - unreadable, mis-shaped or mismatched entries are skipped, never guessed.
 *
 * Restored records re-enter the normal per-record persistence path as local
 * edits: optimistic version checks, held-on-conflict review and the atomic
 * workout batch all apply exactly as to any other unsaved change.
 */
import type { PendingDrafts } from './draftRecovery';
import { type ClientRow, type WorkoutRow } from './rows';
import type { Workout } from '../types';

export interface DraftRestoreContext {
  /** Current server versions from the fresh scoped load. */
  clientVersions: ReadonlyMap<string, string>;
  workoutVersions: ReadonlyMap<string, string>;
  pendingClientIds?: ReadonlySet<string>;
  pendingWorkoutIds?: ReadonlySet<string>;
}

export interface DraftRestorePlan {
  /** Version-matched local profile edits over existing server rows. */
  clients: ClientRow[];
  /** Client creates the server never acknowledged. */
  creates: ClientRow[];
  /** Version-matched local workout edits over existing server rows. */
  workoutEdits: WorkoutRow[];
  /** Workout inserts whose parent exists (or is restored) and whose date is free. */
  workoutInserts: WorkoutRow[];
  /** Entries dropped as stale, conflicting or unreadable; never auto-replayed. */
  skipped: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Runtime narrowing for a stored workout document: the fields every later
 * consumer reads unconditionally (and the planner's date/duplicate checks use)
 * must really be there before the row is trusted. */
const isWorkout = (value: unknown): value is Workout =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.date === 'string' &&
  typeof value.title === 'string' &&
  typeof value.focus === 'string' &&
  typeof value.status === 'string' &&
  Array.isArray(value.blocks);

function clientRowOf(entry: { id: string; row: string }): ClientRow | null {
  try {
    const parsed: unknown = JSON.parse(entry.row);
    if (!isRecord(parsed)) return null;
    const id = typeof parsed.id === 'string' ? parsed.id : null;
    const email = typeof parsed.email === 'string' ? parsed.email : null;
    const data = isRecord(parsed.data) ? parsed.data : null;
    if (!id || !email || !data || id !== entry.id) return null;
    return { id, email, data: data as ClientRow['data'] };
  } catch {
    return null;
  }
}

function workoutRowOf(entry: { id: string; clientId: string; row: string }): WorkoutRow | null {
  try {
    const parsed: unknown = JSON.parse(entry.row);
    if (!isRecord(parsed)) return null;
    const id = typeof parsed.id === 'string' ? parsed.id : null;
    const clientId = typeof parsed.client_id === 'string' ? parsed.client_id : null;
    const date = typeof parsed.date === 'string' ? parsed.date : null;
    const data = isWorkout(parsed.data) ? parsed.data : null;
    if (!id || !clientId || !date || !data || id !== entry.id || clientId !== entry.clientId) return null;
    return { id, client_id: clientId, date, data };
  } catch {
    return null;
  }
}

export function planDraftRestore(
  draft: PendingDrafts,
  roster: { id: string; workouts?: unknown[] }[],
  context: DraftRestoreContext
): DraftRestorePlan {
  const plan: DraftRestorePlan = { clients: [], creates: [], workoutEdits: [], workoutInserts: [], skipped: 0 };
  const rosterById = new Map(roster.map((c) => [c.id, c]));
  const restoredCreates = new Set<string>();
  for (const entry of draft.clients) {
    if (context.pendingClientIds?.has(entry.id)) { plan.skipped += 1; continue; }
    const row = clientRowOf(entry);
    if (!row) { plan.skipped += 1; continue; }
    if (rosterById.has(entry.id)) {
      const serverVersion = context.clientVersions.get(entry.id);
      if (entry.version && serverVersion && entry.version === serverVersion) {
        plan.clients.push(row);
      } else {
        plan.skipped += 1;
      }
    } else if (!entry.version) {
      plan.creates.push(row);
      restoredCreates.add(entry.id);
    } else {
      // Acknowledged before, absent now: the record was deleted elsewhere.
      plan.skipped += 1;
    }
  }
  const occupiedDates = new Set<string>();
  const rosterWorkouts = new Map<string, { clientId: string; date: string }>();
  for (const c of roster) {
    for (const w of (c.workouts ?? []) as { id: string; date: string }[]) {
      rosterWorkouts.set(w.id, { clientId: c.id, date: w.date });
      occupiedDates.add(`${c.id}|${w.date}`);
    }
  }
  for (const entry of draft.workouts) {
    if (context.pendingWorkoutIds?.has(entry.id)) { plan.skipped += 1; continue; }
    const row = workoutRowOf(entry);
    if (!row) { plan.skipped += 1; continue; }
    if (!rosterById.has(entry.clientId) && !restoredCreates.has(entry.clientId)) {
      plan.skipped += 1;
      continue;
    }
    const server = rosterWorkouts.get(entry.id);
    if (server) {
      // The row exists on the server: before a version-matched edit may apply,
      // it must still belong to the same client on the same date. A workout
      // moved to another client or another date while this device was away is
      // stale and is never re-applied blind.
      if (server.clientId !== entry.clientId || server.date !== row.date) {
        plan.skipped += 1;
        continue;
      }
      const serverVersion = context.workoutVersions.get(entry.id);
      if (entry.version && serverVersion && entry.version === serverVersion) {
        plan.workoutEdits.push(row);
      } else {
        plan.skipped += 1;
      }
      continue;
    }
    if (entry.version) {
      // Acknowledged before, absent now: deleted elsewhere. Drafts never
      // resurrect deleted workouts, not even as a re-insert.
      plan.skipped += 1;
      continue;
    }
    const slot = `${row.client_id}|${row.date}`;
    if (occupiedDates.has(slot)) { plan.skipped += 1; continue; }
    occupiedDates.add(slot);
    plan.workoutInserts.push(row);
  }
  return plan;
}
