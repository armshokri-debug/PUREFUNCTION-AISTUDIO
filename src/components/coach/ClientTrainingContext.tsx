import { useState } from 'react';
import { useTrainingContext } from '../../cloud/trainerPrograms';
import type { TrainingContext } from '../../lib/trainerPrograms';

const field = 'w-full min-w-0 min-h-[44px] rounded-xl border border-gray-200 px-3 text-sm';
const button = 'pf-program-secondary min-h-[44px]';

export function ClientTrainingContext({ clientId, readOnly }: { clientId: string; readOnly?: boolean }) {
  const { data, error, available, save } = useTrainingContext(clientId);
  const [draft, setDraft] = useState<TrainingContext>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const value = draft ?? data;
  const submit = async () => {
    if (!value || busy) return;
    setBusy(true); setStatus('');
    try {
      await save({ goals: value.goals.map(g => ({ label: g.label.trim(), patterns: g.patterns.filter(p => p.trim()) })).filter(g => g.label),
        limitations: value.limitations.map(l => ({ ...l, value: l.value.trim() })).filter(l => l.value) });
      setDraft(undefined); setStatus('Goals and limitations saved.');
    } catch (e) { setStatus(e instanceof Error ? e.message : 'Save failed.'); }
    finally { setBusy(false); }
  };
  // The additive proposal is optional. Without it the prior goals view stays as it was.
  if (!available) return null;
  if (error) return <p role="alert" className="text-sm text-gray-600">{error}</p>;
  if (!value) return <p role="status">Loading goals and limitations…</p>;
  if (readOnly) return <section className="rounded-2xl border border-gray-100 bg-white p-4 space-y-2">
    <h2 className="font-bold">Training goals &amp; limitations</h2>
    <p>{value.goals.map(goal => goal.label).join(' · ') || 'No recorded training goals'}</p>
    <ul>{value.limitations.map((limit,i) => <li key={i}>{limit.kind} · {limit.value}</li>)}</ul>
  </section>;
  return <section className="rounded-2xl border border-gray-100 bg-white p-4 space-y-3 my-3">
    <h2 className="font-bold">Training goals &amp; limitations</h2>
    <fieldset className="space-y-3" disabled={busy}>
      {value.goals.map((goal,i) => <div key={i} className="grid sm:grid-cols-2 gap-2">
        <input className={field} aria-label={`Training goal ${i+1}`} maxLength={200} value={goal.label} onChange={e =>
          setDraft({ ...value, goals: value.goals.map((g,j) => j === i ? { ...g,label:e.target.value } : g) })}/>
        <input className={field} aria-label={`Movement tags for goal ${i+1}`} placeholder="Movement tags separated by commas" value={goal.patterns.join(',')}
          onChange={e => setDraft({ ...value, goals: value.goals.map((g,j) => j === i ? { ...g,patterns:e.target.value.split(',') } : g) })}/>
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
        <button className="pf-program-primary min-h-[44px]" type="button" disabled={!draft || busy} onClick={() => void submit()}>Save goals &amp; limitations</button>
      </div>
    </fieldset>
    {status && <p role="status" className="text-sm">{status}</p>}
  </section>;
}
