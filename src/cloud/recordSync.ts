/**
 * Isolated, dependency-aware per-record persistence.
 *
 * The old store flushed the whole roster through one serial pass: any single
 * conflict (SQLSTATE 40001/PT409, 42501, 23505, 23503) set a global block that
 * stopped every later save — creating a client, logging a workout, saving an
 * assessment — until a full reload, and a reload discarded the unsaved work.
 * That conflation is what surfaces as "Data needs a fresh load. Your changes
 * could not be saved safely."
 *
 * This engine persists one record at a time and keeps records independent:
 *  - a failure is recorded against the record that produced it, never against
 *    the roster; every unrelated record still saves;
 *  - deterministically held failures (version conflicts the merge cannot
 *    reconcile, authorization, duplicates, missing relations) are never
 *    auto-retried — they wait for explicit review, while transient failures
 *    keep the existing bounded retry backoff;
 *  - the only enforced ordering is the foreign key: a workout whose client
 *    create failed this round is deferred to the next round, not failed;
 *  - the atomic multi-workout batch is preserved exactly: on success it is
 *    acknowledged as one operation, and on an ambiguous acknowledgement, a
 *    network failure or a deterministic rejection the whole batch stays pending
 *    and is retried as a batch — individual writes are never substituted for a
 *    half-applied batch;
 *  - new clients are attempted before unrelated profile updates (a pending
 *    create is what the coach is waiting on), and idempotent create intents are
 *    recognized by exact scoped readback rather than blindly re-inserted.
 *
 * Every transport call is injected, so the same engine runs against the real
 * browser client and against synthetic actors in tests and the native
 * acceptance stack.
 */
import { ClientProfile, Workout } from '../types';
import { stableStringify } from './supabase';
import {
  clientSaveProblem,
  persistNewClient,
  type NewClientRow,
  type ObservedClientRow
} from './clientCreation';
import { mergeIndependentJson, saveWithIndependentRebase } from './independentRebase';
import { syncRetryDelay } from './syncRetry';
import { workoutResults } from './workoutResults';
import { clientRow, workoutRow, type ClientRow, type WorkoutRow, type SyncMaps } from './rows';

export const SESSION_CHANGED_MESSAGE = 'Save session changed';

/** The control error that aborts the round without recording a record failure. */
export function isSessionChangeError(error: unknown): boolean {
  return error instanceof Error && error.message === SESSION_CHANGED_MESSAGE;
}

export type RecordKind = 'client' | 'workout';
export type RecordIntent = 'create' | 'update' | 'delete';

export interface RecordFailure {
  kind: RecordKind;
  id: string;
  /** For workouts: the owning client. Lets the UI explain which client is affected. */
  clientId?: string;
  intent: RecordIntent;
  /** Machine code only; never the record, the note or the workout content. */
  code?: string;
  message: string;
  /** Transient failures retry with bounded backoff; held failures wait for review. */
  retriable: boolean;
  /** Raw transport error, used only for retry backoff classification and monitoring. */
  error?: unknown;
}

/** A profile write succeeded while the coach kept editing: the reconciled result. */
export interface ProfileMerge {
  id: string;
  data: Record<string, unknown>;
  email: string;
}

export interface BatchWorkoutChange {
  id: string;
  client_id: string;
  date: string;
  data: Workout;
  expected_version: string | null;
}
export interface BatchAcknowledgement {
  workout_id: string;
  updated_version: string;
}

export interface RecordSyncTransport {
  /** Version-checked delete; true only when the server acknowledged the row. */
  deleteWorkout: (id: string, version: string) => Promise<boolean>;
  /** Scoped read of one client row including its server version. */
  readClient: (id: string) => Promise<ClientRow | null>;
  /** Version-checked update; returns the new server version or null when stale. */
  updateClient: (row: ClientRow, expected: string) => Promise<string | null>;
  /** Scoped create acknowledgement read, including the owning coach. */
  readClientForCreate: (id: string) => Promise<ObservedClientRow[]>;
  insertClient: (row: NewClientRow) => Promise<{ error: unknown }>;
  saveWorkoutResults: (
    workoutId: string, clientId: string, expected: string, results: ReturnType<typeof workoutResults>
  ) => Promise<string | null>;
  updateWorkout: (row: WorkoutRow, expected: string) => Promise<string | null>;
  insertWorkout: (row: WorkoutRow) => Promise<string | null>;
  /** Atomic coach batch; null result or an error means nothing was acknowledged. */
  saveWorkoutBatch: (changes: BatchWorkoutChange[]) => Promise<BatchAcknowledgement[] | null>;
}

