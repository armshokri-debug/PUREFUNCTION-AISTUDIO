import { useCallback, useEffect, useRef, useState } from 'react';
import { ClientProfile, CoachNote } from '../types';
import { legacyCoachPrograms } from './coachRelease';
import { subscribeWorkspaceChanges } from './liveSync';
import { useSession } from './Session';
import { supabase } from './supabase';

const baseColumns = 'id,date,text,shared,pinned';
const attributedColumns = baseColumns + ',author_id,authored_at,author_label';

/** Private notes never travel through the client-readable clients.data document. */
export function useSecureNotes(client: ClientProfile, update?: (c: ClientProfile) => void) {
  const { profile } = useSession();
  const actor = profile?.id;
  const scope = (actor ?? '')+':'+client.id;
  const [snapshot, setSnapshot] = useState<{ scope: string; notes: CoachNote[]; versioned: boolean }>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [noteEntry, setNoteEntry] = useState(!legacyCoachPrograms);
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload(value => value+1), []);
  const ready = !supabase || snapshot?.scope === scope;
  const notes = supabase ? (ready ? snapshot?.notes ?? [] : []) : client.coachNotes ?? [];

  useEffect(() => {
    if (!supabase || !actor) return;
    const sb = supabase;
    let active = true;
    const query = (columns: string) => sb.from('coach_notes_secure').select(columns)
      .eq('client_id', client.id).order('date', { ascending: false });
    void (async () => {
      const modern = await query(attributedColumns+',revision');
      const versioned = !modern.error;
      let result = modern;
      if (result.error?.code === '42703') result = await query(attributedColumns);
      if (result.error?.code === '42703') result = await query(baseColumns);
      if (result.error) throw result.error;
      if (active) { setSnapshot({ scope, notes: result.data as unknown as CoachNote[], versioned }); setError(null); }
    })().catch(() => { if (active) { setSnapshot(undefined); setError('Could not reload notes. Try refreshing.'); } });
    return () => { active = false; };
  }, [actor, client.id, scope, reload]);
  useEffect(() => {
    if (actor) return subscribeWorkspaceChanges(actor, change => {
      if (change.clientId !== client.id) return;
      if (change.table === 'coach_client_assignments') {
        // A grant, downgrade or revocation invalidates the previous visibility.
        setSnapshot(undefined);
        refresh();
      } else if (change.table === 'coach_notes_secure') refresh();
    });
  }, [actor, client.id, refresh]);

  const run = async (write: () => PromiseLike<{ error: { code?: string; message?: string } | null }>, clientWrite = false) => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true); setError(null);
    try {
      const { error: problem } = await write();
      if (problem) {
        if (clientWrite && (['PGRST202','42883'].includes(problem.code ?? '') ||
          /could not find the function|does not exist|schema cache|unmocked/i.test(problem.message ?? ''))) {
          setNoteEntry(false);
        } else if (problem.code === '40001') {
          setError('Another coach changed this note. The latest copy is loading. Review it before trying again.');
          refresh();
        } else if (problem.code === '42501') {
          setError('Your account cannot make this note change. Check whether you have permission for private notes.');
        } else {
          setError('Could not confirm the note change. Try again.');
        }
        return false;
      }
      refresh();
      return true;
    } catch { setError('Could not confirm the note change. Try again.'); return false; }
    finally { inFlight.current = false; setBusy(false); }
  };

  const save = async (note: CoachNote, remove = false) => {
    const sb = supabase;
    if (!sb) {
      const remaining = notes.filter(item => item.id !== note.id);
      update?.({ ...client, coachNotes: remove ? remaining : [note, ...remaining] });
      return true;
    }
    if (!ready) return false;
    if (snapshot?.versioned) return run(() => sb.rpc('pf_write_coach_note', {
      p_client: client.id, p_id: note.id, p_expected: note.revision ?? 0,
      p_text: remove ? null : note.text, p_shared: !!note.shared, p_pinned: !!note.pinned,
    }));
    return run(() => remove ? sb.from('coach_notes_secure').delete().eq('id',note.id).eq('client_id',client.id) :
      sb.from('coach_notes_secure').upsert({ id: note.id, client_id: client.id, date: note.date,
        text: note.text, shared: !!note.shared, pinned: !!note.pinned }, { onConflict: 'id' }));
  };

  const addClientNote = async (id: string, text: string) => {
    const sb = supabase;
    if (!sb || !noteEntry) return false;
    return run(() => sb.rpc('pf_add_client_training_note', { p_client: client.id, p_id: id, p_text: text }), true);
  };
  return { notes, ready, busy, error, noteEntry, refresh, save, addClientNote };
}
