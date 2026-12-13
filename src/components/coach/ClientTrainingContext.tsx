import { useEffect, useRef, useState } from 'react';
import { browserLockRequest, holdDraftLock } from '../../cloud/draftRecovery';
import { canonicalJson } from '../../cloud/independentRebase';
import { useSession } from '../../cloud/Session';
import { forgetTrainingContextDraft, readTrainingContextDrafts, trainingContextDraftKey, writeTrainingContextDraft,
  type SavedTrainingContextDraft, type TrainingContextDraft } from '../../cloud/trainingContextDraft';
import { useTrainingContext } from '../../cloud/trainerPrograms';
import { editTrainingContext, trainingContextFits, trainingContextText, type TrainingContextField } from '../../lib/trainingContextText';
import type { TrainingContext } from '../../lib/trainerPrograms';

const fields = [{ field: 'goals', label: 'Goals' }, { field: 'limitations', label: 'Limitations' }] as const;
const button = 'pf-program-secondary min-h-[44px]';
const textArea = 'block w-full min-w-0 rounded-xl border border-gray-200 px-3 py-2 text-base resize-y';
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const sections = ({ goals, goalsText, limitations, limitationsText }: TrainingContext) =>
  ({ goals: { goals, goalsText }, limitations: { limitations, limitationsText } });

export function ClientTrainingContext({ clientId, readOnly }: { clientId: string; readOnly?: boolean }) {
  const { profile, status } = useSession();
  const actor = profile?.id ?? (status === 'local' ? 'demo' : undefined);
  if (!actor) return null;
  return <TrainingContextEditor key={JSON.stringify([actor, clientId, readOnly])} actor={actor} clientId={clientId}
    readOnly={readOnly || profile?.role === 'client'} />;
}