export interface RecordSyncInput {
  /** Live list getter: in-session edits made while awaiting the server are seen. */
  getList: () => ClientProfile[];
  maps: SyncMaps;
  isCoach: boolean;
  actor: { id: string; clientId: string | null };
  transport: RecordSyncTransport;
  /** Throws SESSION_CHANGED_MESSAGE when the round must stop without recording. */
  requireActive: () => void;
  /** Records already held for review: skipped, never auto-retried. */
  heldClients?: ReadonlySet<string>;
  heldWorkouts?: ReadonlySet<string>;
}

export interface RecordSyncResult {
  failures: RecordFailure[];
  profileMerges: ProfileMerge[];
}

const HELD_CODES = ['40001', 'PT409', '42501', '23505', '23503'];

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

function messageFor(kind: RecordKind, code: string | undefined, intent: RecordIntent, error: unknown): string {
  if (code && HELD_CODES.includes(code)) {
    if (kind === 'client') return clientSaveProblem(code, intent === 'create');
    if (code === '23505') return 'A workout already exists for this client and day. Your unsaved work has not been confirmed.';
    if (code === '23503') return 'The client record for this workout is missing or changed. Your unsaved work has not been confirmed.';
    if (code === '42501') return 'The server did not authorize this change. Your unsaved work has not been confirmed.';
    return 'This workout changed on another device. Your unsaved work has not been confirmed. Reload the latest data before editing again.';
  }
  const raw = error instanceof Error ? error.message : '';
  if (raw) return `${raw} Your unsaved work has not been confirmed.`;
  return 'This change could not be confirmed saved. Check your connection and try again.';
}

function failureOf(
  error: unknown, kind: RecordKind, id: string, intent: RecordIntent, clientId?: string
): RecordFailure {
  const code = codeOf(error);
  return {
    kind,
    id,
    clientId,
    intent,
    code,
    message: messageFor(kind, code, intent, error),
    // syncRetryDelay already refuses retries for conflicts, permissions,
    // duplicates and unknown deterministic failures; only genuine transient
    // network/server failures return a delay.
    retriable: syncRetryDelay(error, 0) !== null,
    error
  };
}

function heldFailure(
  kind: RecordKind, id: string, intent: RecordIntent, code: string | undefined, message: string, clientId?: string
): RecordFailure {
  return { kind, id, clientId, intent, code, message, retriable: false };
}

/**
 * One persistence round over the current roster. Mutates `maps` for every
 * record the server acknowledged; returns per-record failures and reconciled
 * profiles. Never throws for a record problem: only a session change (an
 * explicit abort) propagates.
 */
