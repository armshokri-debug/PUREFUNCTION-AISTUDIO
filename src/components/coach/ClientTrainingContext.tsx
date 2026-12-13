import { useState } from 'react';
import { mergeIndependentJson } from '../../cloud/independentRebase';
import { useTrainingContext } from '../../cloud/trainerPrograms';
import type { TrainingContext } from '../../lib/trainerPrograms';

const field = 'w-full min-w-0 min-h-[44px] rounded-xl border border-gray-200 px-3 text-base sm:text-sm';
const button = 'pf-program-secondary min-h-[44px]';

export function ClientTrainingContext({ clientId, readOnly }: { clientId: string; readOnly?: boolean }) {
  const { data, version, error, available, canEdit, refresh, save } = useTrainingContext(clientId);
  const [draft, setDraftValue] = useState<TrainingContext>();
  const [draftBase, setDraftBase] = useState<{ data: TrainingContext; version: number }>();
  const setDraft = (value: TrainingContext) => {
    if (!draft && data && version !== undefined) setDraftBase({ data, version });
    setDraftValue(value);
  };
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const value = draft ?? data;
  const conflict = !!draft && version !== undefined && draftBase?.version !== version;
  const combined = conflict && draftBase && data ? mergeIndependentJson(draftBase.data, draft, data) : undefined;
  const review = (latest: TrainingContext, latestVersion: number, next: TrainingContext) => {
    setDraftBase({ data: latest, version: latestVersion });
    setDraftValue(next);
    setStatus('Review the reconciled draft, then save.');
  };
  const submit = async () => {
    if (!value || busy || conflict) return;
    setBusy(true); setStatus('');
    try {
      await save({ goals: value.goals.map(g => ({ ...g, label: g.label.trim(), patterns: g.patterns.filter(p => p.trim()) })).filter(g => g.label),
        limitations: value.limitations.map(l => ({ ...l, value: l.value.trim() })).filter(l => l.value) }, draftBase?.version);
      setDraftValue(undefined); setStatus('Goals and limitations saved.');
    } catch (e) { setStatus(e instanceof Error ? e.message : 'Save failed.'); }
    finally { setBusy(false); }
  };
  // The additive proposal is optional. Without it the prior goals view stays as it was.
  if (!available) return null;
  if (error && !draft) return <div role="alert" className="text-sm text-gray-600">{error} <button className={button} type="button" onClick={refresh}>Retry loading</button></div>;
  if (!value) return <p role="status">Loading goals and limitations…</p>;
  if (readOnly || (canEdit === false && !draft)) return <section className="rounded-2xl border border-gray-100 bg-white p-4 space-y-2">
    <h2 className="font-bold">Training goals &amp; limitations</h2>
    <p>{value.goals.map(goal => goal.label).join(' · ') || 'No recorded training goals'}</p>
    <ul>{value.limitations.map((limit,i) => <li key={i}>{limit.kind} · {limit.value}</li>)}</ul>
  </section>;
  return <section className="rounded-2xl border border-gray-100 bg-white p-4 space-y-3 my-3">
    <h2 className="font-bold">Training goals &amp; limitations</h2>
    <fieldset className="space-y-3" disabled={busy || !!error || canEdit === false}>
      {value.goals.map((goal,i) => <div key={i} className="grid sm:grid-cols-2 gap-2">
        <input className={field} aria-label={`Training goal ${i+1}`} maxLength={200} value={goal.label} onChange={e =>
          setDraft({ ...value, goals: value.goals.map((g,j) => j === i ? { ...g,label:e.target.value } : g) })}/>
        <input className={field} aria-label={`Movement tags for goal ${i+1}`} placeholder="Movement tags separated by commas" value={goal.patterns.join(',')}
          onChange={e => setDraft({ ...value, goals: value.goals.map((g,j) => j === i ? { ...g,patterns:e.target.value.split(',') } : g) })}/>
        <select className={field} aria-label={`Time frame for goal ${i+1}`} value={goal.term ?? ''} onChange={e => {
          const term = e.target.value;
          setDraft({ ...value, goals: value.goals.map((g,j) => j===i ? { ...g, term: term==='short' || term==='long' ? term : undefined } : g) });
        }}><option value="">No time frame</option><option value="short">Short-term</option><option value="long">Long-term</option></select>
        <button className={button} type="button" onClick={() => setDraft({ ...value, goals:value.goals.filter((_,j) => j!==i) })}>Remove goal</button>
      </div>)}
      <button className={button} type="button" onClick={() => setDraft({ ...value, goals:[...value.goals,{label:'',patterns:[]}] })}>Add goal</button>
      {value.limitations.map((limit,i) => <div key={i} className="grid sm:grid-cols-2 gap-2">
        <select className={field} aria-label={`Limitation type ${i+1}`} value={limit.kind} onChange={e => {
          const kind = e.target.value;
          if (kind === 'movement' || kind === 'exercise' || kind === 'equipment') setDraft({ ...value,
            limitations: value.limitations.map((l,j) => j === i ? { ...l,kind } : l) });
        }}><option value="movement">Movement</option><option value="exercise">Exercise</option><option value="equipment">Equipment</option></select>
        <input className={field} aria-label={`Limitation ${i+1}`} placeholder="Exact exercise name, movement tag or equipment" maxLength={200} value={limit.value} onChange={e =>
          setDraft({ ...value, limitations: value.limitations.map((l,j) => j === i ? { ...l,value:e.target.value } : l) })}/>
        <button className={button} type="button" onClick={() => setDraft({ ...value, limitations: value.limitations.filter((_,j) => j!==i) })}>Remove limitation</button>
      </div>)}
      <div className="flex flex-wrap gap-2">
        <button className={button} type="button" onClick={() => setDraft({ ...value, limitations:[...value.limitations,{kind:'movement',value:''}] })}>Add limitation</button>
        <button className="pf-program-primary min-h-[44px]" type="button" disabled={!draft || !draftBase || busy || conflict} onClick={() => void submit()}>Save goals &amp; limitations</button>
      </div>
    </fieldset>
    {error && <p role="alert" className="text-sm">{error} Your draft is still here. <button className={button} onClick={refresh}>Retry loading</button></p>}
    {canEdit === false && <p role="alert" className="text-sm">Your account can no longer edit this profile.</p>}
    {conflict && draft && data && version !== undefined && <div className="rounded-xl border border-amber-400 p-3 text-sm space-y-2">
      <p role="alert">Another coach saved this profile. Review their changes and reconcile them with your draft.</p>
      <ul className="list-disc pl-5 break-words">
        {data.goals.map((goal,i) => <li key={'goal'+i}>{goal.label}{goal.term ? ' · '+goal.term+'-term' : ''}{goal.patterns.length ? ' · '+goal.patterns.join(', ') : ''}</li>)}
        {data.limitations.map((limit,i) => <li key={'limit'+i}>{limit.kind} · {limit.value}</li>)}
      </ul>
      {!data.goals.length && !data.limitations.length && <p>The latest profile is empty.</p>}
      <div className="flex flex-wrap gap-2">
        {combined?.ok ? <button className={button} onClick={() => review(data, version, combined.value)}>Combine independent changes</button> :
          <button className={button} onClick={() => review(data, version, draft)}>Use manually reconciled draft</button>}
        <button className={button} onClick={() => { setDraftValue(undefined); setStatus(''); }}>Discard draft and use latest</button>
      </div>
    </div>}
    {status && <p role="status" className="text-sm">{status}</p>}
  </section>;
}