function TrainingContextEditor({ actor, clientId, readOnly }: { actor: string; clientId: string; readOnly: boolean }) {
  const { data, version, error, available, canEdit, refresh, save } = useTrainingContext(clientId);
  const [draft, setDraft] = useState<TrainingContextDraft>();
  const [recoverable, setRecoverable] = useState(() => readOnly ? [] : readTrainingContextDrafts(actor, clientId));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [saveState, setSaveState] = useState<'automatic' | 'failed' | 'review'>('automatic');
  const [online, setOnline] = useState(() => navigator.onLine);
  const [localWarning, setLocalWarning] = useState(false);
  const [slot] = useState(() => {
    try { return readOnly ? undefined : trainingContextDraftKey(actor, clientId); } catch { return undefined; }
  });
  const saved = useRef<SavedTrainingContextDraft>(undefined);
  const saving = useRef(false);
  const restoring = useRef(false);
  const value = draft?.data ?? data;
  const conflict = !!draft && !!data && version !== undefined && draft.version !== version && !equal(draft.data, data);
  const combined = conflict && draft && data ? (() => {
    const original = sections(draft.base), local = sections(draft.data), latest = sections(data);
    const mergeField = <T,>(base: T, change: T, remote: T) => {
      if (equal(base, change) || equal(change, remote)) return { value: remote, conflict: false };
      return { value: change, conflict: !equal(base, remote) };
    };
    const goals = mergeField(original.goals, local.goals, latest.goals);
    const limits = mergeField(original.limitations, local.limitations, latest.limitations);
    return { independent: !goals.conflict && !limits.conflict, value: { ...goals.value, ...limits.value } };
  })() : undefined;
  const valid = !draft || trainingContextFits(draft.data);

  useEffect(() => {
    const connectionRestored = () => {
      setOnline(true);
      setSaveState(state => state === 'failed' ? 'automatic' : state);
      refresh();
    };
    const connectionLost = () => setOnline(false);
    window.addEventListener('online', connectionRestored);
    window.addEventListener('offline', connectionLost);
    return () => {
      window.removeEventListener('online', connectionRestored);
      window.removeEventListener('offline', connectionLost);
    };
  }, [refresh]);

  useEffect(() => {
    const request = browserLockRequest();
    if (!request || !slot) return;
    let closed = false;
    let unlock: (() => Promise<void>) | null = null;
    void holdDraftLock(request, slot, true).then(release => {
      if (closed) void release?.();
      else unlock = release;
    });
    return () => { closed = true; void unlock?.(); };
  }, [slot]);

  function keep(next: TrainingContextDraft) {
    setDraft(next);
    setStatus('');
    setSaveState(state => state === 'review' ? state : 'automatic');
    const persisted = slot ? writeTrainingContextDraft(slot, next) : undefined;
    if (persisted) saved.current = persisted;
    setLocalWarning(!persisted);
    return !!persisted;
  }

  async function restore(entry: SavedTrainingContextDraft) {
    if (restoring.current || draft) return;
    restoring.current = true;
    let release: (() => Promise<void>) | null = null;
    try {
      const request = browserLockRequest();
      release = request ? await holdDraftLock(request, entry.key) : null;
      if (request && !release) { setStatus('This draft is open in another tab.'); return; }
      const current = readTrainingContextDrafts(actor, clientId).find(candidate => candidate.key === entry.key);
      if (!current) { setRecoverable(readTrainingContextDrafts(actor, clientId)); return; }
      const persisted = keep(current.draft);
      if (persisted && release) forgetTrainingContextDraft(current);
      setSaveState('review');
      setStatus('Review the recovered draft, then save.');
    } finally {
      await release?.();
      restoring.current = false;
    }
  }

  function clear() {
    if (saved.current) forgetTrainingContextDraft(saved.current);
    saved.current = undefined;
    setRecoverable(readTrainingContextDrafts(actor, clientId));
    setDraft(undefined);
    setLocalWarning(false);
    setSaveState('automatic');
  }

  function edit(field: TrainingContextField, text: string) {
    if (!data || version === undefined) return;
    const incoming = draft ?? { base: data, version, data };
    // Compare against the acknowledged metadata on every keystroke, so undo
    // can restore the original term, movement tags, and limitation type.
    const changed = editTrainingContext(incoming.base, field, text);
    const next = field === 'goals' ?
      { ...incoming.data, goals: changed.goals, goalsText: changed.goalsText } :
      { ...incoming.data, limitations: changed.limitations, limitationsText: changed.limitationsText };
    keep({ ...incoming, data: next });
  }

  async function submit() {
    if (!draft || !data || error || conflict || !valid || !online || saving.current || canEdit === false || readOnly) return;
    saving.current = true;
    setBusy(true);
    setStatus('Saving goals and limitations…');
    try {
      // A committed write can reach the server even if its response was lost.
      if (!equal(draft.data, data)) await save(draft.data, draft.version);
      clear();
      setStatus('Goals and limitations saved.');
    } catch (e) {
      setSaveState(state => state === 'review' ? state : 'failed');
      setStatus(e instanceof Error ? e.message : 'Save failed. Your draft is still here.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!draft || readOnly || busy || error || conflict || !valid || saveState !== 'automatic' || !online || canEdit === false) return;
    const timer = window.setTimeout(() => void submit(), 900);
    return () => window.clearTimeout(timer);
  });

  if (!available) return null;
  if (error && !value) return <p role="alert">{error} <button className={button} onClick={refresh}>Retry loading</button></p>;
  if (!value) return <p role="status">Loading goals and limitations…</p>;

  const viewOnly = readOnly || (canEdit === false && !draft);
  return <section className="rounded-2xl border border-gray-100 bg-white p-4 space-y-3 my-3 min-w-0">
    <h2 className="font-bold">Training goals &amp; limitations</h2>
    <fieldset className="space-y-3 min-w-0" disabled={busy || (!data && !!error) || (!viewOnly && canEdit === false)}>
      {fields.map(({ field, label }) => <label key={field} className="block min-w-0 space-y-1">
        <span className="block text-sm font-semibold">{label}</span>
        <textarea className={textArea} rows={6} value={trainingContextText(value, field)} readOnly={viewOnly}
          onChange={viewOnly ? undefined : e => edit(field, e.target.value)} />
      </label>)}
      {!viewOnly && <button className="pf-program-primary min-h-[44px]" type="button"
        disabled={!draft || !!error || conflict || !valid || !online || canEdit === false}
        onClick={() => void submit()}>Save goals &amp; limitations</button>}
    </fieldset>
    {!viewOnly && !draft && recoverable.length > 0 && <div className="flex flex-wrap gap-2">
      {recoverable.map((entry, index) => <button key={entry.key} type="button" className={button} disabled={!!error}
        onClick={() => void restore(entry)}>
        {recoverable.length === 1 ? 'Restore unsaved goals and limitations' : 'Restore unsaved draft ' + (index + 1)}
      </button>)}
    </div>}
    {!viewOnly && !draft && recoverable.length > 0 && <p className="text-sm">Review a restored draft before saving it.</p>}
    {error && <p role="alert" className="text-sm">{error} <button className={button} onClick={refresh}>Retry loading</button></p>}
    {localWarning && <p role="alert" className="text-sm">This device could not keep a recovery copy. Keep this page open until the save is confirmed.</p>}
    {!valid && <p role="alert" className="text-sm">This text exceeds the server’s storage limit or contains an unsupported character. Your draft is still here.</p>}
    {draft && !online && <p role="status" className="text-sm">Offline. Changes will save after reconnecting.</p>}
    {canEdit === false && draft && <p role="alert" className="text-sm">Your account can no longer edit this profile.</p>}
    {conflict && draft && data && version !== undefined && <div className="rounded-xl border border-amber-400 p-3 text-sm space-y-2">
      <p role="alert">Another coach saved this profile. Review their changes and reconcile them with your draft.</p>
      {fields.map(({ field, label }) => <div key={field}>
        <strong>Latest {label}</strong>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{trainingContextText(data, field) || 'Empty'}</p>
      </div>)}
      <div className="flex flex-wrap gap-2">
        <button className={button} type="button" onClick={() => {
          keep({ base: data, version, data: combined?.value ?? draft.data });
          setSaveState('review');
          setStatus('Review the reconciled draft, then save.');
        }}>{combined?.independent ? 'Combine independent changes' : 'Use manually reconciled draft'}</button>
        <button className={button} type="button" onClick={() => { clear(); setStatus(''); }}>Discard draft and use latest</button>
      </div>
    </div>}
    {status && <p role="status" className="text-sm">{status}</p>}
  </section>;
}