export async function syncRecords(input: RecordSyncInput): Promise<RecordSyncResult> {
  const { getList, maps, isCoach, actor, transport, requireActive, heldClients, heldWorkouts } = input;
  const failures: RecordFailure[] = [];
  const profileMerges: ProfileMerge[] = [];
  const list = getList();
  const liveClientIds = new Set(list.map((c) => c.id));
  const liveWorkouts = new Map<string, { json: string; row: WorkoutRow }>();
  for (const c of list) {
    for (const w of c.workouts ?? []) {
      liveWorkouts.set(w.id, { json: stableStringify(workoutRow(c.id, w)), row: workoutRow(c.id, w) });
    }
  }
  // Clients whose create failed this round: their workouts cannot insert yet
  // (foreign key) and are deferred to the next round instead of being failed.
  const deferredClients = new Set<string>();

  const guard = () => requireActive();

  /* ---- 1) removals: workouts the coach deleted (version-checked), and the
   *    unsupported local client removal, held per record ------------------ */
  if (isCoach) {
    for (const id of [...maps.pushedClients.keys()]) {
      if (liveClientIds.has(id) || heldClients?.has(id)) continue;
      failures.push(heldFailure('client', id, 'delete', '42501',
        'This client removal was not sent: use the safe server-side deletion or Archive. No data was deleted.'));
    }
    for (const id of [...maps.pushedWorkouts.keys()]) {
      if (liveWorkouts.has(id) || heldWorkouts?.has(id)) continue;
      const version = maps.workoutVersions.get(id);
      if (!version) {
        failures.push(heldFailure('workout', id, 'delete', undefined,
          'Missing workout version. Reload before saving.'));
        continue;
      }
      try {
        guard();
        const acknowledged = await transport.deleteWorkout(id, version);
        guard();
        if (!acknowledged) {
          failures.push(heldFailure('workout', id, 'delete', '40001',
            'A workout changed on another device before deletion. Reload before saving.'));
          continue;
        }
        maps.pushedWorkouts.delete(id);
        maps.workoutVersions.delete(id);
      } catch (error) {
        if (isSessionChangeError(error)) throw error;
        guard();
        failures.push(failureOf(error, 'workout', id, 'delete'));
      }
    }
  }

  /* ---- 2) client profiles: new intents first, then updates -------------- */
  const changedClients = list
    .map((c) => {
      const row = clientRow(c);
      return { row, json: stableStringify(row) };
    })
    .filter((x) => maps.pushedClients.get(x.row.id) !== x.json
      && !heldClients?.has(x.row.id));
  // A new client never depends on unrelated existing profile versions; attempt
  // creates first so the coach's pending addition lands even when an unrelated
  // profile is conflicting.
  changedClients.sort((a, b) =>
    Number(maps.pushedClients.has(a.row.id)) - Number(maps.pushedClients.has(b.row.id)));

  for (const x of changedClients) {
    guard();
    if (!isCoach && x.row.id !== actor.clientId) {
      failures.push(heldFailure('client', x.row.id, 'update', undefined, 'Own profile only.'));
      continue;
    }
    const baseline = maps.pushedClients.get(x.row.id);
    if (baseline !== undefined) {
      const version = maps.clientVersions.get(x.row.id);
      if (!version) {
        failures.push(heldFailure('client', x.row.id, 'update', undefined,
          'Missing profile version. Reload before saving.'));
        continue;
      }
      const base = JSON.parse(baseline) as ClientRow;
      try {
        const confirmed = await saveWithIndependentRebase(base, x.row, version, {
          active: requireActive,
          read: async () => {
            const row = await transport.readClient(x.row.id);
            if (!row) return null;
            return {
              row: clientRow({ ...row.data, id: row.id, email: row.email, workouts: [] }),
              version: row.updated_at ?? ''
            };
          },
          write: async (row, expected) => transport.updateClient(row, expected)
        });
        guard();
        maps.clientVersions.set(x.row.id, confirmed.version);
        maps.pushedClients.set(x.row.id, stableStringify(confirmed.row));
        // Reconcile edits made while awaiting the server without replacing
        // workouts, notes or a newer local profile.
        const latest = getList().find((c) => c.id === x.row.id);
        if (!latest) {
          failures.push(heldFailure('client', x.row.id, 'update', '40001',
            'Client changed during save. Reload before saving.'));
          continue;
        }
        const rebased = mergeIndependentJson(x.row, clientRow(latest), confirmed.row);
        if (!rebased.ok) {
          // The acknowledged write stands; the newer local edit is kept and
          // held for explicit review instead of blocking other records.
          failures.push(heldFailure('client', x.row.id, 'update', '40001',
            'New local edits conflict with the acknowledged profile. Review this client before saving again.'));
          continue;
        }
        profileMerges.push({ id: latest.id, data: rebased.value.data, email: rebased.value.email });
      } catch (error) {
        if (isSessionChangeError(error)) throw error;
        guard();
        failures.push(failureOf(error, 'client', x.row.id, 'update'));
      }
      continue;
    }
    if (!isCoach) {
      failures.push(heldFailure('client', x.row.id, 'create', '42501',
        'Clients cannot create profiles.'));
      continue;
    }
    try {
      const version = await persistNewClient(x.row, actor.id, {
        read: async () => transport.readClientForCreate(x.row.id),
        insert: async () => transport.insertClient(x.row)
      });
      guard();
      maps.clientVersions.set(x.row.id, version);
      maps.pushedClients.set(x.row.id, x.json);
    } catch (error) {
      if (isSessionChangeError(error)) throw error;
      guard();
      failures.push(failureOf(error, 'client', x.row.id, 'create'));
      deferredClients.add(x.row.id);
    }
  }

  /* ---- 3) workouts: atomic coach batch with per-row isolation fallback -- */
  const changedWorkouts = [...liveWorkouts.values()]
    .filter((x) => maps.pushedWorkouts.get(x.row.id) !== x.json && !heldWorkouts?.has(x.row.id));
  // Workouts of a client whose create failed this round cannot insert yet
  // (foreign key): they wait for the next round instead of being failed.
  const dueWorkouts = changedWorkouts.filter((x) => !deferredClients.has(x.row.client_id) &&
    !(heldClients?.has(x.row.client_id) && !maps.pushedClients.has(x.row.client_id)));
  const processedWorkouts = new Set<string>();
  // A cross-client Move changes client_id in place. Never send more than one
  // such row as independent PATCHes in the same round; group moves must use
  // the atomic RPC path and update their own baseline.
  if (isCoach) {
    const crossClientWorkouts = dueWorkouts.filter(({ row }) => {
      const baseline = maps.pushedWorkouts.get(row.id);
      if (!baseline) return false;
      try {
        return (JSON.parse(baseline) as WorkoutRow).client_id !== row.client_id;
      } catch {
        return false;
      }
    });
    if (crossClientWorkouts.length > 1) {
      for (const { row } of crossClientWorkouts) {
        processedWorkouts.add(row.id);
        failures.push(heldFailure('workout', row.id, 'update', 'PT409',
          'Move one workout at a time between clients. Nothing was sent.', row.client_id));
      }
    }
  }

  if (isCoach && dueWorkouts.length > 1) {
    const batchable: BatchWorkoutChange[] = [];
    for (const { row } of dueWorkouts) {
      if (processedWorkouts.has(row.id)) continue;
      const version = maps.workoutVersions.get(row.id);
      if (!version && maps.pushedWorkouts.has(row.id)) {
        failures.push(heldFailure('workout', row.id, 'update', undefined,
          'Missing workout version. Reload before saving.', row.client_id));
        processedWorkouts.add(row.id);
        continue;
      }
      const baseline = maps.pushedWorkouts.get(row.id);
      // The plan batch requires contributing access for every row. Results-only
      // edits must instead retain the existing per-record secure result path,
      // including when a delivering coach logs multiple sessions offline.
      // Never split or replay an already submitted plan batch.
      // A cross-client Move changes the row's client_id in place, so the batch RPC
      // (which looks up rows by id and client_id) cannot apply it; send it as the
      // existing single-row version-checked update instead.
      const baselineRow = baseline ? JSON.parse(baseline) as WorkoutRow : null;
      if (version && baselineRow && (baselineRow.client_id !== row.client_id ||
          workoutPrescription(baselineRow) === workoutPrescription(row))) continue;
      batchable.push({ ...row, expected_version: version ?? null });
    }
    if (batchable.length > 1) {
      let acknowledged: BatchAcknowledgement[] | null = null;
      let batchError: unknown = null;
      try {
        guard();
        acknowledged = await transport.saveWorkoutBatch(batchable);
        guard();
      } catch (error) {
        if (isSessionChangeError(error)) throw error;
        guard();
        batchError = error;
      }
      const versions = new Map<string, string>((acknowledged ?? []).map(
        (row: BatchAcknowledgement) => [row.workout_id, row.updated_version]
      ));
      if (acknowledged && batchable.every((c) => versions.get(c.id))) {
        for (const change of batchable) {
          maps.workoutVersions.set(change.id, versions.get(change.id)!);
          maps.pushedWorkouts.set(change.id,
            stableStringify(workoutRow(change.client_id, change.data)));
          processedWorkouts.add(change.id);
        }
      } else {
        // The batch is atomic on the server, and an ambiguous acknowledgement
        // or a network failure leaves it unknown which rows committed. Never
        // fall back to individual writes here: a per-row retry could replay a
        // half-applied batch out of order. The whole batch stays pending and is
        // retried as a batch (the RPC acknowledges identical writes), with
        // bounded backoff for transient failures and an explicit reload for
        // deterministic conflicts.
        const retriable = batchError === null || syncRetryDelay(batchError, 0) !== null;
        const code = codeOf(batchError ?? undefined);
        for (const change of batchable) {
          processedWorkouts.add(change.id);
          if (retriable) {
            // An empty/ambiguous acknowledgement is retriable by definition;
            // a transient transport error keeps its own classification.
            const failure = failureOf(
              batchError ?? { message: 'Workout batch was not acknowledged' },
              'workout', change.id, 'update', change.client_id
            );
            failures.push({ ...failure, retriable: true });
          } else {
            failures.push(heldFailure('workout', change.id, 'update', code,
              code === '40001' || code === 'PT409'
                ? 'A workout in this group changed on another device. Your unsaved work has not been confirmed. Reload the latest data before editing again.'
                : messageFor('workout', code, 'update', batchError),
              change.client_id));
          }
        }
      }
    }
  }
  for (const x of dueWorkouts) {
    if (processedWorkouts.has(x.row.id)) continue;
    await persistOneWorkout(x.row, maps, isCoach, actor, transport, failures, requireActive);
  }

  return { failures, profileMerges };
}

