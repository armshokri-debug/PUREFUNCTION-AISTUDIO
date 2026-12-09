import { legacyCoachPrograms } from './coachRelease';
import { useCallback, useEffect, useState } from 'react';
import { emptyTrainingContext, type AssignmentSelection, type ProgramLibraryRow, type TrainerProgram, type TrainingContext } from '../lib/trainerPrograms';
import { supabase } from './supabase';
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
  const { error } = await supabase.rpc('pf_save_trainer_program', { p_id: program.id, p_version: revision, p_data: program });
  if (error) throw Error(error.code === '40001' ? 'Program changed or is unavailable. Reload programs before editing again.' : 'Could not save the program. Review the schedule and permissions.');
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
  const [result, setResult] = useState<{ key: string; data: TrainingContext; version: number; available: boolean; error?: string }>();
  const scope = (actor ?? '') + ':' + clientId;
  useEffect(() => {
    if (!clientId || (supabase && legacyCoachPrograms)) return;
    let active = true;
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
          setResult({ key: scope, data: emptyTrainingContext, version: 0, available: true, error: 'Goals and limitations could not be loaded.' });
        }
        return;
      }
      setResult({ key: scope, data: data?.data ?? emptyTrainingContext, version: data?.version ?? 0, available: true });
    })().catch(() => { if (active) setResult({ key: scope, data: emptyTrainingContext, version: 0, available: true, error: 'Goals and limitations could not be loaded.' }); });
    return () => { active = false; };
  }, [clientId, key, scope]);
  const current = result?.key === scope ? result : undefined;
  const save = async (data: TrainingContext) => {
    if (!current || current.error || !current.available) throw Error('Client context is unavailable.');
    if (!supabase) {
      localStorage.setItem(key, JSON.stringify(data));
      setResult({ key: scope, data, version: 0, available: true });
      return;
    }
    const reply = await supabase.rpc('pf_save_training_context', { p_client: clientId, p_version: current.version, p_data: data });
    if (reply.error || !Number.isInteger(reply.data)) throw Error('Client context could not be saved. Reopen the client before retrying.');
    setResult({ key: scope, data, version: reply.data, available: true });
  };
  return { data: current?.data, version: current?.version, error: current?.error, available: !(supabase && legacyCoachPrograms) && current?.available !== false, save };
}
