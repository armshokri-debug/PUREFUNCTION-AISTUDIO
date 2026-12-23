import React, { useMemo, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { ProgramTemplate } from '../../lib/programTemplates';
import type { BodyPart, Equipment, MovementPattern, WorkoutBlock } from '../../types';
import { BODY_PARTS, EQUIPMENT, PATTERNS } from '../../types';
import { addDays, blankWorkout, customExercise, customWorkoutBlock, defaultBlockFor, newId, startOfWeek, todayISO } from '../../lib/workouts';
import { searchExercises, useExerciseLibrary } from '../../state/ExerciseLibrary';

/** A reusable program draft is independent of all client records until explicitly assigned. */
export const StandaloneTemplateBuilder: React.FC<{
  onSave: (template: ProgramTemplate) => Promise<void>;
  onCancel: () => void;
}> = ({ onSave, onCancel }) => {
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'week' | 'program'>('week');
  const [offset, setOffset] = useState(0);
  const [days, setDays] = useState<ProgramTemplate['days']>([]);
  const [query, setQuery] = useState('');
  const [customClass, setCustomClass] = useState<{ pattern: string; bodyPart: string; equipment: string }>({ pattern: '', bodyPart: '', equipment: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const savingRef = useRef(false);
  const { exercises, saveExercise } = useExerciseLibrary();
  const matches = useMemo(() => query.trim() ? searchExercises(exercises, query, { scope: 'all', group: 'All', equipment: 'All', plane: 'All', pattern: 'All' }, { favorites: new Set<string>(), sort: 'best' }).slice(0, 12) : [], [exercises, query]);
  const day = days.find(d => d.offset === offset);
  const updateBlock = (id: string, patch: Partial<WorkoutBlock>) => setDays(prev => prev.map(d => d.offset !== offset ? d : { ...d, workout: { ...d.workout, blocks: d.workout.blocks.map(b => b.id === id ? { ...b, ...patch } : b) } }));
  const classification = {
    ...(customClass.pattern ? { pattern: customClass.pattern as MovementPattern } : {}),
    ...(customClass.bodyPart ? { bodyPart: customClass.bodyPart as BodyPart } : {}),
    ...(customClass.equipment ? { equipment: customClass.equipment as Equipment } : {})
  };
  const addCustom = () => {
    try {
      const name = query;
      const block = customWorkoutBlock(name, classification);
      setDays(prev => prev.some(d => d.offset === offset)
        ? prev.map(d => d.offset === offset ? { ...d, workout: { ...d.workout, blocks: [...d.workout.blocks, block] } } : d)
        : [...prev, { offset, workout: { ...blankWorkout(addDays(startOfWeek(todayISO()), offset)), blocks: [block] } }]);
      // Library save is fire-and-forget: a failed library save
      // never blocks the workout block from being added.
      saveExercise(customExercise(name, classification)).catch(() => {});
      setQuery(''); setCustomClass({ pattern: '', bodyPart: '', equipment: '' }); setError('');
    } catch (issue) { setError(issue instanceof Error ? issue.message : 'Invalid exercise name'); }
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingRef.current) return;
    if (!name.trim() || !days.some(d => d.workout.blocks.length)) { setError('Enter a name and add at least one exercise.'); return; }
    if (days.some(d => d.workout.blocks.some(b => !Number.isInteger(b.sets) || b.sets < 1 || !b.reps.trim() || !Number.isFinite(b.restSec) || b.restSec < 0 || !Number.isFinite(b.loadKg) || b.loadKg < 0))) { setError('Check sets, reps, load and rest on every workout day.'); return; }
    if (days.some(d => d.offset >= (scope === 'week' ? 7 : 84))) { setError('Choose a length that includes all workout days.'); return; }
    savingRef.current = true; setBusy(true); setError('');
    try {
      await onSave({ id: newId('template'), name: name.trim(), scope, createdAt: new Date().toISOString(), days: days.filter(d => d.workout.blocks.length).sort((a,b) => a.offset-b.offset) });
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save template.'); }
    finally { savingRef.current = false; setBusy(false); }
  };
  const field = 'min-w-0 w-full min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-base';
  return <form aria-label="Build independent template" onSubmit={save} className="rounded-2xl border border-gray-200 bg-[#F7F8FA] p-3 sm:p-4 space-y-3 min-w-0">
    <div className="flex items-center justify-between gap-2"><h3 className="font-bold">New template</h3><button type="button" aria-label="Close new template" disabled={busy} onClick={onCancel} className="p-2"><X className="w-5 h-5"/></button></div>
    <fieldset disabled={busy} className="space-y-3 min-w-0">
      <div className="grid sm:grid-cols-2 gap-2"><input aria-label="New template name" placeholder="Template name" value={name} onChange={e => setName(e.target.value)} className={field}/><select aria-label="New template length" value={scope} onChange={e => { setScope(e.target.value as 'week' | 'program'); setOffset(0); }} className={field}><option value="week">One week</option><option value="program">12 weeks</option></select></div>
      <div className="flex gap-2 flex-wrap"><label className="text-xs font-semibold min-w-0">Workout day<select aria-label="Template workout day" className={field} value={offset} onChange={e => setOffset(Number(e.target.value))}>{Array.from({length:scope==='week'?7:84},(_,i)=><option key={i} value={i}>Week {Math.floor(i/7)+1} · {['Mon','Tue','Wed','Thu','Fri','Sat','Sun'][i%7]}{days.some(d=>d.offset===i && d.workout.blocks.length) ? ' •' : ''}</option>)}</select></label><label className="text-xs font-semibold flex-1 min-w-0">Workout name<input aria-label="Template workout name" className={field} value={day?.workout.title ?? ''} placeholder="Workout" onChange={e=>{const title=e.target.value;setDays(prev=>prev.some(d=>d.offset===offset)?prev.map(d=>d.offset===offset?{...d,workout:{...d.workout,title}}:d):[...prev,{offset,workout:{...blankWorkout(addDays(startOfWeek(todayISO()),offset)),title}}]);}}/></label></div>
      <input aria-label="Find template exercise" className={field} value={query} onChange={e=>setQuery(e.target.value)} placeholder="Find exercise or enter custom name"/>
      {query.trim() && <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <label className="text-xs font-semibold min-w-0">Pattern
          <select aria-label="Movement pattern for the custom exercise" className={field} value={customClass.pattern} onChange={e=>setCustomClass(prev=>({ ...prev, pattern: e.target.value }))}>
            <option value="">Auto from name</option>
            {PATTERNS.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold min-w-0">Body part
          <select aria-label="Body part for the custom exercise" className={field} value={customClass.bodyPart} onChange={e=>setCustomClass(prev=>({ ...prev, bodyPart: e.target.value }))}>
            <option value="">Auto</option>
            {BODY_PARTS.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold min-w-0">Equipment
          <select aria-label="Equipment for the custom exercise" className={field} value={customClass.equipment} onChange={e=>setCustomClass(prev=>({ ...prev, equipment: e.target.value }))}>
            <option value="">Other</option>
            {EQUIPMENT.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
      </div>}
      {query.trim() && <button type="button" className="pf-program-secondary min-h-[44px]" onClick={addCustom}>Add custom exercise</button>}
      {matches.length>0 && <div className="grid sm:grid-cols-2 gap-1 max-h-48 overflow-y-auto">{matches.map(ex=><button type="button" key={ex.id} className="flex gap-2 items-center text-left min-h-[44px] bg-white rounded-lg border px-3 text-sm" onClick={()=>{const block=defaultBlockFor(ex);setDays(prev=>prev.some(d=>d.offset===offset)?prev.map(d=>d.offset===offset?{...d,workout:{...d.workout,blocks:[...d.workout.blocks,block]}}:d):[...prev,{offset,workout:{...blankWorkout(addDays(startOfWeek(todayISO()),offset)),blocks:[block]}}]);setQuery('');}}><Plus className="w-4 h-4 shrink-0"/>{ex.name}</button>)}</div>}
      {(day?.workout.blocks ?? []).map(b=><div key={b.id} className="rounded-xl border bg-white p-3 space-y-2"><div className="flex justify-between gap-2 items-center"><span className="font-semibold text-sm break-words min-w-0">{b.name}</span><button type="button" aria-label={`Remove ${b.name} from template`} onClick={()=>setDays(prev=>prev.map(d=>d.offset===offset?{...d,workout:{...d.workout,blocks:d.workout.blocks.filter(x=>x.id!==b.id)}}:d))}><X className="w-4 h-4"/></button></div><div className="grid grid-cols-2 sm:grid-cols-4 gap-2"><label className="text-xs">Sets<input type="number" min={1} step={1} required className={field} value={b.sets} onChange={e=>updateBlock(b.id,{sets:e.target.valueAsNumber})}/></label><label className="text-xs">Reps<input required className={field} value={b.reps} onChange={e=>updateBlock(b.id,{reps:e.target.value})}/></label><label className="text-xs">Load (kg)<input type="number" min={0} step="any" required className={field} value={b.loadKg} onChange={e=>updateBlock(b.id,{loadKg:e.target.valueAsNumber})}/></label><label className="text-xs">Rest (s)<input type="number" min={0} step={1} required className={field} value={b.restSec} onChange={e=>updateBlock(b.id,{restSec:e.target.valueAsNumber})}/></label></div><label className="block text-xs">Notes<input className={field} value={b.notes} onChange={e=>updateBlock(b.id,{notes:e.target.value})}/></label></div>)}
      <div className="flex flex-wrap gap-2"><button type="submit" className="pf-program-primary">{busy?'Saving…':'Save new template'}</button><button type="button" onClick={onCancel} className="pf-program-secondary">Cancel</button></div>
    </fieldset>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
  </form>;
};
