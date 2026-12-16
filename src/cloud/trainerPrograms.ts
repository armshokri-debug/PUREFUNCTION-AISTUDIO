import { legacyCoachPrograms } from './coachRelease';
import { useCallback, useEffect, useState } from 'react';
import { emptyTrainingContext, type AssignmentSelection, type ProgramLibraryRow, type TrainerProgram, type TrainingContext } from '../lib/trainerPrograms';
import { supabase } from './supabase';
import { subscribeWorkspaceChanges } from './liveSync';
import { useSession } from './Session';

export function useTrainerPrograms() {
  const { profile } = useSession();
  const [library, setLibrary] = useState<{ state: 'loading' | 'legacy' | 'ready' | 'error'; rows: ProgramLibraryRow[]; actor?: string }>(
    { state: supabase ? 'loading' : 'legacy', rows: [] });
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!supabase || !profile?.id || legacyCoachPrograms) return;
    let active = true;
    const actor = profile.id;
    void (async () => {
      const { data, error, status } = await supabase!.rpc('pf_list_trainer_programs', {}, { get: true });
      if (!active) return;
      if (error) {
        setLibrary({ actor, state: error.code === 'PGRST202' || error.code === '42883' || status === 404 ? 'legacy' : 'error', rows: [] });
      } else setLibrary({ actor, state: Array.isArray(data) ? 'ready' : 'error', rows: Array.isArray(data) ? data as ProgramLibraryRow[] : [] });
    })().catch(() => { if (active) setLibrary({ actor, state: 'error', rows: [] }); });
    return () => { active = false; };
  }, [profile?.id, reload]);
  const refresh = useCallback(() => setReload(n => n+1), []);
  if (legacyCoachPrograms) return { state: 'legacy' as const, rows: [], refresh };
  return { ...(supabase && library.actor !== profile?.id ? { state: 'loading' as const, rows: [] } : library), refresh };
}

