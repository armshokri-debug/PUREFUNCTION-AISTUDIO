import { trainingContextText } from '../../lib/trainingContextText';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { assignTrainerProgram, saveTrainerProgram, useTrainerPrograms, useTrainingContext } from '../../cloud/trainerPrograms';
import { useSession } from '../../cloud/Session';
import { useExerciseLibrary } from '../../state/ExerciseLibrary';
import { createProgramTemplate } from '../../lib/programTemplates';
import { emptyTrainingContext, previewProgramAssignment, programNumber, validateTrainingPlan,
  type AssignmentIntent, type AssignmentPreview, type AssignmentSelection, type ProgramDetails, type ProgramLibraryRow, type TrainerProgram } from '../../lib/trainerPrograms';
import { newId, todayISO } from '../../lib/workouts';
import { formatWeight } from '../../lib/units';
import type { ClientProfile } from '../../types';
import { ProgramTemplateEditor } from './ProgramTemplateEditor';
import { CopyWorkoutSheet, type SingleCopyActions } from './CopyWorkoutSheet';
import { AssignmentAssistantPanel } from './AssignmentAssistantPanel';
import { assignmentWeekdays as weekdays } from '../../lib/assignmentIntent';

const field = 'w-full min-w-0 min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-sm';
const action = 'pf-program-secondary min-h-[44px]';
const primary = 'pf-program-primary min-h-[44px]';
const card = 'rounded-2xl border border-gray-100 bg-white p-4 min-w-0 space-y-3';
const category = (row: ProgramLibraryRow) => row.data.library?.category || 'Uncategorized';
const designer = (row: ProgramLibraryRow) => row.designer ?? (row.ownerId ? 'Designer name unavailable' : 'Unassigned Designer');
const isReady = (row: ProgramLibraryRow) => row.data.library?.status !== 'draft';
const suggestions = ['Core Stability', 'Home Training', 'Shoulder Pain', 'Volleyball Jump Training'];
const message = (error: unknown) => error instanceof Error ? error.message : 'Action could not be completed.';

function defaultDetails(program?: TrainerProgram): ProgramDetails {
  const weeks = program ? Math.max(1, ...program.days.map(d => Math.floor(d.offset/7)+1)) : 1;
  const sessions = program ? Math.max(1, ...program.days.map(d => program.days.filter(s => Math.floor(s.offset/7) === Math.floor(d.offset/7)).length)) : 3;
  return { status: program ? 'ready' : 'draft', category: program ? 'Uncategorized' : '', goal: '', duration: { value: weeks, unit: 'weeks' }, sessionsPerWeek: sessions };
}

