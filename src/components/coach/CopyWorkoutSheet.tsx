import { useEffect, useRef, useState } from 'react';
import type { ClientProfile, Workout, WorkoutBlock } from '../../types';
import type { ProgramTemplate, SingleWorkoutMode, SingleWorkoutReceipt } from '../../lib/programTemplates';
import { canAddWorkoutSession, cloneWorkout, todayISO } from '../../lib/workouts';
import { formatWeight } from '../../lib/units';
import { WeightInput } from '../WeightInput';

export type SingleCopyActions = {
  onPreviewSingleCopy: (clientId: string, date: string) => Promise<Workout | null>;
  onPostSingleCopy: (program: ProgramTemplate, offset: number, clientId: string, date: string,
    mode: SingleWorkoutMode, expected: Workout | null, edited?: Workout) => Promise<SingleWorkoutReceipt>;
  onUndoSingleCopy: (receipt: SingleWorkoutReceipt) => Promise<void>;
};

const field = 'block w-full min-w-0 min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-base';
const action = 'pf-program-secondary min-h-[44px]';
export function CopyWorkoutSheet({ program, offset, clients, initialClient, onPreviewSingleCopy, onPostSingleCopy, onUndoSingleCopy, onClose }:
  SingleCopyActions & { program: ProgramTemplate; offset: number; clients: ClientProfile[]; initialClient?: string; onClose: () => void }) {
  const source = program.days.find(day => day.offset === offset);
  const [clientId, setClientId] = useState(initialClient && clients.some(c => c.id === initialClient) ? initialClient : '');
  const [query, setQuery] = useState('');
  const [date, setDate] = useState(todayISO);
  const [expected, setExpected] = useState<Workout | null>();
  const [mode, setMode] = useState<SingleWorkoutMode>();
  const [edit, setEdit] = useState(false);
  const [draft, setDraft] = useState<Workout | undefined>(() => source ? cloneWorkout(source.workout, todayISO()) : undefined);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [receipt, setReceipt] = useState<SingleWorkoutReceipt>();
  const [undone, setUndone] = useState(false);
  const preview = useRef(onPreviewSingleCopy);
  preview.current = onPreviewSingleCopy;
  useEffect(() => {
    let active = true;
    setExpected(undefined); setMode(undefined); setError('');
    if (clientId && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      void preview.current(clientId, date).then(workout => {
        if (!active) return;
        setExpected(workout); if (!workout) setMode('new');
      }).catch((issue: unknown) => { if (active) setError(issue instanceof Error ? issue.message : 'Calendar could not load.'); });
    }
    return () => { active = false; };
  }, [clientId, date]);
  if (!draft || !source) return null;
  const patch = (id: string, value: Partial<WorkoutBlock>) => setDraft(previous => previous &&
    ({ ...previous, blocks: previous.blocks.map(block => block.id === id ? { ...block, ...value } : block) }));
  const valid = draft.blocks.length > 0 && draft.blocks.every(block => Number.isSafeInteger(block.sets) && block.sets >= 0 &&
    block.sets <= 100 && Number.isFinite(block.loadKg) && block.loadKg >= 0 && Number.isSafeInteger(block.restSec) && block.restSec >= 0);
  const protectedDay = expected != null && !canAddWorkoutSession(expected);
  const post = async () => {
    if (inFlight.current || !mode || expected === undefined || !valid || protectedDay) return;
    inFlight.current = true; setBusy(true); setError('');
    try { setReceipt(await onPostSingleCopy(program, offset, clientId, date, mode, expected, edit ? draft : undefined)); }
    catch (issue) { setError(issue instanceof Error ? issue.message : 'Posting failed.'); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const undo = async () => {
    if (!receipt || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError('');
    try { await onUndoSingleCopy(receipt); setUndone(true); }
    catch (issue) { setError(issue instanceof Error ? issue.message : 'Undo failed.'); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4">
    <section role="dialog" aria-modal="true" aria-label="Copy workout" className="w-full max-w-2xl max-h-[90dvh] overflow-y-auto bg-white p-4 sm:p-6 rounded-t-3xl sm:rounded-2xl space-y-4">
      <header className="flex flex-wrap justify-between gap-2"><h2 className="font-bold text-lg">Copy workout</h2><button className={action} disabled={busy} onClick={onClose}>Close</button></header>
      <div className="break-words"><h3 className="font-semibold">{source.workout.title || 'Workout'}</h3>
        <p className="text-sm text-gray-600">From {program.name} · Wk {1+Math.floor(offset/7)}, Day {1+offset%7}</p></div>
      {receipt ? <div role="status" className="rounded-xl bg-green-50 p-4">{undone ? 'Workout copy undone.' : 'Workout posted to the client calendar.'}
        {!undone && <button className={action+' ml-2'} disabled={busy} onClick={() => void undo()}>Undo</button>}</div> :
        <fieldset disabled={busy} className="space-y-3">
          <label className="block">Search clients<input className={field} value={query} onChange={e => setQuery(e.target.value)} /></label>
          <label className="block">Client<select className={field} value={clientId} onChange={e => setClientId(e.target.value)}>
            <option value="">Choose a client</option>{clients.filter(c => c.name.toLowerCase().includes(query.trim().toLowerCase()) || c.id === clientId).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label className="block">Date<input className={field} type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
          {clientId && expected === undefined && !error && <p role="status">Checking calendar…</p>}
          {expected && <div className="border rounded-xl p-3 space-y-2">
            <p className="font-semibold">Existing workout: {expected.title || 'Workout'}</p>
            <p>{expected.blocks.map(block => block.name).join(', ') || 'No exercises'}</p>
            {protectedDay ? <p role="note">Recorded results are protected. Choose another date.</p> : <>
              <label className="flex items-center min-h-[44px] gap-2"><input type="radio" name="copy-conflict" checked={mode === 'replace'} onChange={() => setMode('replace')}/>Replace it</label>
              <label className="flex items-center min-h-[44px] gap-2"><input type="radio" name="copy-conflict" checked={mode === 'add'} onChange={() => setMode('add')}/>Add as 2nd workout</label>
              <p className="text-xs text-gray-600">The second workout is a separate exercise section on the same daily calendar record.</p></>}
          </div>}
          <label className="flex items-center min-h-[44px] gap-2"><input type="checkbox" checked={edit} onChange={e => { setEdit(e.target.checked); if (!e.target.checked && source) setDraft(cloneWorkout(source.workout, todayISO())); }}/>Open editor to adjust before posting</label>
          <ul className="space-y-2" aria-label="Workout exercises">{draft.blocks.map(block => <li key={block.id} className="border rounded-xl p-3 min-w-0">
            <strong>{block.name}</strong>{edit ? <div className="grid grid-cols-2 gap-2">
              <label>Sets<input className={field} type="number" min="0" max="100" value={Number.isFinite(block.sets) ? block.sets : ''} onChange={e => patch(block.id,{sets:e.target.value === '' ? NaN : Number(e.target.value)})}/></label>
              <label>Reps / time<input className={field} value={block.reps} onChange={e => patch(block.id,{reps:e.target.value})}/></label>
              <label>Load<WeightInput className={field} kg={block.loadKg} onChangeKg={kg => patch(block.id,{loadKg:kg ?? 0})}/></label>
              <label>Rest (seconds)<input className={field} type="number" min="0" value={Number.isFinite(block.restSec) ? block.restSec : ''} onChange={e => patch(block.id,{restSec:e.target.value === '' ? NaN : Number(e.target.value)})}/></label>
              <label className="col-span-2">Notes<textarea className={field} value={block.notes} onChange={e => patch(block.id,{notes:e.target.value})}/></label>
            </div> : <p className="text-sm">{block.sets} × {block.reps} · {formatWeight(block.loadKg)} · Rest {block.restSec}s{block.notes ? ` · ${block.notes}` : ''}</p>}</li>)}</ul>
          <button type="button" className="pf-program-primary min-h-[44px]" disabled={!clientId || !date || !mode || expected === undefined || protectedDay || !valid || busy} onClick={() => void post()}>{busy ? 'Posting…' : 'Post'}</button>
        </fieldset>}
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </section>
  </div>;
}
