import { useCallback, useEffect, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { ClientProfile, Workout } from '../types';
import { stableStringify, supabase } from './supabase';
import type { Profile } from './Session';
import { workoutResults } from './workoutResults';
import { isVersionConflictCode } from './versionConflict';
import { syncRetryDelay } from './syncRetry';
import { persistNewClient, clientSaveProblem } from './clientCreation';
import { mergeIndependentJson, saveWithIndependentRebase } from './independentRebase';
import { readCloudRows } from './readCloudRows';
import { monitorSessionGeneration, reportError } from '../lib/monitoring';

export type SyncState = 'saved' | 'saving' | 'error' | 'offline';

export interface ClientsStore {
  clients: ClientProfile[];
  setClients: (update: (prev: ClientProfile[]) => ClientProfile[]) => void;
  /** Removes a client already deleted on the server (or locally in demo mode) without issuing a redundant client-side DELETE. */
  forgetClient: (id: string) => void;
  loaded: boolean;
  sync: SyncState;
  loadError: string | null;
  flush: () => Promise<boolean>;
  refreshRoster: () => Promise<boolean>;
}

/* ---------------------------------------------------------------------------
 * Cloud mode: one row per client (profile, without workouts) and one row per
 * workout, so the coach editing a program and the client logging a session
 * never overwrite each other's rows. Writes go out shortly after each change
 * (only rows that changed); changes from other devices arrive live.
 * ------------------------------------------------------------------------- */

interface ClientRow {
  updated_at?: string;
  id: string;
  email: string;
  data: Omit<ClientProfile, 'workouts' | 'weeklyWorkouts'>;
}
interface WorkoutRow {
  updated_at?: string;
  id: string;
  client_id: string;
  date: string;
  data: Workout;
}

const clientRow = (c: ClientProfile): ClientRow => {
  const { workouts: _w, weeklyWorkouts: _ww, coachNotes: _notes, ...doc } = c;
  return { id: c.id, email: (c.email ?? '').trim().toLowerCase(), data: doc };
};
const workoutRow = (clientId: string, w: Workout): WorkoutRow => ({
  id: w.id,
  client_id: clientId,
  date: w.date,
  data: w
});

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

const sortWorkouts = (list: Workout[]) => [...list].sort((a, b) => a.date.localeCompare(b.date));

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
  const [loaded, setLoaded] = useState(false);
  const [rosterRevision, setRosterRevision] = useState(0);
  const rosterChecking = useRef(false);
  const [refreshRequest, setRefreshRequest] = useState<{ userId: string } | null>(null);
  const completedRefresh = useRef<typeof refreshRequest>(null);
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
  const blocked = useRef(false);
  const retryAttempts = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (timer.current) window.clearTimeout(timer.current); }; }, []);
  const timer = useRef<number | null>(null);
  const flushing = useRef(false);
  const again = useRef(false);
  const inflightFlush = useRef<Promise<boolean> | null>(null);
  const flushRef = useRef<() => Promise<boolean>>(async () => false);

  const isCoach = profile?.role === 'coach';

  const hasPendingChanges = useCallback(
    (list: ClientProfile[]) => {
      if (isCoach) {
        const liveClientIds = new Set(list.map((c) => c.id));
        for (const id of pushedClients.current.keys()) {
          if (!liveClientIds.has(id)) return true;
        }
      }
      const liveWorkoutIds = new Set<string>();
      for (const c of list) {
        if (pushedClients.current.get(c.id) !== stableStringify(clientRow(c))) return true;
        for (const w of c.workouts ?? []) {
          liveWorkoutIds.add(w.id);
          if (pushedWorkouts.current.get(w.id) !== stableStringify(workoutRow(c.id, w))) return true;
        }
      }
      if (isCoach) {
        for (const id of pushedWorkouts.current.keys()) {
          if (!liveWorkoutIds.has(id)) return true;
        }
      }
      return false;
    },
    [isCoach]
  );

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
  }, []);

  /* ---------------- initial load ---------------- */
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!supabase || !profile) return;
    const sb = supabase;
    let cancelled = false;
    (async () => {
      if (loadedFor.current !== profile.id) setLoaded(false); // first load only: later refreshes stay silent
      blocked.current = true;
      let clientRows: ClientRow[];
      let workoutRows: WorkoutRow[];
      const monitorGeneration = monitorSessionGeneration();
      try {
        [clientRows, workoutRows] = await readRoster(sb, () => cancelled);
      } catch (e) {
        if (cancelled) return;
        if (monitorGeneration === monitorSessionGeneration()) reportError(e, 'sync');
        setLoadError(e instanceof Error ? e.message : 'Unable to load complete records. Please reload.');
        setSync('error');
        setLoaded(true);
        return;
      }
      if (cancelled) return;
      applyRoster(clientRows, workoutRows);
      blocked.current = false;
      retryAttempts.current = 0;
      setLoadError(null);
      setSync('saved');
      loadedFor.current = profile.id;
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [profile?.id, profile?.role, profile?.clientId, rosterRevision, applyRoster]);

  /* ---------------- writes ---------------- */
  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (!supabase || !profile || !mounted.current || blocked.current || loadedFor.current !== profile.id) return false;
    if (navigator.onLine === false) {
      if (hasPendingChanges(current.current)) setSync('offline');
      return !hasPendingChanges(current.current);
    }
    if (inflightFlush.current) {
      again.current = true;
      return inflightFlush.current;
    }
    flushing.current = true;
    // Register the in-flight promise before work can finish. A no-op flush has
    // no awaits, so starting it inline would clear the lock before assigning it.
    const run = Promise.resolve().then(async (): Promise<boolean> => {
      setSync('saving');
      const monitorGeneration = monitorSessionGeneration();
      let failed = false;
      let conflict = false;
      let creatingClient = false;
      let retryDelay: number | null = null;
      const requireActive = () => {
        if (!mounted.current || loadedFor.current !== profile.id || monitorGeneration !== monitorSessionGeneration()) {
          throw new Error('Save session changed');
        }
      };
      try {
        do {
          again.current = false;
          if (timer.current) {
            window.clearTimeout(timer.current);
            timer.current = null;
          }
          const list = current.current;
          const liveClientIds = new Set(list.map((c) => c.id));
          const liveWorkouts = new Map<string, { json: string; row: WorkoutRow }>();
          for (const c of list) {
            for (const w of c.workouts ?? []) {
              const row = workoutRow(c.id, w);
              liveWorkouts.set(w.id, { json: stableStringify(row), row });
            }
          }

          // 1) deletions first (frees the one-workout-per-day slot for replacements)
          if (isCoach) {
            // Cloud clients may disappear only through the confirmed server deletion path.
            if ([...pushedClients.current.keys()].some(id => !liveClientIds.has(id))) {
              throw { code: '42501', message: 'Use safe server-side client deletion or Archive.' };
            }
            const goneWorkouts = [...pushedWorkouts.current.keys()].filter((id) => !liveWorkouts.has(id));
            for (const id of goneWorkouts) {
              const version = workoutVersions.current.get(id);
              if (!version) throw new Error('Missing workout version');
              const { data, error } = await supabase!.from('workouts').delete().eq('id', id).eq('updated_at', version).select('id');
              if (error) throw error;
              if (!data?.length) throw { code: '40001', message: 'Workout changed before deletion' };
              pushedWorkouts.current.delete(id); workoutVersions.current.delete(id);
            }

          }

          // 2) client profiles that changed (before their workouts: foreign key)
          const changedClients = list
            .map((c) => {
              const row = clientRow(c);
              return { row, json: stableStringify(row) };
            })
            .filter((x) => pushedClients.current.get(x.row.id) !== x.json);
          // New clients do not depend on unrelated existing profile versions.
          // Process creation intents first, but still stop on an unverified write.
          changedClients.sort((a,b) => Number(pushedClients.current.has(a.row.id)) - Number(pushedClients.current.has(b.row.id)));
          for (const x of changedClients) {
            requireActive();
            const version = clientVersions.current.get(x.row.id);
            if (!isCoach && x.row.id !== profile.clientId) throw new Error('Own profile only');
            const baseline = pushedClients.current.get(x.row.id);
            if (baseline !== undefined) {
              if (!version) throw new Error('Missing profile version. Reload before saving.');
              const base = JSON.parse(baseline) as ClientRow;
              const confirmed = await saveWithIndependentRebase(base, x.row, version, {
                active: requireActive,
                read: async () => {
                  const { data, error } = await supabase!.from('clients')
                    .select('id,email,data,updated_at').eq('id', x.row.id);
                  if (error) throw error;
                  if (!data || data.length !== 1) return null;
                  const row = data[0] as ClientRow;
                  return { row: clientRow({ ...row.data, id: row.id, email: row.email, workouts: [] }), version: row.updated_at ?? '' };
                },
                write: async (row, expected) => {
                  const { data, error } = await supabase!.from('clients')
                    .update(isCoach ? row : { data: row.data })
                    .eq('id', row.id).eq('updated_at', expected).select('id,updated_at');
                  if (error) throw error;
                  return data?.length === 1 && data[0].id === row.id ? data[0].updated_at : null;
                },
              });
              requireActive();
              clientVersions.current.set(x.row.id, confirmed.version);
              pushedClients.current.set(x.row.id, stableStringify(confirmed.row));
              // Reconcile edits made while awaiting the server without replacing
              // workouts, notes or a newer local profile. If newer edits overlap
              // the remote change, retain the draft and require explicit review.
              const latest = current.current.find(c => c.id === x.row.id);
              if (!latest) throw { code: '40001', message: 'Client changed during save' };
              const rebased = mergeIndependentJson(x.row, clientRow(latest), confirmed.row);
              if (!rebased.ok) throw { code: '40001', message: 'New local edits conflict with the acknowledged profile' };
              const next = { ...rebased.value.data, id: latest.id, email: rebased.value.email,
                workouts: latest.workouts, weeklyWorkouts: latest.weeklyWorkouts, coachNotes: latest.coachNotes };
              current.current = current.current.map(c => c.id === latest.id ? next : c);
              setState(current.current);
              continue;
            } else {
              if (!isCoach) throw new Error('Clients cannot create profiles');
              creatingClient = true;
              const version = await persistNewClient(x.row, profile.id, {
                read: async () => {
                  requireActive();
                  const { data, error } = await supabase!.from('clients')
                    .select('id,email,data,coach_id,updated_at').eq('id', x.row.id);
                  requireActive();
                  if (error) throw error;
                  if (!data) throw new Error('Client acknowledgement could not be verified');
                  return data;
                },
                insert: async () => {
                  requireActive();
                  const { error } = await supabase!.from('clients').insert(x.row);
                  requireActive();
                  return { error };
                },
              });
              requireActive();
              clientVersions.current.set(x.row.id, version);
              creatingClient = false;
            }
            pushedClients.current.set(x.row.id, x.json);
          }

          const changedWorkouts = [...liveWorkouts.values()].filter((x) => pushedWorkouts.current.get(x.row.id) !== x.json);
          const atomic = isCoach && changedWorkouts.length > 1;
          if (atomic) {
            const changes = changedWorkouts.map(({ row }) => {
              const version = workoutVersions.current.get(row.id);
              if (!version && pushedWorkouts.current.has(row.id)) throw new Error('Missing workout version');
              return { ...row, expected_version: version ?? null };
            });
            const { data, error } = await supabase!.rpc('save_coach_workout_batch', { p_changes: changes });
            if (error) throw error;
            const versions = new Map<string, string>((data ?? []).map(
              (row: { workout_id: string; updated_version: string }) => [row.workout_id, row.updated_version]
            ));
            if (changedWorkouts.some(x => !versions.get(x.row.id))) throw new Error('Workout batch was not acknowledged');
            for (const x of changedWorkouts) {
              workoutVersions.current.set(x.row.id, versions.get(x.row.id)!);
              pushedWorkouts.current.set(x.row.id, x.json);
            }
          }
          for (const x of atomic ? [] : changedWorkouts) {
            const version = workoutVersions.current.get(x.row.id);
            if (!isCoach) {
              if (!version || x.row.client_id !== profile.clientId) throw new Error('Existing own workouts only');
              const { data, error } = await supabase!.rpc('save_workout_results_secure', {
                p_workout_id: x.row.id, p_client_id: x.row.client_id,
                p_expected_version: version, p_results: workoutResults(x.row.data)
              });
              if (error) throw error;
              if (!data?.[0]?.updated_version) throw new Error('Workout result was not saved');
              workoutVersions.current.set(x.row.id, data[0].updated_version);
            } else if (pushedWorkouts.current.has(x.row.id)) {
              if (!version) throw new Error('Missing workout version. Reload before saving.');
              const { data, error } = await supabase!.from('workouts').update(x.row)
                .eq('id', x.row.id).eq('updated_at', version).select('id,updated_at');
              if (error) throw error;
              if (!data?.length) throw { code: '40001', message: 'Workout changed on another device. Reload before saving.' };
              workoutVersions.current.set(x.row.id, data[0].updated_at);
            } else {
              const { data, error } = await supabase!.from('workouts').insert(x.row).select('id,updated_at');
              if (error) throw error;
              if (!data?.length) throw new Error('Workout was not saved');
              workoutVersions.current.set(x.row.id, data[0].updated_at);
            }
            pushedWorkouts.current.set(x.row.id, x.json);
          }
        } while (again.current && mounted.current && !blocked.current);
      } catch (e) {
        failed = true;
        // A machine code only: never the record, the note or the workout content.
        if (monitorGeneration === monitorSessionGeneration()) reportError(e, isCoach ? 'sync' : 'save');
        conflict = (isVersionConflictCode((e as { code?: string }).code) || ['42501', '23505', '23503'].includes((e as { code?: string }).code ?? ''));
        if (!conflict) retryDelay = syncRetryDelay(e, retryAttempts.current);
        if (conflict) blocked.current = true;
        if (conflict) setLoadError(clientSaveProblem((e as { code?: string }).code, creatingClient));
      } finally {
        flushing.current = false;
        inflightFlush.current = null;
      }
      if (!mounted.current) return false;
      again.current = false;
      if (failed) {
        setSync(navigator.onLine === false ? 'offline' : 'error');
        if (navigator.onLine !== false && !conflict && retryDelay !== null && !timer.current) {
          retryAttempts.current += 1;
          timer.current = window.setTimeout(() => void flushRef.current(), retryDelay);
        }
        return false;
      }
      retryAttempts.current = 0;
      const pending = hasPendingChanges(current.current) || timer.current !== null;
      setSync(pending ? 'saving' : 'saved');
      if (pending && !timer.current) {
        timer.current = window.setTimeout(() => void flushRef.current(), 600);
      }
      return !pending;
    });
    inflightFlush.current = run;
    return run;
  }, [hasPendingChanges, isCoach, profile]);

  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  const setClients = useCallback(
    (update: (prev: ClientProfile[]) => ClientProfile[]) => {
      const next = update(current.current);
      current.current = next;
      setState(next);
      if (blocked.current) {
        setSync('error');
        return;
      }
      retryAttempts.current = 0;
      if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
      if (navigator.onLine === false) { setSync('offline'); return; }
      setSync('saving');
      if (inflightFlush.current) again.current = true;
      timer.current = window.setTimeout(() => void flushRef.current(), 600);
    },
    []
  );

  const forgetClient = useCallback((id: string) => {
    const removed = current.current.find((c) => c.id === id);
    pushedClients.current.delete(id);
    clientVersions.current.delete(id);
    for (const w of removed?.workouts ?? []) {
      pushedWorkouts.current.delete(w.id);
      workoutVersions.current.delete(w.id);
    }
    const next = current.current.filter((c) => c.id !== id);
    current.current = next;
    setState(next);
  }, []);

  // save before the tab closes, and warn if unsaved edits haven't synced yet
  useEffect(() => {
    const shouldAutoFlush = () => !blocked.current && retryAttempts.current < 4 && hasPendingChanges(current.current);
    const onHide = () => {
      if (document.visibilityState === 'hidden' && shouldAutoFlush()) void flush();
    };
    const onPageHide = () => {
      if (shouldAutoFlush()) void flush();
    };
    const onOnline = () => {
      retryAttempts.current = 0;
      if (!blocked.current && hasPendingChanges(current.current)) void flush();
    };
    const onOffline = () => {
      if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
      if (hasPendingChanges(current.current)) setSync('offline');
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (
        loadedFor.current === profile?.id &&
        (hasPendingChanges(current.current) || inflightFlush.current !== null || timer.current !== null)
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
  }, [flush, hasPendingChanges, profile?.id]);

  /* Ownership transfer may not emit an UPDATE to the former owner under RLS.
   * Reconcile scoped IDs on focus and periodically, and reload complete workouts
   * when a new client enters this roster. Never replace unsaved local edits. */
  const reconcileRosterIds = useCallback(async (): Promise<boolean> => {
    if (!supabase || !profile || !isCoach || !loaded || blocked.current || rosterChecking.current ||
        inflightFlush.current || timer.current || hasPendingChanges(current.current)) return false;
    rosterChecking.current = true;
    const monitorGeneration = monitorSessionGeneration();
    try {
      const sb = supabase;
      const rows = await readCloudRows<{id: string}>((after, size, count) => {
        const query = sb.from('clients').select('id', count ? {count:'exact'} : {}).order('id').limit(size);
        return after === null ? query : query.gt('id', after);
      }, () => !mounted.current || loadedFor.current !== profile.id);
      if (!mounted.current || loadedFor.current !== profile.id || blocked.current ||
          inflightFlush.current || timer.current || hasPendingChanges(current.current)) return false;
      const known = pushedClients.current;
      if (rows.length !== known.size || rows.some(row => !known.has(row.id))) {
        blocked.current = true;
        setLoaded(false);
        setRosterRevision(revision => revision + 1);
      }
      return true;
    } catch (error) {
      if (monitorGeneration === monitorSessionGeneration()) reportError(error, 'sync');
      return false;
    }
    finally { rosterChecking.current = false; }
  }, [profile?.id, isCoach, loaded, hasPendingChanges]);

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

  // A private Realtime signal requests a fresh RLS-scoped snapshot even if
  // the roster IDs are unchanged. Keep the current workspace mounted.
  const userId = profile?.id;
  const refreshRoster = useCallback(async (): Promise<boolean> => {
    if (!supabase || !userId) return false;
    setRefreshRequest({ userId });
    return true;
  }, [userId]);

  useEffect(() => {
    if (!supabase || !refreshRequest || refreshRequest.userId !== userId ||
        completedRefresh.current === refreshRequest || !loaded || sync !== 'saved') return;
    const canApply = () => mounted.current && loadedFor.current === userId && !blocked.current &&
      !inflightFlush.current && timer.current === null && !hasPendingChanges(current.current);
    if (!canApply()) return;

    const snapshot = current.current;
    const versionRevision = legacyVersionRevision.current;
    const monitorGeneration = monitorSessionGeneration();
    let cancelled = false;
    const sb = supabase;
    void (async () => {
      try {
        const [clientRows, workoutRows] = await readRoster(sb, () => cancelled);
        if (cancelled || !canApply()) return;
        if (current.current !== snapshot || legacyVersionRevision.current !== versionRevision) {
          // An edit or legacy row event raced this read. Re-read rather than
          // replace the newer rows or their optimistic-lock versions.
          setRefreshRequest(request => request === refreshRequest ? { userId: refreshRequest.userId } : request);
          return;
        }
        applyRoster(clientRows, workoutRows);
        completedRefresh.current = refreshRequest;
      } catch (error) {
        if (!cancelled && monitorGeneration === monitorSessionGeneration()) reportError(error, 'sync');
      }
    })();
    return () => { cancelled = true; };
  }, [userId, profile?.role, profile?.clientId, refreshRequest, loaded, sync, hasPendingChanges, applyRoster]);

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
        if (payload.eventType === 'DELETE') {
          const id = (payload.old as { id?: string }).id;
          if (!id) return;
          const local = current.current.flatMap(c => (c.workouts ?? []).map(w => workoutRow(c.id, w))).find(w => w.id === id);
          if (local && pushedWorkouts.current.get(id) !== stableStringify(local)) { blocked.current = true; setLoadError('A workout was removed on another device. Reload before saving.'); return; }
          pushedWorkouts.current.delete(id);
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
        if (local && pushedWorkouts.current.get(r.id) !== stableStringify(local)) return;
        if (r.updated_at && workoutVersions.current.get(r.id) !== r.updated_at) {
          workoutVersions.current.set(r.id, r.updated_at);
          legacyVersionRevision.current += 1;
        }
        const wo: Workout = { ...r.data, id: r.id, date: r.date };
        const json = stableStringify(workoutRow(r.client_id, wo));
        if (pushedWorkouts.current.get(r.id) === json) return; // our own write coming back
        pushedWorkouts.current.set(r.id, json);
        apply((list) =>
          list.map((c) =>
            c.id !== r.client_id
              ? c
              : {
                  ...c,
                  workouts: sortWorkouts([
                    ...(c.workouts ?? []).filter((w) => w.id !== wo.id && w.date !== wo.date),
                    wo
                  ])
                }
          )
        );
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'clients' }, (payload) => {
        if (payload.eventType === 'DELETE') {
          const id = (payload.old as { id?: string }).id;
          if (!id) return;
          const local = current.current.find(c => c.id === id);
          if (local && pushedClients.current.get(id) !== stableStringify(clientRow(local))) { blocked.current = true; setLoadError('A client record was removed on another device. Reload before saving.'); return; }
          pushedClients.current.delete(id);
          apply((list) => list.filter((c) => c.id !== id));
          return;
        }
        const r = payload.new as ClientRow;
        const local = current.current.find((c) => c.id === r.id);
        // A newly assigned coach needs the entire history, not an empty
        // workouts array reconstructed from one realtime client event.
        if (!local && isCoach) { void reconcileRosterIds(); return; }
        if (local && pushedClients.current.get(r.id) !== stableStringify(clientRow(local))) return;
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
  }, [profile, loaded, isCoach, reconcileRosterIds]);

  return { clients, setClients, forgetClient, loaded, sync, loadError, flush, refreshRoster };
}