function ClientAssignment({ row, clients, initialClient, intent, onFlush, onAssigned, onClose, onBusyChange }: {
  row: ProgramLibraryRow; clients: ClientProfile[]; initialClient?: string; intent?: AssignmentIntent; onFlush?: () => Promise<boolean>;
  onAssigned?: () => void; onClose: () => void; onBusyChange: (busy: boolean) => void;
}) {
  const details = row.data.library ?? defaultDetails(row.data);
  const [clientId, setClientId] = useState(initialClient ?? '');
  const [selection, setSelection] = useState<AssignmentSelection>({
    start: intent?.invalidStart ? '' : (intent?.schedule.start ?? todayISO()),
    weekdays: intent?.chooseDays ? [] : (intent?.schedule.weekdays ?? weekdays.map((_, i) => i).slice(0, details.sessionsPerWeek)),
    duration: intent?.invalidDuration ? { value: 0, unit: details.duration.unit } : (intent?.schedule.duration ?? details.duration),
  });
  const section = useRef<HTMLElement>(null);
  useEffect(() => { if (intent) section.current?.focus(); }, [intent]);
  const [acceptFrequency, setAcceptFrequency] = useState(false);
  const frequencyMismatch = !!intent?.frequency && intent.frequency !== selection.weekdays.length;
  const [preview, setPreview] = useState<AssignmentPreview[]>();
  const [request, setRequest] = useState<{ id: string; contextVersion: number }>();
  const sending = useRef(false);
  const [keepOccupied, setKeepOccupied] = useState(false);
  const [reviewedKey, setReviewedKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<string>();
  const [error, setError] = useState('');
  const { data: context, version: contextVersion, error: contextError } = useTrainingContext(clientId);
  const { getExercise } = useExerciseLibrary();
  const client = clients.find(c => c.id === clientId);
  const findings = preview && context ? validateTrainingPlan(preview.filter(p => !p.conflict).map(p => p.workout), {
    ...context,
    goals: [...context.goals, ...(client?.goals ?? []).map(g => ({ label: g.label, patterns: [] }))],
  }, getExercise, { workouts: client?.workouts, before: selection.start }) : [];
  const findingKey = JSON.stringify({ findings, context });
  const change = (next: AssignmentSelection) => {
    setSelection(next); setPreview(undefined); setKeepOccupied(false); setReviewedKey(''); setAcceptFrequency(false); setError('');
  };
  const showPreview = () => {
    setPreview(undefined); setError(''); setKeepOccupied(false); setReviewedKey('');
    try {
      if (!client || !context || contextError) throw Error('Choose a client and wait for goals and limitations.');
      setPreview(previewProgramAssignment(row.data, selection, new Set(client.workouts?.map(w => w.date))));
      setRequest({ id: crypto.randomUUID(), contextVersion: contextVersion ?? 0 });
    } catch (e) { setError(message(e)); }
  };
  const confirm = async () => {
    if (!preview || !request || !context || contextError || sending.current || receipt || (frequencyMismatch && !acceptFrequency)) return;
    if (findings.length && reviewedKey !== findingKey) return;
    const conflicts = preview.filter(p => p.conflict).map(p => p.date);
    if (conflicts.length && !keepOccupied) return;
    if ((contextVersion ?? 0) !== request.contextVersion) {
      setError('Client goals or limitations changed. Preview again.');
      return;
    }
    sending.current = true;
    setError(''); setBusy(true); onBusyChange(true);
    try {
      if (onFlush && !(await onFlush())) throw Error('Save pending client changes before assigning.');
      const result = await assignTrainerProgram(row, clientId, selection, preview.map(p => p.date), conflicts, request.id, request.contextVersion);
      setReceipt(`${result.assigned} workouts scheduled. ${result.skipped} occupied dates kept.`);
      onAssigned?.();
    } catch (e) { setError(message(e)); }
    finally { sending.current = false; setBusy(false); onBusyChange(false); }
  };

  return <section ref={section} tabIndex={-1} className={card} aria-label="Assign to client">
    <div className="flex flex-wrap justify-between gap-2"><h2 className="font-bold">Assign to Client · {programNumber(row.number)} · {row.data.name}</h2>
      <button type="button" className={action} disabled={busy} onClick={onClose}>Close assignment</button></div>
    <fieldset disabled={busy || !!receipt} className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <label>Client<select aria-label="Client" className={field} value={clientId} onChange={e => { setClientId(e.target.value); change(selection); }}>
          <option value="">Select client</option>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select></label>
        <label>Start date<input className={field} type="date" value={selection.start} onChange={e => change({ ...selection, start: e.target.value })} /></label>
        <label>Duration<input className={field} type="number" min="1" value={selection.duration.value || ''} onChange={e => change({ ...selection, duration: { ...selection.duration, value: Number(e.target.value) } })}/></label>
        <label>Duration unit<select className={field} value={selection.duration.unit} onChange={e => change({ ...selection, duration: { ...selection.duration, unit: e.target.value === 'months' ? 'months' : 'weeks' } })}>
          <option value="weeks">Fixed weeks</option><option value="months">Calendar months</option>
        </select></label>
      </div>
      <fieldset>
        <legend className="font-semibold text-sm">Training days · {selection.weekdays.length} sessions per week</legend>
        <div className="flex flex-wrap gap-2">{weekdays.map((day,i) => <label key={day} className="flex items-center min-h-[44px] px-2 gap-2">
          <input type="checkbox" checked={selection.weekdays.includes(i)} onChange={e => change({ ...selection, weekdays: e.target.checked ? [...selection.weekdays,i].sort() : selection.weekdays.filter(d => d!==i) })}/>{day}
        </label>)}</div>
      </fieldset>
      {frequencyMismatch && <label className="flex min-h-[44px] gap-2 items-center">
        <input type="checkbox" checked={acceptFrequency} onChange={e => {
          setAcceptFrequency(e.target.checked);
          setPreview(undefined);
        }}/> Use {selection.weekdays.length} days instead of the requested {intent?.frequency} sessions per week
      </label>}
      {clientId && <div className="rounded-xl bg-[#F7F8FA] p-3 text-sm">
        <strong>Client goals &amp; limitations</strong>
        {contextError ? <p role="alert">{contextError}</p> : context ? <><p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{[...(client?.goals?.map(g => g.label) ?? []),
            trainingContextText(context, 'goals')].filter(Boolean).join('\n\n') || 'No recorded goals'}</p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{trainingContextText(context, 'limitations') || 'No recorded limitations'}</p></> : <p>Loading client context…</p>}
      </div>}
      <button type="button" className={action} disabled={!client || !context || !!contextError || !selection.weekdays.length || (frequencyMismatch && !acceptFrequency)} onClick={showPreview}>Preview assignment</button>
      {preview && <>
        <ol className="divide-y rounded-xl border border-gray-100" aria-label="Scheduled workouts">
          {preview.map(p => <li key={p.date} className="p-2 text-sm"><time>{p.date}</time> · {p.workout.title || 'Workout'}
            {p.conflict && <strong className="text-amber-800"> · Occupied</strong>}</li>)}
        </ol>
        {preview.some(p => p.conflict) && <label className="flex min-h-[44px] gap-2 items-center"><input type="checkbox" checked={keepOccupied} onChange={e => setKeepOccupied(e.target.checked)}/>
          Keep existing workouts and skip these occupied dates</label>}
        {!!findings.length && <div className="bg-amber-50 rounded-xl p-3 text-sm">
          <ul>{findings.map((f,i) => <li key={i}>{f.kind === 'rule' ? 'Rule match' : 'Suggestion'} · {f.message}</li>)}</ul>
          <label className="flex min-h-[44px] gap-2 items-center"><input type="checkbox" checked={reviewedKey === findingKey} onChange={e => setReviewedKey(e.target.checked ? findingKey : '')}/> I reviewed the findings</label>
        </div>}
        <button type="button" className={primary} onClick={() => void confirm()} disabled={busy || !preview.some(p => !p.conflict) ||
          (preview.some(p => p.conflict) && !keepOccupied) || (!!findings.length && reviewedKey !== findingKey)}>
          {busy ? 'Assigning…' : 'Confirm assignment'}
        </button>
      </>}
    </fieldset>
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {receipt && <p role="status">{receipt}</p>}
  </section>;
}

// One key per editor, so separate tabs cannot overwrite one another.
function pendingPrograms(prefix: string) {
  const found: { key: string; raw: string; template: TrainerProgram; revision: number | null }[] = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const entry = JSON.parse(raw);
        if (!Number.isFinite(entry?.at) || entry.at > Date.now()) continue;
        if (typeof entry.template?.id === 'string' && typeof entry.template.name === 'string' &&
            entry.template.library?.duration && Array.isArray(entry.template.days) &&
            (entry.revision === null || Number.isSafeInteger(entry.revision)))
          found.push({ ...entry, key, raw });
      } catch { /* Leave unreadable entries intact. */ }
    }
  } catch { /* The editor warns if storage is unavailable. */ }
  return found;
}

