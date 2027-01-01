import { useCallback, useEffect, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { ClientProfile, Workout } from '../types';
import { stableStringify, supabase } from './supabase';
import type { Profile } from './Session';
import { workoutResults } from './workoutResults';
import { syncRetryDelay } from './syncRetry';
import { readCloudRows } from './readCloudRows';
import { fetchRosterSummaries, readClientSnapshot, type RosterSummary } from './rosterReadModel';
import { monitorSessionGeneration, reportError } from '../lib/monitoring';
import {
  isSessionChangeError,
  syncRecords,
  type BatchAcknowledgement,
  type RecordFailure,
  type RecordIntent,
  type RecordSyncTransport
} from './recordSync';
import {
  applyWorkoutMove,
  moveWorkoutAtomically,
  WORKOUT_MOVE_MESSAGES,
  type WorkoutMoveOutcome,
  type WorkoutMoveTransport
} from './workoutMove';
import {
  applyGroupWorkoutMove,
  GROUP_MOVE_MESSAGES,
  moveWorkoutsGroupAtomically,
  type GroupWorkoutMoveOutcome,
  type GroupWorkoutMoveTransport
} from './groupWorkoutMove';
import type { WorkoutSelectionBlocker, WorkoutSelectionPair } from '../lib/workoutSelection';
import {
  clientRow,
  hasPendingChanges,
  isClientRecordClean,
  sortWorkouts,
  workoutRow,
  type ClientRow,
  type WorkoutRow
} from './rows';
import type { ObservedClientRow } from './clientCreation';
import {
  clearPendingDrafts,
  openDraftSession,
  readDraftReview,
  type DraftSession,
  readPendingDrafts,
  preserveDraftReview,
  clearConfirmedRecoveryWorkouts,
  mergeOfferedDraft,
  type PendingDrafts,
  writePendingDrafts,
  type PendingClientDraft,
  type PendingWorkoutDraft
} from './draftRecovery';
import { planDraftRestore } from './draftRestore';

export type SyncState = 'saved' | 'saving' | 'error' | 'offline';

/** A record whose save failed deterministically: kept local, never auto-retried. */
export interface HeldRecord {
  kind: 'client' | 'workout';
  id: string;
  clientId?: string;
  intent: RecordIntent;
  message: string;
  code?: string;
}

export interface ClientsStore {
  clients: ClientProfile[];
  /** Display projections are deliberately separate from writable client records. */
  rosterSummaries?: readonly RosterSummary[] | null;
  loadClient?: (id: string) => Promise<boolean>;
  setClients: (update: (prev: ClientProfile[]) => ClientProfile[]) => void;
  /** Removes a client already deleted on the server (or locally in demo mode) without issuing a redundant client-side DELETE. */
  forgetClient: (id: string) => void;
  loaded: boolean;
  sync: SyncState;
  loadError: string | null;
  /** includeHeld: an explicit user retry (Save now / Retry save) also re-attempts records held for review. */
  flush: (options?: { includeHeld?: boolean }) => Promise<boolean>;
  refreshRoster: (clientId?: string) => Promise<boolean>;
  /** Records held for review after a conflict; other records keep saving. */
  heldRecords: HeldRecord[];
  /** Drops one held record from the review set and retries its save. */
  retryHeldRecord: (kind: 'client' | 'workout', id: string) => void;
  /** Atomically moves one planned workout to another client; in cloud mode it resolves only after server confirmation. */
  moveWorkoutBetweenClients?: (
    sourceClientId: string,
    destinationClientId: string,
    pairs: WorkoutSelectionPair[]
  ) => Promise<WorkoutMoveOutcome>;
  /** Atomically moves several planned workouts between two clients through the approved RPC; never uses per-row PATCH writes. */
  moveWorkoutGroupBetweenClients?: (
    sourceClientId: string,
    destinationClientId: string,
    pairs: WorkoutSelectionPair[]
  ) => Promise<GroupWorkoutMoveOutcome>;
  /** Unsaved changes from an earlier session, kept on this device for this account. */
  recoverableDraft: { savedAt: number; notice?: string } | null;
  reviewDraft: PendingDrafts | null;
  draftStorageWarning: string | null;
  exportPendingDrafts: () => Pick<PendingDrafts, 'clients' | 'workouts'>;
  /** Applies the stored draft's version-matched entries as local edits (explicit user action). */
  recoverDuplicateWorkouts?: (shadowId: string) => Promise<void>;
  restoreDrafts: () => void;
  /** Deletes the stored draft without applying anything. */
  discardDrafts: () => void;
}

/* ---------------------------------------------------------------------------
 * Cloud mode: one row per client (profile, without workouts) and one row per
 * workout, so the coach editing a program and the client logging a session
 * never overwrite each other's rows. Writes go out shortly after each change
 * (only rows that changed); changes from other devices arrive live.
 *
 * Persistence is per record: `recordSync` attempts every changed record
 * independently and returns failures for the records that produced them, so a
 * conflict on one client never blocks an unrelated client creation, profile
 * update or workout save. Deterministic failures are held for review; transient
 * ones keep the bounded retry below.
 * ------------------------------------------------------------------------- */

function readRoster(
  sb: NonNullable<typeof supabase>,
  cancelled: () => boolean
) {
  return Promise.all([
    readCloudRows<ClientRow>((after, size, count) => {
      const query = sb.from('clients').select('id, email, data, updated_at', count ? {count:'exact'} : {}).order('id').limit(size);
      return after === null ? query : query.gt('id', after);
    }, cancelled),
    readCloudRows<WorkoutRow>((after, size, count) => {
      const query = sb.from('workouts').select('id, client_id, date, data, updated_at', count ? {count:'exact'} : {}).order('id').limit(size);
      return after === null ? query : query.gt('id', after);
    }, cancelled)
  ]);
}

export function useCloudClientsStore(profile: Profile | null): ClientsStore {
  const [clients, setState] = useState<ClientProfile[]>([]);
  const [rosterSummaries, setRosterSummaries] = useState<RosterSummary[] | null>(null);
  const summaries = useRef<RosterSummary[] | null>(null);
  const scopeRevision = useRef(0);
  const loadingClients = useRef(new Map<string, Promise<boolean>>());
  const [loaded, setLoaded] = useState(false);
  const [rosterRevision, setRosterRevision] = useState(0);
  const rosterChecking = useRef(false);
  const [refreshRequest, setRefreshRequest] = useState<{ userId: string } | null>(null);
  const completedRefresh = useRef<typeof refreshRequest>(null);
  const refreshTargets = useRef<Set<string> | null>(new Set());
  const legacyVersionRevision = useRef(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sync, setSync] = useState<SyncState>('saved');

  const current = useRef<ClientProfile[]>([]);
  // what the server has, as last sent or received (row id -> stable JSON)
  const pushedClients = useRef(new Map<string, string>());
  const pushedWorkouts = useRef(new Map<string, string>());
  const clientVersions = useRef(new Map<string, string>());
  const workoutVersions = useRef(new Map<string, string>());
  const mounted = useRef(true);
  // Records whose save failed deterministically: kept local, never auto-retried,
  // and never allowed to block unrelated records.
  const heldClients = useRef(new Set<string>());
  const heldWorkouts = useRef(new Set<string>());
  const [heldRecords, setHeldRecords] = useState<HeldRecord[]>([]);
  const retryAttempts = useRef(0);
  const recoveryInFlight = useRef(false);
  // Stored draft of unsaved changes from an earlier session: shown once per
  // fresh load, applied only on an explicit user restore, never auto-replayed.
  const [recoverableDraft, setRecoverableDraft] = useState<{ savedAt: number; notice?: string } | null>(null);
  const undecidedDraft = useRef(false);
  const offeredDraft = useRef<PendingDrafts | null>(null);
  const loadedFor = useRef<string | null>(null);
  const draftSession = useRef<DraftSession | null>(null);
  const draftReady = useRef<Promise<DraftSession | null>>(Promise.resolve(null));
  const [draftStorageWarning, setDraftStorageWarning] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let owned: DraftSession | null = null;
    const userId = profile?.id;
    draftReady.current = userId ? openDraftSession(userId).then(async value => {
      if (cancelled) { await value?.close(); return null; }
      owned = value;
      draftSession.current = value;
      setDraftStorageWarning(value?.warning ?? null);
      return value;
    }) : Promise.resolve(null);
    return () => {
      cancelled = true;
      void owned?.close();
      if (draftSession.current === owned) draftSession.current = null;
    };
  }, [profile?.id]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (timer.current) window.clearTimeout(timer.current); }; }, []);
  const timer = useRef<number | null>(null);
  const flushing = useRef(false);
  const again = useRef(false);
  const inflightFlush = useRef<Promise<boolean> | null>(null);
  const evictedWhileSaving = useRef({ clients: new Set<string>(), workouts: new Set<string>() });
  const flushRef = useRef<() => Promise<boolean>>(async () => false);

  const isCoach = profile?.role === 'coach';

  // The store's maps, handed to the persistence engine as one object.
  const recordMaps = useCallback(() => ({
    pushedClients: pushedClients.current,
    pushedWorkouts: pushedWorkouts.current,
    clientVersions: clientVersions.current,
    workoutVersions: workoutVersions.current
  }), []);
  // Held-aware: records held for review are not retried automatically.
  const pendingRecords = useCallback(
    () => hasPendingChanges(current.current, recordMaps(), Boolean(isCoach), heldClients.current, heldWorkouts.current),
    [isCoach, recordMaps]
  );
  // Strict: any local difference — including held records and in-flight
  // deletions — must block a server snapshot from replacing local work.
  const pendingStrict = useCallback(
    () => hasPendingChanges(current.current, recordMaps(), Boolean(isCoach)),
    [isCoach, recordMaps]
  );

  const markHeld = useCallback((failure: RecordFailure) => {
    const held = failure.kind === 'client' ? heldClients.current : heldWorkouts.current;
    held.add(failure.id);
    const record: HeldRecord = {
      kind: failure.kind, id: failure.id, clientId: failure.clientId,
      intent: failure.intent, message: failure.message, code: failure.code
    };
    setHeldRecords((prev) => prev.some((r) => r.kind === record.kind && r.id === record.id)
      ? prev.map((r) => (r.kind === record.kind && r.id === record.id ? record : r))
      : [...prev, record]);
  }, []);

  const clearHeld = useCallback((kind: 'client' | 'workout', id: string) => {
    (kind === 'client' ? heldClients.current : heldWorkouts.current).delete(id);
    setHeldRecords((prev) => prev.filter((r) => !(r.kind === kind && r.id === id)));
  }, []);

  /* ---------------- durable draft snapshot ----------------
   * While this session has unsaved work, keep a bounded account-scoped copy in
   * this browser so a refresh, a network death or a closed tab does not discard
   * it. While an earlier draft is awaiting the user's restore/discard decision
   * non-overlapping edits are kept together and collisions are preserved for review.
   * Deletion intents are never captured: a draft never
   * removes records, it only preserves unsaved local content. */
  const exportPendingDrafts = useCallback(() => {
    const clients: PendingClientDraft[] = [];
    const workouts: PendingWorkoutDraft[] = [];
    for (const c of current.current) {
      const rowJson = stableStringify(clientRow(c));
      if (pushedClients.current.get(c.id) !== rowJson || heldClients.current.has(c.id)) {
        clients.push({ id: c.id, row: rowJson, version: clientVersions.current.get(c.id) });
      }
      for (const w of c.workouts ?? []) {
        const wJson = stableStringify(workoutRow(c.id, w));
        if (pushedWorkouts.current.get(w.id) !== wJson || heldWorkouts.current.has(w.id)) {
          workouts.push({ id: w.id, clientId: c.id, row: wJson, version: workoutVersions.current.get(w.id) });
        }
      }
    }
    return { clients, workouts };
  }, []);

  const writeDraftSnapshot = useCallback(() => {
    const userId = profile?.id;
    if (!userId || !mounted.current || loadedFor.current !== userId) return;
    const owned = draftSession.current;
    const pending = exportPendingDrafts();
    const preserve = offeredDraft.current;
    const merged = preserve?.userId === userId ? mergeOfferedDraft(preserve, pending) : null;
    const active = merged?.active ?? pending;
    if (!active.clients.length && !active.workouts.length) {
      if (owned && !clearPendingDrafts(userId, owned.storage)) {
        setDraftStorageWarning('This device could not clear the confirmed saved draft. A retained copy may appear on the next load.');
      } else setDraftStorageWarning(owned?.warning ?? null);
      return;
    }
    const review = merged?.review;
    const preserved = owned && (!review || (!review.clients.length && !review.workouts.length) || preserveDraftReview(userId, review, owned.storage));
    if (!preserved || !owned || !writePendingDrafts(userId, active, owned.storage)) {
      setDraftStorageWarning('This device could not store all unsaved changes. Keep this tab open and download your pending work before leaving.');
    } else setDraftStorageWarning(owned.warning);
  }, [profile, exportPendingDrafts]);

  const applyRoster = useCallback((clientRows: ClientRow[], workoutRows: WorkoutRow[]) => {
    const byClient = new Map<string, Workout[]>();
    const nextWorkouts = new Map<string, string>();
    const nextWorkoutVersions = new Map<string, string>();
    const visibleClients = new Set(clientRows.map(row => row.id));
    for (const r of workoutRows) {
      if (!visibleClients.has(r.client_id)) continue;
      if (r.updated_at) nextWorkoutVersions.set(r.id, r.updated_at);
      const wo = { ...r.data, id: r.id, date: r.date };
      nextWorkouts.set(r.id, stableStringify(workoutRow(r.client_id, wo)));
      const group = byClient.get(r.client_id);
      if (group) group.push(wo);
      else byClient.set(r.client_id, [wo]);
    }
    const nextClients = new Map<string, string>();
    const nextClientVersions = new Map<string, string>();
    const list = clientRows
      .map((r) => {
        if (r.updated_at) nextClientVersions.set(r.id, r.updated_at);
        const profileDoc = { ...r.data, id: r.id, email: r.email } as ClientProfile;
        nextClients.set(r.id, stableStringify(clientRow({ ...profileDoc, workouts: [] })));
        return { ...profileDoc, workouts: sortWorkouts(byClient.get(r.id) ?? []) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    pushedClients.current = nextClients;
    clientVersions.current = nextClientVersions;
    pushedWorkouts.current = nextWorkouts;
    workoutVersions.current = nextWorkoutVersions;
    current.current = list;
    setState(list);
    // A fresh RLS-scoped snapshot supersedes any review set from the old one.
    heldClients.current = new Set<string>();
    heldWorkouts.current = new Set<string>();
    setHeldRecords([]);
  }, []);

  const publishSummaries = useCallback((rows: RosterSummary[] | null) => {
    summaries.current = rows;
    setRosterSummaries(rows);
  }, []);

  const applyClientSnapshot = useCallback(({ client: row, workouts: workoutRows }: { client: ClientRow; workouts: WorkoutRow[] }) => {
    const previous = current.current.find(client => client.id === row.id);
    for (const workout of previous?.workouts ?? []) {
      pushedWorkouts.current.delete(workout.id);
      workoutVersions.current.delete(workout.id);
    }
    const workouts = sortWorkouts(workoutRows.map(row => ({ ...row.data, id: row.id, date: row.date })));
    const client = { ...row.data, id: row.id, email: row.email, workouts } as ClientProfile;
    // Profile, history and exact write versions become authoritative together.
    pushedClients.current.set(row.id, stableStringify(clientRow(client)));
    if (row.updated_at) clientVersions.current.set(row.id, row.updated_at);
    for (const workout of workoutRows) {
      pushedWorkouts.current.set(workout.id, stableStringify(workoutRow(row.id, { ...workout.data, id: workout.id, date: workout.date })));
      if (workout.updated_at) workoutVersions.current.set(workout.id, workout.updated_at);
    }
    const next = [...current.current.filter(other => other.id !== row.id), client].sort((a, b) => a.name.localeCompare(b.name));
    current.current = next;
    setState(next);
  }, []);

  const loadClient = useCallback((id: string): Promise<boolean> => {
    const sb = supabase;
    if (!sb || !profile?.id) return Promise.resolve(false);
    if (current.current.some(client => client.id === id)) return Promise.resolve(true);
    if (!summaries.current?.some(row => row.id === id)) return Promise.resolve(false);
    const running = loadingClients.current.get(id);
    if (running) return running;
    const revision = scopeRevision.current;
    const cancelled = () => !mounted.current || revision !== scopeRevision.current ||
      !summaries.current?.some(row => row.id === id);
    const generation = monitorSessionGeneration();
    const read = (async () => {
      try {
        const snapshot = await readClientSnapshot(sb, id, cancelled);
        if (!snapshot || cancelled()) return false;
        if (current.current.some(client => client.id === id)) return true;
        applyClientSnapshot(snapshot);
        return true;
      } catch (error) {
        if (!cancelled() && generation === monitorSessionGeneration()) reportError(error, 'sync');
        return false;
      }
    })();
    loadingClients.current.set(id, read);
    void read.finally(() => { if (loadingClients.current.get(id) === read) loadingClients.current.delete(id); });
    return read;
  }, [profile?.id, applyClientSnapshot]);

  /* ---------------- initial load ---------------- */
  useEffect(() => {
    if (!supabase || !profile) return;
    const sb = supabase;
    let cancelled = false;
    (async () => {
      if (loadedFor.current !== profile.id) setLoaded(false); // first load only: later refreshes stay silent
      let rows: RosterSummary[] | null;
      let legacy: [ClientRow[], WorkoutRow[]] | null = null;
      const monitorGeneration = monitorSessionGeneration();
      try {
        rows = await fetchRosterSummaries(sb);
        if (rows === null) legacy = await readRoster(sb, () => cancelled);
        if (cancelled) return;
        publishSummaries(rows);
        if (rows !== null && profile.role === 'client' && profile.clientId && rows.some(row => row.id === profile.clientId) &&
            !(await loadClient(profile.clientId))) {
          throw Error('Unable to load complete workout history. Please reload.');
        }
      } catch (e) {
        if (cancelled) return;
        if (monitorGeneration === monitorSessionGeneration()) reportError(e, 'sync');
        setLoadError(e instanceof Error ? e.message : 'Unable to load complete records. Please reload.');
        setSync('error');
        setLoaded(true);
        return;
      }
      if (cancelled) return;
      // A draft saved by an interrupted session is offered exactly once, on the
      // first load for this account, and only after the roster read succeeded.
      if (loadedFor.current !== profile.id) {
        const owned = await draftReady.current;
        if (cancelled) return;
        const draft = readPendingDrafts(profile.id, owned?.storage ?? null);
        const offered = Boolean(draft && (draft.clients.length > 0 || draft.workouts.length > 0));
        undecidedDraft.current = offered;
        offeredDraft.current = offered ? draft : null;
        setRecoverableDraft(offered && draft ? { savedAt: draft.savedAt } : null);
      }
      if (legacy) applyRoster(...legacy);
      retryAttempts.current = 0;
      setLoadError(null);
      setSync('saved');
      loadedFor.current = profile.id;
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
      scopeRevision.current += 1;
      loadingClients.current.clear();
    };
  }, [profile?.id, profile?.role, profile?.clientId, rosterRevision, applyRoster, publishSummaries, loadClient]);

  /* ---------------- writes ---------------- */
  const flush = useCallback(async (options?: { includeHeld?: boolean }): Promise<boolean> => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (!supabase || !profile || !mounted.current || loadedFor.current !== profile.id) return false;
    if (navigator.onLine === false) {
      if (pendingRecords()) setSync('offline');
      return !pendingRecords();
    }
    if (inflightFlush.current) {
      again.current = true;
      return inflightFlush.current;
    }
    if (options?.includeHeld && (heldClients.current.size > 0 || heldWorkouts.current.size > 0)) {
      // An explicit user retry re-attempts held records; the background timer
      // and lifecycle handlers never do.
      heldClients.current = new Set<string>();
      heldWorkouts.current = new Set<string>();
      setHeldRecords([]);
    }
    flushing.current = true;
    // Register the in-flight promise before work can finish. A no-op flush has
    // no awaits, so starting it inline would clear the lock before assigning it.
    const run = Promise.resolve().then(async (): Promise<boolean> => {
      setSync('saving');
      const monitorGeneration = monitorSessionGeneration();
      let failed = false;
      let retryDelay: number | null = null;
      const requireActive = () => {
        if (!mounted.current || loadedFor.current !== profile.id || monitorGeneration !== monitorSessionGeneration()) {
          throw new Error('Save session changed');
        }
      };
      const transport: RecordSyncTransport = {
        deleteWorkout: async (id, version) => {
          if (evictedWhileSaving.current.workouts.has(id)) return false;
          const { data, error } = await supabase!.from('workouts').delete().eq('id', id).eq('updated_at', version).select('id');
          if (error) throw error;
          return Boolean(data?.length);
        },
        readClient: async (id) => {
          const { data, error } = await supabase!.from('clients').select('id,email,data,updated_at').eq('id', id);
          if (error) throw error;
          if (!data || data.length !== 1) return null;
          return data[0] as ClientRow;
        },
        updateClient: async (row, expected) => {
          const { data, error } = await supabase!.from('clients')
            .update(isCoach ? row : { data: row.data })
            .eq('id', row.id).eq('updated_at', expected).select('id,updated_at');
          if (error) throw error;
          return data?.length === 1 && data[0].id === row.id ? data[0].updated_at : null;
        },
        readClientForCreate: async (id) => {
          const { data, error } = await supabase!.from('clients').select('id,email,data,coach_id,updated_at').eq('id', id);
          if (error) throw error;
          if (!data) throw new Error('Client acknowledgement could not be verified');
          return data as ObservedClientRow[];
        },
        insertClient: async (row) => {
          const { error } = await supabase!.from('clients').insert(row);
          return { error };
        },
        saveWorkoutResults: async (workoutId, clientId, expected, results) => {
          const { data, error } = await supabase!.rpc('save_workout_results_secure', {
            p_workout_id: workoutId, p_client_id: clientId,
            p_expected_version: expected, p_results: results
          });
          if (error) throw error;
          return data?.[0]?.updated_version ?? null;
        },
        updateWorkout: async (row, expected) => {
          const { data, error } = await supabase!.from('workouts').update(row)
            .eq('id', row.id).eq('updated_at', expected).select('id,updated_at');
          if (error) throw error;
          return data?.length ? data[0].updated_at : null;
        },
        insertWorkout: async (row) => {
          const { data, error } = await supabase!.from('workouts').insert(row).select('id,updated_at');
          if (error) throw error;
          return data?.length ? data[0].updated_at : null;
        },
        saveWorkoutBatch: async (changes) => {
          const { data, error } = await supabase!.rpc('save_coach_workout_batch', { p_changes: changes });
          if (error) throw error;
          return (data ?? []) as BatchAcknowledgement[];
        }
      };
      try {
        do {
          again.current = false;
          if (timer.current) {
            window.clearTimeout(timer.current);
            timer.current = null;
          }
          const result = await syncRecords({
            getList: () => current.current,
            maps: recordMaps(),
            isCoach: Boolean(isCoach),
            actor: { id: profile.id, clientId: profile.clientId ?? null },
            transport,
            requireActive,
            heldClients: heldClients.current,
            heldWorkouts: heldWorkouts.current
          });
          // An acknowledgement can arrive after scope is revoked. Remove only
          // those acknowledgements so a later flush cannot infer a deletion.
          const evicted = evictedWhileSaving.current;
          for (const id of evicted.clients) {
            pushedClients.current.delete(id);
            clientVersions.current.delete(id);
          }
          for (const id of evicted.workouts) {
            pushedWorkouts.current.delete(id);
            workoutVersions.current.delete(id);
          }
          // Reconcile profiles the engine wrote while this device kept editing.
          if (result.profileMerges.length) {
            current.current = current.current.map((c) => {
              const merge = result.profileMerges.find((m) => m.id === c.id);
              if (!merge) return c;
              return {
                ...merge.data, id: c.id, email: merge.email,
                workouts: c.workouts, weeklyWorkouts: c.weeklyWorkouts, coachNotes: c.coachNotes
              } as ClientProfile;
            });
            setState(current.current);
          }
          // One failure per affected record: unrelated records are not blamed,
          // and a deterministic failure is held instead of blocking the roster.
          for (const failure of result.failures) {
            const revoked = failure.clientId && evicted.clients.has(failure.clientId);
            if (revoked || (failure.kind === 'client' ? evicted.clients : evicted.workouts).has(failure.id)) continue;
            failed = true;
            // A machine code only: never the record, the note or the workout content.
            if (monitorGeneration === monitorSessionGeneration()) {
              reportError(failure.error ?? { code: failure.code, message: failure.message }, isCoach ? 'sync' : 'save');
            }
            if (failure.retriable) {
              const delay = syncRetryDelay(failure.error ?? { code: failure.code, message: failure.message }, retryAttempts.current);
              if (delay !== null && (retryDelay === null || delay < retryDelay)) retryDelay = delay;
            } else {
              markHeld(failure);
            }
          }
        } while (again.current && mounted.current && loadedFor.current === profile.id);
      } catch (e) {
        failed = true;
        // A machine code only: never the record, the note or the workout content.
        if (monitorGeneration === monitorSessionGeneration()) reportError(e, isCoach ? 'sync' : 'save');
      } finally {
        flushing.current = false;
        inflightFlush.current = null;
        evictedWhileSaving.current = { clients: new Set(), workouts: new Set() };
      }
      if (!mounted.current) return false;
      again.current = false;
      // Keep the account's stored draft in step with what is still unsaved
      // after this round: written while work remains, cleared once everything
      // the user had in memory is confirmed saved.
      writeDraftSnapshot();
      const pending = pendingRecords();
      const heldOutstanding = heldClients.current.size + heldWorkouts.current.size > 0;
      if (failed) {
        setSync(navigator.onLine === false ? 'offline' : 'error');
        if (navigator.onLine !== false && retryDelay !== null && !timer.current) {
          retryAttempts.current += 1;
          timer.current = window.setTimeout(() => void flushRef.current(), retryDelay);
        }
        return false;
      }
      retryAttempts.current = 0;
      setSync(pending ? 'saving' : heldOutstanding ? 'error' : 'saved');
      if (pending && !timer.current) {
        timer.current = window.setTimeout(() => void flushRef.current(), 600);
      }
      setRefreshRequest(req => (req && completedRefresh.current !== req ? { userId: req.userId } : req));
      return !pending && !heldOutstanding;
    });
    inflightFlush.current = run;
    return run;
  }, [isCoach, profile, recordMaps, pendingRecords, markHeld, writeDraftSnapshot]);

  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  const setClients = useCallback(
    (update: (prev: ClientProfile[]) => ClientProfile[]) => {
      const next = update(current.current);
      current.current = next;
      setState(next);
      retryAttempts.current = 0;
      if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
      // Persist the unsaved work to the account's local draft immediately, so
      // even a tab closed before the debounced flush — or an interrupted
      // network — keeps it recoverable. Runs before the offline short-circuit.
      writeDraftSnapshot();
      if (navigator.onLine === false) { setSync('offline'); return; }
      setSync('saving');
      if (inflightFlush.current) again.current = true;
      timer.current = window.setTimeout(() => void flushRef.current(), 600);
    },
    [writeDraftSnapshot]
  );

  const forgetClient = useCallback((id: string) => {
    const removed = current.current.find((c) => c.id === id);
    let reviewFailed = false;
    if (removed && profile?.id) {
      const pending = exportPendingDrafts();
      const review = {
        clients: pending.clients.filter(entry => entry.id === id),
        workouts: pending.workouts.filter(entry => entry.clientId === id)
      };
      if (review.clients.length || review.workouts.length) {
        const owned = draftSession.current;
        reviewFailed = !owned || !preserveDraftReview(profile.id, review, owned.storage);
      }
    }
    if (summaries.current) publishSummaries(summaries.current.filter(row => row.id !== id));
    pushedClients.current.delete(id);
    clientVersions.current.delete(id);
    const workoutIds = new Set(removed?.workouts?.map(workout => workout.id));
    // Include saved workouts missing from the local list due to a pending delete.
    for (const [workoutId, json] of pushedWorkouts.current) {
      if ((JSON.parse(json) as WorkoutRow).client_id === id) workoutIds.add(workoutId);
    }
    // A recovered shadow may still contain an ID already acknowledged under
    // the canonical client. Evict only baselines belonging to this client.
    for (const workoutId of workoutIds) {
      const acknowledged = pushedWorkouts.current.get(workoutId);
      if (acknowledged && (JSON.parse(acknowledged) as WorkoutRow).client_id !== id) {
        workoutIds.delete(workoutId);
      }
    }
    if (inflightFlush.current) {
      evictedWhileSaving.current.clients.add(id);
      for (const workoutId of workoutIds) evictedWhileSaving.current.workouts.add(workoutId);
    }
    clearHeld('client', id);
    for (const workoutId of workoutIds) {
      pushedWorkouts.current.delete(workoutId);
      workoutVersions.current.delete(workoutId);
      clearHeld('workout', workoutId);
    }
    const next = current.current.filter((c) => c.id !== id);
    current.current = next;
    setState(next);
    writeDraftSnapshot();
    if (!pendingRecords() && heldClients.current.size === 0 && heldWorkouts.current.size === 0 &&
        !inflightFlush.current && timer.current === null && navigator.onLine !== false) {
      setSync('saved');
    }
    if (reviewFailed) setDraftStorageWarning('Access changed. This device could not keep a separate review copy of the unsaved changes.');
  }, [clearHeld, writeDraftSnapshot, publishSummaries, exportPendingDrafts, pendingRecords, profile?.id]);

  /** Drops one held record from the review set and retries just that record. */
  const retryHeldRecord = useCallback((kind: 'client' | 'workout', id: string) => {
    clearHeld(kind, id);
    retryAttempts.current = 0;
    if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
    if (navigator.onLine === false) { setSync('offline'); return; }
    setSync('saving');
    timer.current = window.setTimeout(() => void flushRef.current(), 0);
  }, [clearHeld]);

  /**
   * Atomically moves one planned workout to another client. The row keeps its
   * stable ID and is changed by one conditional UPDATE (source client + row
   * version) that RLS also checks against the destination client. Local state
   * is changed only after the server acknowledged the row, or after an exact
   * readback proved an ambiguous network response committed it.
   */
  const moveWorkoutBetweenClients = useCallback(async (
    sourceClientId: string,
    destinationClientId: string,
    pairs: WorkoutSelectionPair[]
  ): Promise<WorkoutMoveOutcome> => {
    const sb = supabase;
    const actorId = profile?.id;
    if (!sb || !actorId || !isCoach || !mounted.current || loadedFor.current !== actorId) {
      return { status: 'failed', code: 'session', message: WORKOUT_MOVE_MESSAGES.session };
    }
    const generation = monitorSessionGeneration();
    const active = () => {
      if (!mounted.current || loadedFor.current !== actorId || generation !== monitorSessionGeneration()) {
        throw new Error('Save session changed');
      }
    };
    try {
      // Persist any earlier local edits first so the move uses the latest
      // acknowledged baseline and version, and no timer races this write.
      await flushRef.current();
      active();
      const source = current.current.find(c => c.id === sourceClientId);
      const destination = current.current.find(c => c.id === destinationClientId);
      if (!source || !destination) {
        const blockers: WorkoutSelectionBlocker[] = pairs.map(pair => ({
          sourceDate: pair.sourceDate, targetDate: pair.targetDate, reason: 'source-missing' as const
        }));
        return { status: 'blocked', blockers };
      }
      if (pairs.length === 1) {
        const candidate = (source.workouts ?? []).find(w => w.date === pairs[0].sourceDate);
        if (candidate) {
          if (heldWorkouts.current.has(candidate.id)) {
            return {
              status: 'failed', code: 'unsaved',
              message: 'This workout has a save that needs review. Resolve it before moving. Nothing moved.'
            };
          }
          const baseline = pushedWorkouts.current.get(candidate.id);
          if (!baseline || baseline !== stableStringify(workoutRow(source.id, candidate))) {
            return { status: 'failed', code: 'unsaved', message: WORKOUT_MOVE_MESSAGES.unsaved };
          }
        }
      }
      const transport: WorkoutMoveTransport = {
        update: async (row, expected, expectedClientId) => {
          const { data, error } = await sb.from('workouts')
            .update(row)
            .eq('id', row.id)
            .eq('client_id', expectedClientId)
            .eq('updated_at', expected)
            .select('id,client_id,date,data,updated_at');
          if (error) throw error;
          return data?.length === 1 && data[0]?.id === row.id ? data[0] as WorkoutRow : null;
        },
        read: async (id) => {
          const { data, error } = await sb.from('workouts')
            .select('id,client_id,date,data,updated_at')
            .eq('id', id).limit(1);
          if (error) throw error;
          return (data?.[0] as WorkoutRow | undefined) ?? null;
        }
      };
      const outcome = await moveWorkoutAtomically({
        source,
        destination,
        pairs,
        getVersion: (id) => workoutVersions.current.get(id),
        transport,
        requireActive: active
      });
      if (outcome.status !== 'moved') return outcome;
      active();
      const moved = outcome.workout;
      const nextList = applyWorkoutMove(current.current, sourceClientId, destinationClientId, moved);
      pushedWorkouts.current.set(moved.id, stableStringify(workoutRow(destinationClientId, moved)));
      workoutVersions.current.set(moved.id, outcome.version);
      if (heldWorkouts.current.has(moved.id)) clearHeld('workout', moved.id);
      current.current = nextList;
      setState(nextList);
      writeDraftSnapshot();
      const pending = pendingRecords();
      if (pending) {
        setSync(navigator.onLine === false ? 'offline' : 'saving');
        if (navigator.onLine !== false && !timer.current) {
          timer.current = window.setTimeout(() => void flushRef.current(), 600);
        }
      } else if (heldClients.current.size + heldWorkouts.current.size === 0) {
        setSync('saved');
      } else {
        setSync('error');
      }
      return outcome;
    } catch (error) {
      if (isSessionChangeError(error)) {
        return { status: 'failed', code: 'session', message: WORKOUT_MOVE_MESSAGES.session };
      }
      if (generation === monitorSessionGeneration()) reportError(error, 'sync');
      return { status: 'failed', code: 'network', message: WORKOUT_MOVE_MESSAGES.network };
    }
  }, [isCoach, profile, clearHeld, pendingRecords, writeDraftSnapshot]);

  /**
   * Atomically moves several planned workouts between two clients through the
   * additive pf_move_workouts_between_clients RPC. The call is one transaction
   * on the server; this method never sends per-row PATCH requests and changes
   * local state only after every row was acknowledged or verified by readback.
   */
  const moveWorkoutGroupBetweenClients = useCallback(async (
    sourceClientId: string,
    destinationClientId: string,
    pairs: WorkoutSelectionPair[]
  ): Promise<GroupWorkoutMoveOutcome> => {
    const sb = supabase;
    const actorId = profile?.id;
    if (!sb || !actorId || !isCoach || !mounted.current || loadedFor.current !== actorId) {
      return { status: 'failed', code: 'session', message: GROUP_MOVE_MESSAGES.session };
    }
    const generation = monitorSessionGeneration();
    const active = () => {
      if (!mounted.current || loadedFor.current !== actorId || generation !== monitorSessionGeneration()) {
        throw new Error('Save session changed');
      }
    };
    try {
      await flushRef.current();
      active();
      const source = current.current.find(c => c.id === sourceClientId);
      const destination = current.current.find(c => c.id === destinationClientId);
      if (!source || !destination) {
        const blockers: WorkoutSelectionBlocker[] = pairs.map(pair => ({
          sourceDate: pair.sourceDate, targetDate: pair.targetDate, reason: 'source-missing' as const
        }));
        return { status: 'blocked', blockers };
      }
      for (const pair of pairs) {
        const candidate = (source.workouts ?? []).find(w => w.date === pair.sourceDate);
        if (!candidate) continue;
        if (heldWorkouts.current.has(candidate.id)) {
          return {
            status: 'failed', code: 'unsaved',
            message: 'A selected workout has a save that needs review. Resolve it before moving. Nothing moved.'
          };
        }
        const baseline = pushedWorkouts.current.get(candidate.id);
        if (!baseline || baseline !== stableStringify(workoutRow(source.id, candidate))) {
          return { status: 'failed', code: 'unsaved', message: GROUP_MOVE_MESSAGES.unsaved };
        }
      }
      const transport: GroupWorkoutMoveTransport = {
        move: async (payload) => {
          const { data, error } = await sb.rpc('pf_move_workouts_between_clients', {
            p_source_client: payload.sourceClientId,
            p_destination_client: payload.destinationClientId,
            p_source_version: payload.sourceVersion,
            p_destination_version: payload.destinationVersion,
            p_moves: payload.moves.map((move) => ({
              id: move.id,
              source_date: move.sourceDate,
              target_date: move.targetDate,
              expected_version: move.expectedVersion
            }))
          });
          if (error) throw error;
          if (!Array.isArray(data)) return null;
          return data.map((entry: unknown) => {
            const row = (entry ?? {}) as { workout_id?: unknown; updated_version?: unknown };
            return {
              workout_id: typeof row.workout_id === 'string' ? row.workout_id : '',
              updated_version: typeof row.updated_version === 'string' ? row.updated_version : ''
            };
          });
        },
        readWorkouts: async (ids) => {
          const { data, error } = await sb.from('workouts')
            .select('id,client_id,date,data,updated_at')
            .in('id', ids);
          if (error) throw error;
          return Array.isArray(data) ? data as WorkoutRow[] : [];
        }
      };
      const outcome = await moveWorkoutsGroupAtomically({
        source,
        destination,
        pairs,
        getWorkoutVersion: (id) => workoutVersions.current.get(id),
        getClientVersion: (id) => clientVersions.current.get(id),
        transport,
        requireActive: active
      });
      if (outcome.status !== 'moved') return outcome;
      active();
      const moved = outcome.workouts.map((entry) => entry.workout);
      const nextList = applyGroupWorkoutMove(current.current, sourceClientId, destinationClientId, moved);
      for (const entry of outcome.workouts) {
        pushedWorkouts.current.set(
          entry.workout.id,
          stableStringify(workoutRow(destinationClientId, entry.workout))
        );
        workoutVersions.current.set(entry.workout.id, entry.version);
        if (heldWorkouts.current.has(entry.workout.id)) clearHeld('workout', entry.workout.id);
      }
      current.current = nextList;
      setState(nextList);
      writeDraftSnapshot();
      const pending = pendingRecords();
      if (pending) {
        setSync(navigator.onLine === false ? 'offline' : 'saving');
        if (navigator.onLine !== false && !timer.current) {
          timer.current = window.setTimeout(() => void flushRef.current(), 600);
        }
      } else if (heldClients.current.size + heldWorkouts.current.size === 0) {
        setSync('saved');
      } else {
        setSync('error');
      }
      return outcome;
    } catch (error) {
      if (isSessionChangeError(error)) {
        return { status: 'failed', code: 'session', message: GROUP_MOVE_MESSAGES.session };
      }
      if (generation === monitorSessionGeneration()) reportError(error, 'sync');
      return { status: 'failed', code: 'network', message: GROUP_MOVE_MESSAGES.network };
    }
  }, [isCoach, profile, clearHeld, pendingRecords, writeDraftSnapshot]);

  /* ---------------- explicit draft recovery ----------------
   * A stored draft is never replayed automatically. Restore runs only on the
   * user's action, excludes each record with another pending edit, and only
   * applies entries the planner deems safe: version-matched local edits,
   * unacknowledged creates and conflict-free workout inserts. Everything stale
   * is skipped and left out of the draft, so a restore can never overwrite a
   * newer server row or duplicate a session. Restored entries then flow through
   * the ordinary per-record write path, with all of its existing checks. */
  const restoreDrafts = useCallback(async () => {
    const userId = profile?.id;
    const owned = draftSession.current;
    if (!userId || !owned || !mounted.current || loadedFor.current !== userId || !undecidedDraft.current) return;
    const draft = readPendingDrafts(userId, owned.storage);
    if (!draft) {
      undecidedDraft.current = false;
      offeredDraft.current = null;
      setRecoverableDraft(null);
      return;
    }
    if (summaries.current) {
      const visible = new Set(summaries.current.map(row => row.id));
      const referenced = new Set([...draft.clients.map(entry => entry.id), ...draft.workouts.map(entry => entry.clientId)]);
      for (const id of referenced) {
        if (visible.has(id) && !(await loadClient(id))) {
          setRecoverableDraft({ savedAt: draft.savedAt, notice: 'Reconnect and try again. The original draft is still saved.' });
          return;
        }
        if (!mounted.current || !undecidedDraft.current || draftSession.current !== owned) return;
      }
      // Another local edit may have modified the durable journal during a read.
      // Keep both versions for an explicit retry rather than using an old copy.
      if (stableStringify(readPendingDrafts(userId, owned.storage)) !== stableStringify(draft)) {
        setRecoverableDraft({ savedAt: draft.savedAt, notice: 'The stored draft changed. Try restoring the latest copy.' });
        return;
      }
    }
    const pendingClientIds = new Set(current.current.filter(client =>
      pushedClients.current.get(client.id) !== stableStringify(clientRow(client))).map(client => client.id));
    const pendingWorkoutIds = new Set(current.current.flatMap(client => (client.workouts ?? []).filter(workout =>
      pushedWorkouts.current.get(workout.id) !== stableStringify(workoutRow(client.id, workout))).map(workout => workout.id)));
    // A pending deletion is also an edit. Restore must not recreate it.
    const activeClients = new Set(current.current.map(client => client.id));
    const activeWorkouts = new Set(current.current.flatMap(client => (client.workouts ?? []).map(workout => workout.id)));
    for (const id of pushedClients.current.keys()) if (!activeClients.has(id)) pendingClientIds.add(id);
    for (const id of pushedWorkouts.current.keys()) if (!activeWorkouts.has(id)) pendingWorkoutIds.add(id);
    const plan = planDraftRestore(draft, current.current, {
      clientVersions: clientVersions.current,
      workoutVersions: workoutVersions.current, pendingClientIds, pendingWorkoutIds
    });
    if (plan.skipped && !preserveDraftReview(userId, draft, owned.storage)) {
      setRecoverableDraft({ savedAt: draft.savedAt, notice: 'Draft review storage is unavailable or full. The original draft is still saved.' });
      return;
    }
    undecidedDraft.current = false;
    offeredDraft.current = null;
    setRecoverableDraft(plan.skipped ? { savedAt: draft.savedAt, notice: 'Some entries require manual review. A copy remains on this device for this account.' } : null);
    if (!plan.clients.length && !plan.creates.length && !plan.workoutEdits.length && !plan.workoutInserts.length) {
      if (!clearPendingDrafts(userId, owned.storage)) setDraftStorageWarning('The previous draft could not be cleared. A retained copy may appear on the next load.');
      return;
    }
    const byId = new Map(current.current.map((c) => [c.id, c]));
    for (const row of plan.clients) {
      const existing = byId.get(row.id);
      byId.set(row.id, {
        ...row.data, id: row.id, email: row.email,
        workouts: existing?.workouts, weeklyWorkouts: existing?.weeklyWorkouts, coachNotes: existing?.coachNotes
      } as ClientProfile);
    }
    for (const row of plan.creates) {
      byId.set(row.id, { ...row.data, id: row.id, email: row.email, workouts: [] } as ClientProfile);
    }
    for (const row of plan.workoutEdits) {
      const client = byId.get(row.client_id);
      if (!client) continue;
      const wo: Workout = { ...row.data, id: row.id, date: row.date };
      byId.set(client.id, {
        ...client, workouts: sortWorkouts([...(client.workouts ?? []).filter((x) => x.id !== wo.id), wo])
      });
    }
    for (const row of plan.workoutInserts) {
      const client = byId.get(row.client_id);
      if (!client) continue;
      const wo: Workout = { ...row.data, id: row.id, date: row.date };
      byId.set(client.id, {
        ...client, workouts: sortWorkouts([...(client.workouts ?? []).filter((x) => x.id !== wo.id), wo])
      });
    }
    const next = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
    setClients(() => next);
  }, [profile, setClients, loadClient]);

  const discardDrafts = useCallback(() => {
    const userId = profile?.id;
    const owned = draftSession.current;
    if (!userId || !owned || !mounted.current || loadedFor.current !== userId || !undecidedDraft.current) return;
    if (!clearPendingDrafts(userId, owned.storage)) {
      setDraftStorageWarning('This device could not discard the saved draft. The original copy was retained.');
      return;
    }
    undecidedDraft.current = false;
    offeredDraft.current = null;
    setRecoverableDraft(null);
    writeDraftSnapshot();
  }, [profile, writeDraftSnapshot]);

  // A private Realtime signal requests a fresh RLS-scoped snapshot even if
  // the roster IDs are unchanged. Keep the current workspace mounted.
  const userId = profile?.id;
  const refreshRoster = useCallback(async (clientId?: string): Promise<boolean> => {
    if (!supabase || !userId) return false;
    if (clientId) refreshTargets.current?.add(clientId);
    else refreshTargets.current = null;
    setRefreshRequest({ userId });
    return true;
  }, [userId]);

  // save before the tab closes, and warn if unsaved edits haven't synced yet
  useEffect(() => {
    const shouldAutoFlush = () => retryAttempts.current < 4 && pendingRecords();
    const onHide = () => {
      if (document.visibilityState === 'hidden') {
        writeDraftSnapshot();
        if (shouldAutoFlush()) void flush();
      }
    };
    const onPageHide = () => {
      writeDraftSnapshot();
      if (shouldAutoFlush()) void flush();
    };
    const onOnline = () => {
      retryAttempts.current = 0;
      if (pendingRecords()) void flush();
      void refreshRoster();
    };
    const onOffline = () => {
      if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
      writeDraftSnapshot();
      if (pendingRecords()) setSync('offline');
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (
        loadedFor.current === profile?.id &&
        (pendingStrict() || inflightFlush.current !== null || timer.current !== null)
      ) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [flush, pendingRecords, pendingStrict, profile?.id, writeDraftSnapshot, refreshRoster]);

  /* Ownership transfer may not emit an UPDATE to the former owner under RLS.
   * Reconcile scoped IDs on focus and periodically, and reload complete workouts
   * when a new client enters this roster. Never replace unsaved local edits. */
  const reconcileRosterIds = useCallback(async (): Promise<boolean> => {
    if (navigator.onLine === false || !supabase || !profile || !isCoach || !loaded || rosterChecking.current) return false;
    if (summaries.current) return refreshRoster();
    if (inflightFlush.current || timer.current) return false;
    rosterChecking.current = true;
    const monitorGeneration = monitorSessionGeneration();
    try {
      const sb = supabase;
      const rows = await readCloudRows<{id: string}>((after, size, count) => {
        const query = sb.from('clients').select('id', count ? {count:'exact'} : {}).order('id').limit(size);
        return after === null ? query : query.gt('id', after);
      }, () => !mounted.current || loadedFor.current !== profile.id);
      if (!mounted.current || loadedFor.current !== profile.id ||
          inflightFlush.current || timer.current) return false;
      const known = pushedClients.current;
      if (rows.length !== known.size || rows.some(row => !known.has(row.id))) {
        if (pendingStrict()) return refreshRoster();
        setLoaded(false);
        setRosterRevision(revision => revision + 1);
      }
      return true;
    } catch (error) {
      if (monitorGeneration === monitorSessionGeneration()) reportError(error, 'sync');
      return false;
    }
    finally { rosterChecking.current = false; }
  }, [profile?.id, isCoach, loaded, pendingStrict, refreshRoster]);

  useEffect(() => {
    if (!isCoach || !loaded) return;
    const check = () => { if (document.visibilityState !== 'hidden') void reconcileRosterIds(); };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    const interval = window.setInterval(check, 45000);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      window.clearInterval(interval);
    };
  }, [isCoach, loaded, reconcileRosterIds]);

  useEffect(() => {
    // Focus, Realtime and the periodic check can run in a sibling tab
    // while offline. The online handler requests a complete reconciliation.
    if (navigator.onLine === false || !supabase || !refreshRequest || refreshRequest.userId !== userId ||
        completedRefresh.current === refreshRequest || !loaded || sync === 'saving' || sync === 'offline') return;
    const canRun = () => mounted.current && loadedFor.current === userId &&
      !inflightFlush.current && timer.current === null;
    if (!canRun()) return;

    const snapshot = current.current;
    const versionRevision = legacyVersionRevision.current;
    const monitorGeneration = monitorSessionGeneration();
    const maps = recordMaps();
    let cancelled = false;
    const sb = supabase;
    void (async () => {
      try {
        if (summaries.current) {
          const rows = await fetchRosterSummaries(sb);
          if (cancelled || !rows || loadedFor.current !== userId) return;
          const versions = new Map(rows.map(row => [row.id, row.updatedAt]));
          const targets = refreshTargets.current === null ? null : new Set(refreshTargets.current);
          const snapshots = [];
          for (const client of snapshot) {
            const version = versions.get(client.id);
            if (!version || !isClientRecordClean(client, maps, heldClients.current, heldWorkouts.current) ||
                (targets && !targets.has(client.id) && version === clientVersions.current.get(client.id))) continue;
            const record = await readClientSnapshot(sb, client.id, () => cancelled);
            if (!record && !cancelled) {
              // Access changed between the summary read and the detail read.
              setRefreshRequest(request => request === refreshRequest ? { userId: refreshRequest.userId } : request);
              return;
            }
            if (record) snapshots.push(record);
          }
          if (cancelled || !canRun()) return;
          if (current.current !== snapshot || legacyVersionRevision.current !== versionRevision) {
            setRefreshRequest(request => request === refreshRequest ? { userId: refreshRequest.userId } : request);
            return;
          }
          for (const client of snapshot) {
            if (!versions.has(client.id) && pushedClients.current.has(client.id)) forgetClient(client.id);
          }
          for (const record of snapshots) applyClientSnapshot(record);
          publishSummaries(rows);
          refreshTargets.current = new Set();
          completedRefresh.current = refreshRequest;
          return;
        }
        const [clientRows, workoutRows] = await readRoster(sb, () => cancelled);
        if (cancelled || !canRun()) return;
        if (current.current !== snapshot || legacyVersionRevision.current !== versionRevision) {
          // An edit or legacy row event raced this read. Re-read rather than
          // replace the newer rows or their optimistic-lock versions.
          setRefreshRequest(request => request === refreshRequest ? { userId: refreshRequest.userId } : request);
          return;
        }
        if (!pendingStrict()) {
          applyRoster(clientRows, workoutRows);
        } else {
          const workoutsByClient = new Map<string, WorkoutRow[]>();
          for (const row of workoutRows) {
            const group = workoutsByClient.get(row.client_id);
            if (group) group.push(row);
            else workoutsByClient.set(row.client_id, [row]);
          }
          const serverClients = new Map(clientRows.map(row => [row.id, row]));
          for (const client of snapshot) {
            const serverRow = serverClients.get(client.id);
            if (!serverRow) {
              if (pushedClients.current.has(client.id)) forgetClient(client.id);
            } else if (isClientRecordClean(client, maps, heldClients.current, heldWorkouts.current)) {
              applyClientSnapshot({ client: serverRow, workouts: workoutsByClient.get(client.id) ?? [] });
            }
          }
          for (const serverRow of clientRows) {
            if (!snapshot.some(client => client.id === serverRow.id) && !heldClients.current.has(serverRow.id)) {
              applyClientSnapshot({ client: serverRow, workouts: workoutsByClient.get(serverRow.id) ?? [] });
            }
          }
        }
        completedRefresh.current = refreshRequest;
      } catch (error) {
        if (!cancelled && monitorGeneration === monitorSessionGeneration()) reportError(error, 'sync');
      }
    })();
    return () => { cancelled = true; };
  }, [userId, profile?.role, profile?.clientId, refreshRequest, loaded, sync, pendingStrict, recordMaps, applyRoster, applyClientSnapshot, forgetClient, publishSummaries]);

  /* ---------------- live changes from other devices ---------------- */
  useEffect(() => {
    if (!supabase || !profile || !loaded) return;
    const apply = (fn: (list: ClientProfile[]) => ClientProfile[]) => {
      const next = fn(current.current);
      current.current = next;
      setState(next);
    };

    const channel: RealtimeChannel = supabase
      .channel(`pf-data-${profile.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'workouts' }, (payload) => {
        if (summaries.current) {
          const clientId = payload.eventType === 'DELETE'
            ? current.current.find(client => client.workouts?.some(workout => workout.id === (payload.old as { id?: string }).id))?.id
            : (payload.new as WorkoutRow).client_id;
          void refreshRoster(clientId);
        }
        if (payload.eventType === 'DELETE') {
          const id = (payload.old as { id?: string }).id;
          if (!id) return;
          const local = current.current.flatMap(c => (c.workouts ?? []).map(w => workoutRow(c.id, w))).find(w => w.id === id);
          if (local && pushedWorkouts.current.get(id) !== stableStringify(local)) {
            // The row is gone on the server while this device holds unsaved
            // edits: keep the local work and hold that record for review. Other
            // records and other clients keep working.
            markHeld({ kind: 'workout', id, intent: 'update', message: 'A workout was removed on another device. Your unsaved edits are held for review. Reload the latest data before saving.', retriable: false });
            return;
          }
          pushedWorkouts.current.delete(id);
          workoutVersions.current.delete(id);
          apply((list) =>
            list.map((c) => ({ ...c, workouts: (c.workouts ?? []).filter((w) => w.id !== id) }))
          );
          return;
        }
        const r = payload.new as WorkoutRow;
        // Do not track a workout without its parent. Otherwise a newly
        // transferred client's history could be mistaken for a local deletion.
        if (!current.current.some(c => c.id === r.client_id)) {
          if (isCoach) void reconcileRosterIds();
          return;
        }
        const local = current.current.flatMap((c) => (c.workouts ?? []).map((w) => workoutRow(c.id, w))).find((w) => w.id === r.id);
        if (heldWorkouts.current.has(r.id) || (local && pushedWorkouts.current.get(r.id) !== stableStringify(local))) return;
        if (r.updated_at && workoutVersions.current.get(r.id) !== r.updated_at) {
          workoutVersions.current.set(r.id, r.updated_at);
          legacyVersionRevision.current += 1;
        }
        const wo: Workout = { ...r.data, id: r.id, date: r.date };
        const json = stableStringify(workoutRow(r.client_id, wo));
        if (pushedWorkouts.current.get(r.id) === json) return; // our own write coming back
        pushedWorkouts.current.set(r.id, json);
        apply((list) =>
          list.map((c) => {
            const workouts = c.workouts ?? [];
            if (c.id === r.client_id) {
              return {
                ...c,
                workouts: sortWorkouts([
                  ...workouts.filter((w) => w.id !== wo.id && w.date !== wo.date),
                  wo
                ])
              };
            }
            // A cross-client move changes client_id in place: drop the stable
            // ID from its previous client instead of showing it twice.
            return workouts.some((w) => w.id === wo.id)
              ? { ...c, workouts: workouts.filter((w) => w.id !== wo.id) }
              : c;
          })
        );
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'clients' }, (payload) => {
        if (summaries.current) {
          void refreshRoster(payload.eventType === 'DELETE' ? (payload.old as { id?: string }).id : (payload.new as ClientRow).id);
          if (payload.eventType === 'DELETE' || !current.current.some(c => c.id === (payload.new as ClientRow).id)) return;
        }
        if (payload.eventType === 'DELETE') {
          const id = (payload.old as { id?: string }).id;
          if (!id) return;
          const local = current.current.find(c => c.id === id);
          if (local && pushedClients.current.get(id) !== stableStringify(clientRow(local))) {
            // Same contract as workouts: hold this record, never block others.
            markHeld({ kind: 'client', id, intent: 'update', message: 'A client record was removed on another device. Your unsaved edits are held for review. Reload the latest data before saving.', retriable: false });
            return;
          }
          pushedClients.current.delete(id);
          clientVersions.current.delete(id);
          for (const w of local?.workouts ?? []) {
            pushedWorkouts.current.delete(w.id);
            workoutVersions.current.delete(w.id);
          }
          apply((list) => list.filter((c) => c.id !== id));
          return;
        }
        const r = payload.new as ClientRow;
        const local = current.current.find((c) => c.id === r.id);
        // A newly assigned coach needs the entire history, not an empty
        // workouts array reconstructed from one realtime client event.
        if (!local && isCoach) { void reconcileRosterIds(); return; }
        if (heldClients.current.has(r.id) || (local && pushedClients.current.get(r.id) !== stableStringify(clientRow(local)))) return;
        if (r.updated_at && clientVersions.current.get(r.id) !== r.updated_at) {
          clientVersions.current.set(r.id, r.updated_at);
          legacyVersionRevision.current += 1;
        }
        const doc = { ...r.data, id: r.id, email: r.email } as ClientProfile;
        const json = stableStringify(clientRow({ ...doc, workouts: [] }));
        if (pushedClients.current.get(r.id) === json) return;
        pushedClients.current.set(r.id, json);
        apply((list) => {
          const existing = list.find((c) => c.id === r.id);
          const merged = { ...doc, workouts: existing?.workouts ?? [] };
          return existing
            ? list.map((c) => (c.id === r.id ? merged : c))
            : [...list, merged].sort((a, b) => a.name.localeCompare(b.name));
        });
      })
      .subscribe();

    return () => {
      void supabase?.removeChannel(channel);
    };
  }, [profile, loaded, isCoach, reconcileRosterIds, markHeld, refreshRoster]);

  const recoverDuplicateWorkouts = async (shadowId: string) => {
    const sb = supabase;
    const actor = profile?.id;
    const owned = draftSession.current;
    const shadow = current.current.find(client => client.id === shadowId);
    const held = heldRecords.some(record =>
      record.id === shadowId && record.kind === 'client' && record.intent === 'create' && record.code === '23505');
    if (!sb || !actor || !isCoach || !owned || !shadow || !held ||
      pushedClients.current.has(shadowId) || loadedFor.current !== actor) {
      throw Error('The local client draft is no longer eligible for recovery.');
    }
    if (recoveryInFlight.current) throw Error('A recovery is already in progress.');
    recoveryInFlight.current = true;
    try {
      const generation = monitorSessionGeneration();
      const stillActive = () => mounted.current && loadedFor.current === actor &&
        draftSession.current === owned && generation === monitorSessionGeneration();
      const unchanged = () => stillActive() && heldClients.current.has(shadowId) &&
        !pushedClients.current.has(shadowId) && current.current.find(client => client.id === shadowId) === shadow;
      const email = shadow.email?.trim().toLowerCase();
      if (!email || email.includes('*')) throw Error('This draft needs manual identity review.');
      // Match the database's lower(email) identity using the caller's ordinary RLS.
      const pattern = email.replace(/[\\%_]/g, character => '\\' + character);
      const { data, error } = await sb.from('clients').select('id,email').ilike('email', pattern).limit(2);
      const matches = (data ?? []).filter(row => row.email?.trim().toLowerCase() === email);
      if (error || matches.length !== 1 || matches[0].id === shadowId || !stillActive()) {
        throw Error('A team administrator must give this trainer access to the existing client before recovery.');
      }
      const canonicalId = matches[0].id;
      const workouts = shadow.workouts ?? [];
      if (!workouts.length || new Set(workouts.map(workout => workout.id)).size !== workouts.length ||
        new Set(workouts.map(workout => workout.date)).size !== workouts.length || workouts.some(workout => {
          if (workout.status !== 'planned') return true;
          const acknowledged = pushedWorkouts.current.get(workout.id);
          // A lost response may already have been reconciled to the canonical
          // client. Only an identical insert-only replay is safe in that case.
          return acknowledged !== undefined
            ? acknowledged !== stableStringify(workoutRow(canonicalId, workout))
            : workoutVersions.current.has(workout.id);
        })) {
        throw Error('Only new, non-conflicting planned workouts can be recovered automatically. Download the draft for review.');
      }
      if (!unchanged()) throw Error('The draft changed during recovery. Review it before retrying.');
      const draft = exportPendingDrafts();
      const backup = {
        clients: draft.clients.filter(entry => entry.id === shadowId),
        workouts: draft.workouts.filter(entry => entry.clientId === shadowId)
      };
      if (!preserveDraftReview(actor, backup, owned.storage)) {
        throw Error('The draft backup could not be written. Download the draft before proceeding.');
      }
      // NULL versions make this an atomic insert-only recovery. The server checks
      // write access, the canonical client, occupied dates and idempotent retries.
      const changes = workouts.map(workout => ({ ...workoutRow(canonicalId, workout), expected_version: null }));
      const { data: saved, error: saveError } = await sb.rpc('save_coach_workout_batch', { p_changes: changes });
      const confirmed = new Set(((saved ?? []) as BatchAcknowledgement[])
        .filter(result => result.updated_version).map(result => result.workout_id));
      if (saveError || confirmed.size !== workouts.length || workouts.some(workout => !confirmed.has(workout.id))) {
        throw Error('Recovery was not confirmed. Check trainer access and whether the dates are already scheduled. The draft is still available.');
      }
      if (!unchanged()) throw Error('The draft or account changed during recovery. The review copy is kept.');

      // A queued roster refresh does not prove recovery. Read the exact rows
      // through ordinary RLS, in bounded batches, before retiring local work.
      for (let offset = 0; offset < changes.length; offset += 100) {
        const expected = changes.slice(offset, offset + 100);
        const { data: rows, error: readError } = await sb.from('workouts')
          .select('id,client_id,date,data,updated_at').eq('client_id', canonicalId)
          .in('id', expected.map(row => row.id));
        const actual = new Map((rows ?? []).map(row => [row.id, row as WorkoutRow]));
        if (readError || !unchanged() || actual.size !== expected.length || expected.some(row => {
          const found = actual.get(row.id);
          return !found?.updated_at || found.client_id !== canonicalId ||
            found.date !== row.date || stableStringify(found.data) !== stableStringify(row.data);
        })) {
          throw Error('Recovery was not confirmed by a scoped read. The draft is still available; review or retry safely.');
        }
      }
      // Verify that the canonical identity remains visible and unchanged.
      const identity = await sb.from('clients').select('id,email').eq('id', canonicalId).limit(2);
      if (identity.error || identity.data?.length !== 1 ||
          identity.data[0].email?.trim().toLowerCase() !== email || !unchanged()) {
        throw Error('The client identity or account changed during recovery. The draft is still available.');
      }
      forgetClient(shadowId);
      if (!clearConfirmedRecoveryWorkouts(actor, backup.workouts, owned.storage)) {
        setDraftStorageWarning('Workouts were recovered, but their review copy could not be cleaned up.');
      }
      if (!pendingStrict()) setSync('saved');
      await refreshRoster(canonicalId);
    } finally {
      recoveryInFlight.current = false;
    }
  };

  const reviewDraft = loaded && profile && loadedFor.current === profile.id
    ? readDraftReview(profile.id, draftSession.current?.storage ?? null) : null;
  return { clients, rosterSummaries, loadClient, setClients, forgetClient, loaded, sync, loadError, flush, refreshRoster, heldRecords, retryHeldRecord, moveWorkoutBetweenClients, moveWorkoutGroupBetweenClients, recoverableDraft, reviewDraft, draftStorageWarning, exportPendingDrafts, recoverDuplicateWorkouts, restoreDrafts, discardDrafts };
}