export async function saveTrainerProgram(program: TrainerProgram, revision: number | null) {
  if (!supabase) throw Error('Program Library is unavailable.');
  const { data, error } = await supabase.rpc('pf_save_trainer_program', { p_id: program.id, p_version: revision, p_data: program });
  if (!error) {
    if (!Number.isSafeInteger(data) || data <= (revision ?? 0)) throw Error('Save not confirmed. Your draft is still here.');
    return;
  }
  // The draft is never discarded: the editor keeps it and only shows the error.
  if (error.code === '40001' || error.code === 'PT409') {
    throw Error('Program changed or is unavailable. Reload programs before editing again. Your draft is still here.');
  }
  // Server messages are our own controlled sentences, so they are safe to show
  // and make a permission or validation refusal diagnosable without a console.
  const detail = typeof error.message === 'string' && /^[A-Za-z][A-Za-z ,.'-]{3,120}$/.test(error.message.trim())
    ? error.message.trim() : '';
  if (error.code === '42501') {
    throw Error(`Your account cannot save programs${detail ? ` (${detail})` : ''}. Ask the Head Coach to confirm your trainer access. Your draft is still here.`);
  }
  if (error.code === '22023') {
    throw Error(`The server rejected this program${detail ? `: ${detail}` : ''}. Your draft is still here.`);
  }
  throw Error(`Could not save the program${error.code ? ` (${error.code})` : ''}. Review the schedule and permissions. Your draft is still here.`);
}

export async function assignTrainerProgram(row: ProgramLibraryRow, clientId: string, selection: AssignmentSelection,
  dates: string[], skip: string[], id: string, contextVersion: number) {
  if (!supabase) throw Error('Program assignment is unavailable.');
  const { data, error } = await supabase.rpc('pf_assign_trainer_program', {
    p_request_id: id, p_program: row.data.id, p_revision: row.revision, p_client: clientId,
    p_start: selection.start, p_weekdays: selection.weekdays, p_amount: selection.duration.value,
    p_unit: selection.duration.unit, p_preview: dates, p_skip: skip, p_context_version: contextVersion,
  });
  if (error) throw Error(['40001','23505','PT409'].includes(error.code) ?
    'The program or calendar changed. Refresh and preview again, or retry the same confirmed assignment if its response was interrupted.' :
    'Assignment could not be confirmed. Retry the same preview if the connection was interrupted.');
  if (!data || !Number.isInteger(data.assigned)) throw Error('No assignment receipt. Retry the same preview.');
  return data as { assigned: number; skipped: number };
}

export function useTrainingContext(clientId: string) {
  const { profile } = useSession();
  const actor = profile?.id;
  const key = 'pf.training-context.'+clientId;
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload(value => value+1), []);
  useEffect(() => {
    if (actor && clientId) return subscribeWorkspaceChanges(actor, change => {
      if ((change.table === 'client_training_context' || change.table === 'coach_client_assignments') && change.clientId === clientId) refresh();
    });
  }, [actor, clientId, refresh]);
  const [result, setResult] = useState<{ key: string; data: TrainingContext; version: number; available: boolean; canEdit?: boolean; error?: string }>();
  const scope = (actor ?? '') + ':' + clientId;
  useEffect(() => {
    if (!clientId || (supabase && legacyCoachPrograms)) return;
    let active = true;
    const unavailable = (denied = false) => setResult(previous => ({
      ...(previous?.key === scope && !denied ? previous :
        { key: scope, data: emptyTrainingContext, version: 0, available: true, canEdit: denied ? false : undefined }),
      error: 'Goals and limitations could not be loaded.',
    }));
    void (async () => {
      if (!supabase) {
        const data = JSON.parse(localStorage.getItem(key) ?? 'null') as TrainingContext | null;
        if (active) setResult({ key: scope, data: data ?? emptyTrainingContext, version: 0, available: true });
        return;
      }
      const { data, error, status } = await supabase.rpc('pf_get_training_context', { p_client: clientId }, { get: true });
      if (!active) return;
      if (error) {
        // A database without the additive proposal keeps the prior goals view instead of an error.
        if (error.code === 'PGRST202' || error.code === '42883' || status === 404 ||
          /could not find the function|does not exist|schema cache|unmocked/i.test(error.message ?? '')) {
          setResult({ key: scope, data: emptyTrainingContext, version: 0, available: false });
        } else {
          unavailable(error.code === '42501');
        }
        return;
      }
      const next = { key: scope, data: data?.data ?? emptyTrainingContext, version: data?.version ?? 0, available: true, canEdit: data?.canEdit };
      setResult(previous => previous?.key === scope && previous.version > next.version ? previous : next);
    })().catch(() => { if (active) unavailable(); });
    return () => { active = false; };
  }, [clientId, key, scope, reload]);
  const current = result?.key === scope ? result : undefined;
  const save = async (data: TrainingContext, expected?: number) => {
    if (!current || current.error || !current.available || current.canEdit === false) throw Error('Client context is unavailable.');
    if (!supabase) {
      localStorage.setItem(key, JSON.stringify(data));
      setResult({ key: scope, data, version: 0, available: true });
      return;
    }
    const reply = await supabase.rpc('pf_save_training_context', { p_client: clientId, p_version: expected ?? current.version, p_data: data });
    if (reply.error?.code === '40001') {
      refresh();
      throw Error('Another coach saved changes. Review the latest version below before retrying.');
    }
    if (reply.error?.code === '42501') {
      refresh();
      throw Error('Your account can no longer edit this profile. Your draft is still here.');
    }
    if (reply.error || !Number.isInteger(reply.data)) throw Error('Could not save goals and limitations. Your draft is still here. Try again.');
    const next = { key: scope, data, version: reply.data, available: true, canEdit: current.canEdit };
    setResult(previous => previous?.key === scope && previous.version > next.version ? previous : next);
  };
  return { data: current?.data, version: current?.version, error: current?.error, available: !(supabase && legacyCoachPrograms) && current?.available !== false, canEdit: current?.canEdit, refresh, save };
}