export function TrainerProgramLibrary(props: Parameters<typeof ScopedProgramLibrary>[0]) {
  const { profile } = useSession();
  return <ScopedProgramLibrary key={JSON.stringify([profile?.id, props.client?.id])} {...props} />;
}

function ScopedProgramLibrary({ clients, client, onFlush, onAssigned, fallback, footer, assignmentOnly = false,
  onPreviewSingleCopy, onPostSingleCopy, onUndoSingleCopy }: {
  clients: ClientProfile[]; client?: ClientProfile; onFlush?: () => Promise<boolean>;
  onAssigned?: () => void; fallback?: ReactNode; footer?: ReactNode; assignmentOnly?: boolean;
} & Partial<SingleCopyActions>) {
  const { rows, state, refresh } = useTrainerPrograms();
  const { profile } = useSession();
  const { data: context, error: contextError, available: contextAvailable } = useTrainingContext(client?.id ?? '');
  const [search, setSearch] = useState('');
  const [trainer, setTrainer] = useState('');
  const [categoryFilter, setCategory] = useState('');
  const [myPrograms, setMyPrograms] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all'|'draft'|'ready'>('all');
  const [selected, setSelected] = useState('');
  const [assigning, setAssigning] = useState(false);
  const [copyDay, setCopyDay] = useState<{ program: TrainerProgram; offset: number }>();
  const [assignmentBusy, setAssignmentBusy] = useState(false);
  const assignmentLock = useRef(false);
  const updateAssignmentLock = (locked: boolean) => {
    assignmentLock.current = locked;
    setAssignmentBusy(locked);
  };
  const [assisted, setAssisted] = useState<{ programId: string; clientId: string; intent: AssignmentIntent; key: string }>();
  const readyPrograms = rows.filter(isReady);
  const activeClients = clients.filter(person => !person.archived);
  const [editing, setEditing] = useState<{ template: TrainerProgram; row?: ProgramLibraryRow }>();
  const scope = 'pf.program.v1.' + JSON.stringify([profile?.id, client?.id]) + ':';
  const draftKey = useRef('');
  const original = useRef<{ key: string; raw: string } | undefined>(undefined);
  const [storageError, setStorageError] = useState(false);
  const [localSaved, setLocalSaved] = useState(false);
  const revision = editing?.row?.revision ?? null;
  const protectDraft = useCallback((template: TrainerProgram) => {
    if (!profile?.id) return false;
    try {
      if (!draftKey.current.startsWith(scope)) draftKey.current = scope + crypto.randomUUID();
      localStorage.setItem(draftKey.current, JSON.stringify({ template, revision, at: Date.now() }));
      setStorageError(false); setLocalSaved(true); return true;
    } catch { setStorageError(true); setLocalSaved(false); return false; }
  }, [scope, revision, profile?.id]);
  const finish = () => {
    try {
      if (draftKey.current.startsWith(scope)) localStorage.removeItem(draftKey.current);
      const source = original.current;
      if (source && localStorage.getItem(source.key) === source.raw) localStorage.removeItem(source.key);
    }
    catch { /* A retained copy is safer than a lost draft. */ }
    draftKey.current = '';
    original.current = undefined;
    setStorageError(false); setLocalSaved(false);
    setEditing(undefined);
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (state === 'legacy') return <>{fallback}</>;
  if (state === 'loading') return <p role="status">Loading programs…</p>;
  if (state === 'error') return <div className={card}><p role="alert">Program Library could not load.</p><button className={action} onClick={refresh}>Retry</button></div>;
  const ownerKey = (row: ProgramLibraryRow) => row.ownerId ?? '';
  const pool = assignmentOnly ? rows.filter(isReady) : rows;
  const trainers = [...new Map(pool.map(row => [ownerKey(row), designer(row)]))];
  const categories = [...new Set([...suggestions, ...pool.map(category)])].sort();
  const query = search.trim().toLowerCase();
  const visible = pool.filter(row => (assignmentOnly || statusFilter === 'all' || (statusFilter === 'ready' ? isReady(row) : !isReady(row))) && (!myPrograms || row.editable) && (!trainer || trainer === ownerKey(row) || (trainer === 'unknown' && !ownerKey(row))) &&
    (!categoryFilter || categoryFilter === category(row)) && (!query || row.data.name.toLowerCase().includes(query) || programNumber(row.number).toLowerCase() === query));
  const groups = new Map<string,ProgramLibraryRow[]>();
  for (const row of visible) {
    const key = ownerKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const current = visible.find(row => row.data.id === selected);
  const assistedProgram = readyPrograms.find(row => row.data.id === assisted?.programId);
  const clearAssisted = () => { if (!assignmentLock.current) setAssisted(undefined); };

  const startNew = () => {
    setEditing({ template: { id: newId('template'), name: '', scope: 'program', createdAt: new Date().toISOString(), days: [], library: defaultDetails() } });
    setError(null); setAssigning(false); clearAssisted();
  };
  const save = async (template: TrainerProgram) => {
    if (!editing || saving) return;
    setSaving(true); setError(null);
    try {
      if (client && (!context || contextError || !contextAvailable)) throw Error('Client goals and limitations must load before saving.');
      await saveTrainerProgram(template, editing.row?.revision ?? null);
      setSelected(template.id); finish(); setSearch(''); refresh();
    } catch (e) { setError(message(e)); }
    finally { setSaving(false); }
  };

  if (editing) return <div className={card}>
    {!editing.row && client && !editing.template.days.length && <button type="button" className={action} disabled={saving} onClick={() => {
      if (draftKey.current || original.current) {
        if (!window.confirm('Keep this draft for later and start from the calendar?')) return;
        draftKey.current = '';
        original.current = undefined;
      }
      try {
        const template = createProgramTemplate(client,'Client calendar','program',todayISO());
        setEditing({ template: { ...template, library: { ...defaultDetails(template), category: '', status: 'draft' } } }); setError(null);
      } catch (e) { setError(message(e)); }
    }}>Start from this client’s calendar</button>}
    {contextError && <p role="alert">{contextError}</p>}
    {storageError && <p role="alert">Local draft unavailable. Keep this page open until saved.</p>}
    {!storageError && localSaved && <p role="status" className="text-sm text-green-700">All changes saved on this device. Save as draft to sync to your account.</p>}
    <ProgramTemplateEditor onDraft={protectDraft} key={editing.template.id} snapshot={editing.template} saving={saving} error={error} onSave={save}
      onLeave={template => { if (!protectDraft(template)) return; draftKey.current = ''; original.current = undefined; setLocalSaved(false); setEditing(undefined); }}
      onCancel={() => {
        if (original.current && !draftKey.current && !window.confirm('Discard the recovered draft?')) return;
        finish();
      }} details={{ designer: editing.row ? designer(editing.row) : (profile?.displayName || 'Signed-in trainer'),
        number: editing.row ? programNumber(editing.row.number) : undefined,
        context: context && client ? { ...context, goals: [...context.goals, ...(client.goals ?? []).map(g => ({ label: g.label, patterns: [] }))] } : context, clientWorkouts: client?.workouts, categories }} />
  </div>;

  return <div className="space-y-3">
    <section className={card} aria-label="Trainer Program Library">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-bold">{assignmentOnly ? 'Assign to Client' : 'Trainer Program Library'}</h2>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={action} disabled={assignmentBusy} onClick={refresh}>Refresh programs</button>
          {!assignmentOnly && <button type="button" className={primary} disabled={assignmentBusy} onClick={startNew}><Plus size={16}/> New Program</button>}
        </div>
      </header>
      {!assignmentOnly && <div className="flex flex-wrap gap-2" aria-label="Program status filters">{(['all','draft','ready'] as const).map(status => <button key={status} type="button" className={action} aria-pressed={statusFilter===status} disabled={assignmentBusy} onClick={() => { setStatusFilter(status); setAssigning(false); }}>{status==='all'?'All':status==='draft'?'Drafts':'Published'}</button>)}</div>}
      {!assignmentOnly && statusFilter !== 'ready' && profile?.id && pendingPrograms(scope).map(({ key, raw, template, revision: base }) => {
        const row = rows.find(r => r.data.id === template.id && r.editable && r.revision === base);
        const copy = !row && (base !== null || rows.some(r => r.data.id === template.id));
        return <button key={key} type="button" className={action} disabled={assignmentBusy} onClick={() => {
          // Never edit a recovered journal in place. Two tabs may have opened it.
          original.current = { key, raw };
          setError(null);
          setEditing({ row, template: copy ? { ...template, id: newId('template'),
            library: { ...template.library!, status: 'draft' } } : template });
        }}>Recover draft{copy ? ' as a new program' : ''} · {template.name || 'Untitled'}</button>;
      })}
      <div className="grid gap-2 sm:grid-cols-3">
        <label>Find by name or number<input className={field} disabled={assignmentBusy} value={search} onChange={e => { setSearch(e.target.value); setAssigning(false); }} placeholder="PF-024 or program name" /></label>
        <label>Trainer<select className={field} disabled={assignmentBusy} value={trainer} onChange={e => { setTrainer(e.target.value); setAssigning(false); }}><option value="">All trainers</option>{trainers.map(([id,name]) => <option key={id} value={id || 'unknown'}>{name}</option>)}</select></label>
        <label>Category<select className={field} disabled={assignmentBusy} value={categoryFilter} onChange={e => { setCategory(e.target.value); setAssigning(false); }}><option value="">All categories</option>{categories.map(c => <option key={c}>{c}</option>)}</select></label>
      </div>
      {!assignmentOnly && <button type="button" className={action} disabled={assignmentBusy} aria-pressed={myPrograms} onClick={() => { setMyPrograms(!myPrograms); setAssigning(false); }}>My Programs</button>}
      {query && visible.length > 1 && <p role="status">Multiple matches. Select the exact program number.</p>}
      {!visible.length && <p>No matching programs.</p>}
      {[...groups.entries()].map(([owner, items]) => <details key={owner} open={!query || visible.length > 0} className="rounded-xl border border-gray-100">
        <summary className="font-semibold min-h-[44px] px-3 py-3 cursor-pointer">{designer(items[0])} · {items.length}</summary>
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] bg-[#F7F8FA] px-3 py-2 text-xs font-bold"><span>Category</span><span>Program Name</span></div>
        {items.map(row => <button type="button" key={row.data.id} aria-pressed={selected === row.data.id} disabled={assignmentBusy}
          className="w-full grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] min-h-[44px] text-left px-3 py-2 gap-2 border-t border-gray-100 break-words hover:bg-gray-50"
          onClick={() => { setSelected(row.data.id); setAssigning(assignmentOnly); clearAssisted(); }}>
          <span>{category(row)}</span><span><strong>{programNumber(row.number)} · {row.data.name}</strong><span className="block text-xs">{isReady(row) ? 'Published' : 'Draft · '+new Set(row.data.days.filter(day => day.workout.blocks.length > 0).map(day => Math.floor(day.offset/7))).size+' of '+(row.data.library?.duration.unit==='weeks' ? row.data.library.duration.value : Math.max(1,...row.data.days.map(day => 1+Math.floor(day.offset/7))))+' weeks built'}</span></span>
        </button>)}
      </details>)}
    </section>
    {current && !assignmentOnly && <section className={card} aria-label="Program details">
      <h3 className="font-bold break-words">{programNumber(current.number)} · {current.data.name}</h3>
      <p>{designer(current)} · Revision {current.revision}</p>
      <p>{current.data.library?.goal || 'Goal not recorded'}</p>
      <p>{(current.data.library ?? defaultDetails(current.data)).duration.value} {(current.data.library ?? defaultDetails(current.data)).duration.unit} · {(current.data.library ?? defaultDetails(current.data)).sessionsPerWeek} sessions per week</p>
      {!current.editable && <p className="text-sm text-gray-600">Read-only program review{isReady(current) ? '' : ' · Saved draft'}</p>}
      <ol className="space-y-2 text-sm">{[...current.data.days].sort((a,b) => a.offset-b.offset).map(day => <li key={day.offset} className="rounded-xl border border-gray-100 p-3 break-words">
        <p className="font-semibold">Week {1+Math.floor(day.offset/7)} · Day {1+day.offset%7} · {day.workout.title || 'Workout'}</p>
        {onPreviewSingleCopy && onPostSingleCopy && onUndoSingleCopy && (isReady(current) || current.editable) && activeClients.length > 0 && <button type="button" className={action} disabled={assignmentBusy} onClick={() => setCopyDay({ program: current.data, offset: day.offset })}>Copy</button>}
        {day.workout.focus && <p>{day.workout.focus}</p>}
        {day.workout.coachNotes && <p className="whitespace-pre-wrap">{day.workout.coachNotes}</p>}
        <ul className="space-y-1 mt-2">{(Array.isArray(day.workout.blocks) ? day.workout.blocks : []).map((block, index) => <li key={block.id || index}>
          <span className="font-medium">{block.name || 'Unnamed exercise'}</span>
          {Number.isFinite(block.sets) && <span> · {block.sets} × {block.reps}</span>}
          {Number.isFinite(block.loadKg) && <span> · {formatWeight(block.loadKg)}</span>}
          {Number.isFinite(block.restSec) && <span> · Rest {block.restSec}s</span>}
          {block.notes && <p className="whitespace-pre-wrap text-gray-600">{block.notes}</p>}
        </li>)}</ul>
      </li>)}</ol>
      <div className="flex flex-wrap gap-2">
        {current.editable && <button type="button" className={action} disabled={assignmentBusy} onClick={() => { setEditing({ row: current, template: { ...current.data, library: current.data.library ?? defaultDetails(current.data) } }); setError(null); }}>{isReady(current) ? 'Edit program' : 'Continue editing'}</button>}
        {isReady(current) && clients.length > 0 && <button type="button" className={primary} disabled={assignmentBusy} onClick={() => { clearAssisted(); setAssigning(true); }}>Assign to Client</button>}
      </div>
    </section>}
    {readyPrograms.length > 0 && activeClients.length > 0 && <AssignmentAssistantPanel programs={readyPrograms}
      clients={activeClients} initialClient={client?.id} disabled={assignmentBusy} onInvalidate={clearAssisted} onReview={(programId, clientId, intent) => {
        if (assignmentLock.current) return;
        setAssigning(false);
        setAssisted({ programId, clientId, intent, key: newId('intent') });
      }} />}
    {assistedProgram && assisted && <ClientAssignment key={assisted.key}
      row={assistedProgram} clients={activeClients} initialClient={assisted.clientId} intent={assisted.intent}
      onClose={clearAssisted} onBusyChange={updateAssignmentLock} onAssigned={onAssigned} onFlush={onFlush} />}
    {current && isReady(current) && assigning && !assisted && <ClientAssignment key={current.data.id} row={current} clients={clients} initialClient={client?.id}
      onClose={() => setAssigning(false)} onBusyChange={updateAssignmentLock} onAssigned={onAssigned} onFlush={onFlush} />}
    {copyDay && onPreviewSingleCopy && onPostSingleCopy && onUndoSingleCopy && <CopyWorkoutSheet
      program={copyDay.program} offset={copyDay.offset} clients={activeClients} initialClient={client?.id}
      onPreviewSingleCopy={onPreviewSingleCopy} onPostSingleCopy={onPostSingleCopy} onUndoSingleCopy={onUndoSingleCopy}
      onClose={() => setCopyDay(undefined)} />}
    {footer}
  </div>;
}