function workoutPrescription(row: WorkoutRow) {
  const { status, completedAt, sessionRpe, clientFeedback, blocks, ...prescription } = row.data;
  return stableStringify({
    id: row.id, client_id: row.client_id, date: row.date,
    data: {
      ...prescription,
      blocks: blocks.map(({ loggedSets, rpe, pain, clientNote, ...block }) => block)
    }
  });
}

async function persistOneWorkout(
  row: WorkoutRow,
  maps: SyncMaps,
  isCoach: boolean,
  actor: { id: string; clientId: string | null },
  transport: RecordSyncTransport,
  failures: RecordFailure[],
  requireActive: () => void
): Promise<boolean> {
  const guard = () => requireActive();
  try {
    guard();
    const version = maps.workoutVersions.get(row.id);
    if (!isCoach) {
      if (!version || row.client_id !== actor.clientId) {
        failures.push(heldFailure('workout', row.id, 'update', undefined, 'Existing own workouts only.', row.client_id));
        return false;
      }
      const confirmed = await transport.saveWorkoutResults(row.id, row.client_id, version, workoutResults(row.data));
      guard();
      if (!confirmed) {
        failures.push(heldFailure('workout', row.id, 'update', undefined, 'Workout result was not saved.', row.client_id));
        return false;
      }
      maps.workoutVersions.set(row.id, confirmed);
    } else if (maps.pushedWorkouts.has(row.id)) {
      if (!version) {
        failures.push(heldFailure('workout', row.id, 'update', undefined,
          'Missing workout version. Reload before saving.', row.client_id));
        return false;
      }
      const previous = maps.pushedWorkouts.get(row.id);
      const resultOnly = previous !== undefined &&
        workoutPrescription(JSON.parse(previous) as WorkoutRow) === workoutPrescription(row);
      let confirmed: string | null;
      if (resultOnly) {
        // Result-only edits use the restricted RPC so a delivering shared coach
        // can log results without direct UPDATE permission on workouts.
        confirmed = await transport.saveWorkoutResults(row.id, row.client_id, version, workoutResults(row.data));
      } else {
        confirmed = await transport.updateWorkout(row, version);
      }
      guard();
      if (!confirmed) {
        failures.push(heldFailure('workout', row.id, 'update', '40001',
          'This workout changed on another device. Your unsaved work has not been confirmed. Reload the latest data before editing again.',
          row.client_id));
        return false;
      }
      maps.workoutVersions.set(row.id, confirmed);
    } else {
      const confirmed = await transport.insertWorkout(row);
      guard();
      if (!confirmed) {
        failures.push(heldFailure('workout', row.id, 'create', undefined, 'Workout was not saved.', row.client_id));
        return false;
      }
      maps.workoutVersions.set(row.id, confirmed);
    }
    maps.pushedWorkouts.set(row.id, stableStringify(row));
    return true;
  } catch (error) {
    if (isSessionChangeError(error)) throw error;
    guard();
    failures.push(failureOf(error, 'workout', row.id, maps.pushedWorkouts.has(row.id) ? 'update' : 'create', row.client_id));
    return false;
  }
}