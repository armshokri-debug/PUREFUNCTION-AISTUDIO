import React, { useEffect, useState } from 'react';
import { supabase } from '../cloud/supabase';
import { addDays, dayShort, todayISO } from '../lib/workouts';
import { readCloudRows } from '../cloud/readCloudRows';
import { Utensils, Fish, Egg, Beef, Wheat, Apple, Carrot, Milk } from 'lucide-react';
import { analyzeLocalFood, searchLocalFoods, foodDisplayName, type LocalEstimate } from '../lib/localNutrition';

interface Entry { id: string; date: string; description: string; status: string }
interface Item { id: string; entry_id: string; name: string; kcal: number | null; protein: number | null }
const nonNegative = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

/** Adapter for the existing normalized diary. Legacy nutrition targets stay unchanged. */
export function FoodDiary({ clientId, readOnly = false, compact = false, preview = false }: { clientId: string; readOnly?: boolean; compact?: boolean; preview?: boolean }) {
  const [showHistory,setShowHistory] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [description, setDescription] = useState('');
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogId, setCatalogId] = useState('');
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [selectedFoods, setSelectedFoods] = useState<{id:string;name:string;grams:number}[]>([]);
  const [manualOpen, setManualOpen] = useState(false);
  const [catalogGrams, setCatalogGrams] = useState('100');
  const catalogMatches = React.useMemo(() => searchLocalFoods(catalogQuery), [catalogQuery]);
  const analysisDescription = [description.trim(), ...selectedFoods.map(f=>f.grams+' g fdc:'+f.id)].filter(Boolean).join('; ');
  const mealDescription = [description.trim(), ...selectedFoods.map(f=>f.grams+' g '+f.name)].filter(Boolean).join('; ');
  const [date, setDate] = useState(todayISO());
  const [kcal, setKcal] = useState('');
  const [protein, setProtein] = useState('');
  const [busy, setBusy] = useState(false);
  const [estimates, setEstimates] = useState<LocalEstimate[] | null>(null);
  const [questions, setQuestions] = useState<string[]>([]);
  const [reviewed, setReviewed] = useState(false);
  const scope = React.useRef(0);
  const clearAnalysis = () => { setEstimates(null); setQuestions([]); setReviewed(false); };
  const locked = busy;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = React.useRef<string | null>(null);
  const load = async () => {
    if(readOnly&&compact){
      const sb=supabase!;
      const requestScope=scope.current;
      const [entries,items]=await Promise.all([readCloudRows<Entry>((after,size,count)=>{
        const q=sb.from('food_entries').select('id,date,description,status',count?{count:'exact'}:{}).eq('client_id',clientId).order('id').limit(size);
        return after===null?q:q.gt('id',after);
      },()=>scope.current!==requestScope),readCloudRows<Item>((after,size,count)=>{
        const q=sb.from('food_items').select('id,entry_id,name,kcal,protein',count?{count:'exact'}:{}).eq('client_id',clientId).order('id').limit(size);
        return after===null?q:q.gt('id',after);
      },()=>scope.current!==requestScope)]);
      return {entries:entries.sort((a,b)=>b.date.localeCompare(a.date)||a.id.localeCompare(b.id)),items};
    }
    const sb = supabase!;
    const requestScope = scope.current;
    const [entries, items] = await Promise.all([
      readCloudRows<Entry>((after, size, count) => {
        const q = sb.from('food_entries').select('id,date,description,status', count ? { count: 'exact' } : {}).eq('client_id', clientId).order('id').limit(size);
        return after === null ? q : q.gt('id', after);
      }, () => scope.current !== requestScope),
      readCloudRows<Item>((after, size, count) => {
        const q = sb.from('food_items').select('id,entry_id,name,kcal,protein', count ? { count: 'exact' } : {}).eq('client_id', clientId).order('id').limit(size);
        return after === null ? q : q.gt('id', after);
      }, () => scope.current !== requestScope)
    ]);
    return { entries: entries.sort((x, y) => y.date.localeCompare(x.date) || x.id.localeCompare(y.id)), items };
  };
  useEffect(() => {
    let active = true;
    scope.current++;
    setShowHistory(false); setReady(false); setEntries([]); setItems([]); setError(null);
    setCatalogQuery(''); setCatalogId(''); setCatalogGrams('100'); setCatalogOpen(false); setShowMore(false); setSelectedFoods([]); setManualOpen(false);
    setDescription(''); setDate(todayISO()); setKcal(''); setProtein('');
    setBusy(false); clearAnalysis(); key.current = null;
    if (supabase) void load().then((data) => { if (active) { setEntries(data.entries); setItems(data.items); setReady(true); } })
      .catch(() => { if (active) setError('Food diary could not load. Reload to retry.'); });
    return () => { active = false; scope.current++; };
  }, [clientId]);
  const analyze = () => {
    if (locked || readOnly || !analysisDescription) return;
    clearAnalysis(); setManualOpen(false); setCatalogOpen(false);
    const result = analyzeLocalFood(analysisDescription);
    setQuestions(result.questions);
    setEstimates(result.items.length ? result.items : null);
  };
  const editEstimate = (index: number, field: 'kcal' | 'protein', value: string) => {
    const amount = value === '' ? null : nonNegative(Number(value));
    setReviewed(false);
    setEstimates(previous => previous?.map((item, i) => i === index ? {
      ...item, [field]: amount, source: 'manual', sourceId: null, kcalPerGram: null, proteinPerGram: null,
      assumptions: 'Local estimate reviewed and edited by client'
    } : item) ?? null);
  };
  if (!supabase) return null;
  if(readOnly&&compact)return <CompactFoodLog entries={entries} items={items} ready={ready} error={error} preview={preview} showHistory={showHistory} onToggle={()=>setShowHistory(v=>!v)} />;
  return <section className="pf-surface bg-white border border-gray-100 rounded-[28px] p-3 sm:p-4 my-3 min-w-0">
    <h2 className="text-sm font-bold mb-3">Food diary</h2>
    {error && <p role="alert" className="text-sm text-red-700 mb-3">{error}</p>}
    {!readOnly && <form className="grid gap-3 min-w-0" onSubmit={async (event) => {
      event.preventDefault();
      if (!ready || locked || !mealDescription || mealDescription.length>2000 || (estimates && !reviewed) || (!estimates && !manualOpen) || (selectedFoods.length>0 && !estimates)) return;
      const requestScope = scope.current;
      setBusy(true); setError(null);
      key.current ??= crypto.randomUUID();
      try {
        const { error: err } = await supabase!.rpc('pf_save_food_entry', {
          p_client_id: clientId, p_existing_id: null, p_date: date,
          p_description: mealDescription, p_key: key.current,
          p_status: estimates ? (questions.length || estimates.some(item => item.kcal === null || item.protein === null) ? 'incomplete' : 'estimate') : (kcal === '' || protein === '' ? 'incomplete' : 'confirmed'),
          p_items: estimates?.map(({ fat: _fat, carbs: _carbs, ...item }) => item) ?? [{ name: description.trim().slice(0, 200), quantity: 1, unit: 'serving', state: 'unknown',
            kcal: kcal === '' ? null : Number(kcal), protein: protein === '' ? null : Number(protein),
            source: 'manual', assumptions: 'Entered by client', version: 'food-v1' }]
        });
        if (err) throw err;
        const data = await load(); if (scope.current !== requestScope) return;
        setEntries(data.entries); setItems(data.items);
        setDescription(''); setSelectedFoods([]); setCatalogQuery(''); setCatalogId(''); setCatalogOpen(false); setShowMore(false); setManualOpen(false); setKcal(''); setProtein(''); clearAnalysis(); key.current = null;
      } catch { if (scope.current === requestScope) setError('Meal was not confirmed saved. Retry to check the same entry safely.'); }
      finally { if (scope.current === requestScope) setBusy(false); }
    }}>
      <div className="flex items-center gap-3 min-w-0"><label className="text-sm font-medium shrink-0">Date</label><input aria-label="Date" type="date" required disabled={locked} value={date} max={todayISO()} onChange={(e) => { setDate(e.target.value); key.current = null; }} className="flex-1 w-0 min-w-0 rounded-xl border border-gray-200 px-3 py-2 text-base" /></div>
      <label className="text-sm font-medium">Food and portion<textarea aria-label="Food and portion" required={!selectedFoods.length} disabled={locked} maxLength={2000} rows={2} placeholder="e.g. 150 g cooked chicken" value={description} onChange={(e) => { setDescription(e.target.value); clearAnalysis(); setKcal(''); setProtein(''); if (ready) setError(null); }} className="block w-full mt-1 rounded-xl border border-gray-200 p-3 text-base" /></label>
      {selectedFoods.length>0 && <div className="divide-y divide-gray-100 rounded-xl bg-gray-50 px-3">{selectedFoods.map((food,i)=><div key={i} className="flex items-center gap-2 py-2 text-sm"><span className="flex-1 min-w-0 break-words">{food.name} · {food.grams} g</span><button type="button" disabled={locked} aria-label={'Remove '+food.name} onClick={()=>{setSelectedFoods(prev=>prev.filter((_,j)=>i!==j));clearAnalysis();}} className="min-h-[44px] min-w-[44px] text-gray-500">✕</button></div>)}</div>}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" disabled={locked || !analysisDescription} onClick={analyze} className="pf-glass-button min-h-[44px] rounded-xl bg-[#111827] text-white font-semibold disabled:opacity-40">Analyze food</button>
        <button type="button" disabled={locked} aria-expanded={catalogOpen} onClick={()=>setCatalogOpen(v=>!v)} className="min-h-[44px] rounded-xl border border-gray-200 text-sm font-semibold">Search food library</button>
      </div>
      {catalogOpen && <div className="rounded-xl bg-gray-50 p-3 grid gap-2 min-w-0">
        <input aria-label="Search food library" placeholder="Search food..." value={catalogQuery} disabled={locked} onChange={e=>{setCatalogQuery(e.target.value);setCatalogId('');setShowMore(false);}} className="block w-full bg-white border border-gray-200 rounded-lg p-3 text-base" />
        {catalogQuery.trim().length>=2 && !catalogMatches.length && <p className="text-sm text-gray-600">No match. Try a different name.</p>}
        <div className="divide-y divide-gray-200">
          {(showMore?catalogMatches:catalogMatches.slice(0,4)).map(row=><label key={row[2]} className={'flex gap-2 items-center min-h-[52px] py-2 px-1 cursor-pointer '+(catalogId===row[2]?'bg-yellow-50 rounded-lg':'')}><input type="radio" name="food-reference" checked={catalogId===row[2]} disabled={locked} onChange={()=>setCatalogId(row[2])}/><span className="flex-1 min-w-0 text-sm font-medium break-words">{foodDisplayName(row)}</span><span className="text-xs text-gray-500 shrink-0 text-right">{row[5]??'—'} kcal<span className="block">/ 100 g</span></span></label>)}
        </div>
        {catalogMatches.length>4 && <button type="button" className="min-h-[44px] text-sm underline text-gray-600" onClick={()=>setShowMore(v=>!v)}>{showMore?'Show less':'More results'}</button>}
        {catalogId && <><p className="text-xs text-gray-500 break-words">{catalogMatches.find(row=>row[2]===catalogId)?.[3]}</p><div className="flex items-center gap-2"><label className="text-sm shrink-0">Weight (g)</label><input aria-label="Library weight in grams" type="number" min="0.1" max="5000" step="any" value={catalogGrams} disabled={locked} onChange={e=>setCatalogGrams(e.target.value)} className="min-w-0 flex-1 w-0 bg-white border border-gray-200 rounded-lg p-2 text-base" /><button type="button" disabled={locked||!catalogMatches.some(row=>row[2]===catalogId)||!Number.isFinite(Number(catalogGrams))||Number(catalogGrams)<=0||Number(catalogGrams)>5000||selectedFoods.length>=20} onClick={()=>{const row=catalogMatches.find(r=>r[2]===catalogId);if(!row)return;const food={id:row[2],name:foodDisplayName(row),grams:Number(catalogGrams)};const next=[...selectedFoods,food];const input=[description.trim(),...next.map(f=>f.grams+' g fdc:'+f.id)].filter(Boolean).join('; ');const display=[description.trim(),...next.map(f=>f.grams+' g '+f.name)].filter(Boolean).join('; ');if(input.length>2000||display.length>2000)return;setSelectedFoods(next);setKcal('');setProtein('');setManualOpen(false);setCatalogId('');setCatalogOpen(false);setCatalogQuery('');setShowMore(false);setReviewed(false);const result=analyzeLocalFood(input);setQuestions(result.questions);setEstimates(result.items.length?result.items:null);}} className="rounded-lg bg-[#111827] text-white min-h-[44px] px-4 text-sm font-semibold disabled:opacity-40">Add food</button></div></>}
      </div>}
      {questions.length > 0 && <div className="text-sm bg-gray-50 rounded-xl p-3" role="status"><p className="font-semibold">Check food or portion</p><ul className="list-disc pl-5">{questions.map((question, i) => <li key={i}>{question}</li>)}</ul></div>}
      {estimates ? <div className="grid gap-3 min-w-0">
        <p className="text-sm font-semibold">Review food estimates</p>
        <p className="text-xs text-gray-500">Estimated values · check food and weight.</p>
        {estimates.map((item, i) => <div key={i} className="border rounded-xl p-3 grid gap-2 min-w-0">
          <p className="text-sm font-semibold break-words">{item.name}</p>
          <p className="text-xs text-gray-500">{item.grams!==null?item.grams+' g':item.quantity+' '+item.unit}{item.state!=='unknown'?' · '+item.state:''}</p>
          <details className="text-xs text-gray-500"><summary className="cursor-pointer min-h-[32px] flex items-center">Nutrition details</summary>
            {item.assumptions && <p className="break-words">{item.assumptions}</p>}
            {item.source==='USDA' && item.sourceId && <a className="underline" target="_blank" rel="noreferrer" href={'https://fdc.nal.usda.gov/food-details/'+encodeURIComponent(item.sourceId)+'/nutrients'}>USDA FDC {item.sourceId}</a>}
            {item.source==='USDA' && <p>Fat: {item.fat??'Unknown'} g · Carbs: {item.carbs??'Unknown'} g (reference only)</p>}
          </details>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-sm">Calories (kcal)<input aria-label={'Estimated calories for ' + item.name} type="number" min="0" step="any" disabled={locked} value={item.kcal ?? ''} onChange={e => editEstimate(i, 'kcal', e.target.value)} className="block w-full min-w-0 border rounded-xl p-2 text-base" /></label>
            <label className="text-sm">Protein (g)<input aria-label={'Estimated protein for ' + item.name} type="number" min="0" step="any" disabled={locked} value={item.protein ?? ''} onChange={e => editEstimate(i, 'protein', e.target.value)} className="block w-full min-w-0 border rounded-xl p-2 text-base" /></label>
          </div>
        </div>)}
        <p className="text-sm font-semibold">Total: {estimates.every(i => i.kcal !== null) ? Math.round(estimates.reduce((sum,i) => sum + (i.kcal ?? 0),0)) : 'Unknown'} kcal · {estimates.every(i => i.protein !== null) ? (estimates.reduce((sum,i) => sum + (i.protein ?? 0),0)).toFixed(1) : 'Unknown'} g protein</p>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" disabled={locked} checked={reviewed} onChange={e => setReviewed(e.target.checked)} />I reviewed these estimates</label>
        <button type="button" disabled={locked} onClick={()=>{if(selectedFoods.length){setDescription(mealDescription);setSelectedFoods([]);}clearAnalysis();setManualOpen(true);}} className="text-sm underline text-left min-h-[44px]">Enter manually instead</button>
      </div> : <>
      {!manualOpen && <button type="button" disabled={locked} onClick={()=>{if(selectedFoods.length){setDescription(mealDescription);setSelectedFoods([]);}clearAnalysis();setManualOpen(true);}} className="min-h-[44px] text-sm text-gray-500 underline text-left">Enter manually</button>}
      {manualOpen && <><div className="grid grid-cols-2 gap-3">
        <label className="text-sm">Calories (kcal)<input type="number" min="0" step="any" disabled={locked} value={kcal} onChange={(e) => setKcal(e.target.value)} className="block w-full min-w-0 border rounded-xl p-3 text-base" /></label>
        <label className="text-sm">Protein (g)<input type="number" min="0" step="any" disabled={locked} value={protein} onChange={(e) => setProtein(e.target.value)} className="block w-full min-w-0 border rounded-xl p-3 text-base" /></label>
      </div>
      <p className="text-xs text-gray-500">Leave unknown values blank.</p></>}
      </>}
      <button disabled={!ready || locked || !mealDescription || mealDescription.length>2000 || (!estimates && !manualOpen) || Boolean(selectedFoods.length && !estimates) || Boolean(estimates && !reviewed)} className="pf-glass-button min-h-[44px] rounded-full bg-[#111827] text-white disabled:opacity-40">{busy ? 'Saving meal…' : 'Save meal'}</button>
    </form>}
    {!ready && !error && <p role="status" className="text-sm text-gray-500">Loading diary…</p>}
    {ready && entries.length === 0 && <p className="text-sm text-gray-500 mt-3">No meals recorded yet.</p>}
    <ul className="divide-y mt-3">{(showHistory?entries:entries.slice(0,3)).map((entry) => <li key={entry.id} className="flex items-start gap-2 py-2 text-sm break-words">
      <FoodIllustration name={items.filter(item=>item.entry_id===entry.id).map(item=>item.name).join(" ")||entry.description}/><div className="min-w-0 flex-1"><p className="font-semibold">{entry.date} · {entry.description}</p>
      {items.filter((item) => item.entry_id === entry.id).map((item, i) => <p key={i} className="text-gray-600">{item.name} · {item.kcal ?? 'Unknown'} kcal · {item.protein ?? 'Unknown'} g protein</p>)}</div>
    </li>)}</ul>
    {entries.length>3&&<button type="button" onClick={()=>setShowHistory(v=>!v)} aria-expanded={showHistory} className="min-h-[44px] text-xs font-semibold">{showHistory?"Show less":"View all ("+entries.length+")"}</button>}
  </section>;
}

/** Decorative category illustrations never identify a meal or modify its logged data. */
function FoodIllustration({name}:{name:string}){
 const n=name.toLowerCase();
 const Icon=/\b(salmon|fish|tuna|cod|trout)\b/.test(n)?Fish:/\b(egg|eggs)\b/.test(n)?Egg:/\b(chicken|beef|steak|turkey|pork)\b/.test(n)?Beef:/\b(rice|oat|bread|wheat)\b/.test(n)?Wheat:/\b(apple|banana|fruit|berry|berries)\b/.test(n)?Apple:/\b(carrot|vegetable|broccoli|salad)\b/.test(n)?Carrot:/\b(milk|yogurt|cheese)\b/.test(n)?Milk:Utensils;
 return <span aria-hidden="true" className="w-9 h-9 shrink-0 rounded-xl bg-[#FFF4CF] flex items-center justify-center"><Icon className="w-5 h-5 text-[#925B00]"/></span>;
}
function CompactFoodLog({entries,items,ready,error,preview,showHistory,onToggle}:{entries:Entry[];items:Item[];ready:boolean;error:string|null;preview:boolean;showHistory:boolean;onToggle:()=>void}){
 const byEntry=new Map<string,Item[]>();
 for(const item of items){const group=byEntry.get(item.entry_id)??[];group.push(item);byEntry.set(item.entry_id,group);}
 const days=Array.from({length:7},(_,i)=>addDays(todayISO(),i-6));
 const daily=days.map(date=>{
   const meals=entries.filter(e=>e.date===date);
   const foods=meals.flatMap(e=>byEntry.get(e.id)??[]);
   const complete=meals.length>0&&meals.every(e=>(byEntry.get(e.id)??[]).length>0)&&foods.every(i=>nonNegative(i.kcal)!==null);
   return {date,kcal:complete?foods.reduce((n,i)=>n+i.kcal!,0):null,logged:meals.length>0};
 });
 const valid=daily.filter(d=>d.kcal!==null);
 const max=Math.max(1,...valid.map(d=>d.kcal!));
 const rows=showHistory&&!preview?entries:entries.slice(0,3);
 return <>{!preview&&<section className="pf-surface p-4 min-w-0 pf-diary-chart" aria-label="Food diary last 7 days"><h3 className="text-base font-bold">Last 7 days</h3><p className="text-xs text-gray-600 mb-2">Logged food diary calories</p><div className="grid grid-cols-7 gap-1 items-end h-28">{daily.map(d=><div key={d.date} className="min-w-0 flex flex-col items-center h-full justify-end"><span className="text-[10px] tabular-nums">{d.kcal===null?'—':Math.round(d.kcal)}</span><div className="flex-1 w-full flex items-end bg-gray-100 mt-1 rounded-t overflow-hidden"><div className="w-full bg-gradient-to-t from-[#A16207] to-[#FFC809]" style={{height:d.kcal===null?'0%':d.kcal/max*100+'%'}}/></div><span className="text-[10px] text-gray-600">{dayShort(d.date)}</span></div>)}</div><p className="text-[11px] mt-2 text-gray-600">{error?'Food diary unavailable':!ready?'Loading diary…':valid.length?Math.round(valid.reduce((n,d)=>n+d.kcal!,0)/valid.length)+' kcal average on '+valid.length+' days with known meal values':'No days with complete calorie values'} · logged meals only</p></section>}<section className="pf-surface p-3 sm:p-4 min-w-0 pf-diary-list" aria-label="Recent food log">
   <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-bold">Recent food log</h3>{!preview&&entries.length>3&&<button type="button" onClick={onToggle} aria-expanded={showHistory} className="min-h-[44px] text-xs font-semibold">{showHistory?'Show less':'View all ('+entries.length+')'}</button>}</div>
   {error?<p role="alert" className="text-xs text-red-700">{error}</p>:!ready?<p role="status" className="text-xs text-gray-600">Loading diary…</p>:!entries.length?<p className="text-xs text-gray-600 py-2">No meals recorded yet.</p>:<>

   <ul className="divide-y divide-gray-100">{rows.map(entry=><li key={entry.id} className="flex gap-2 items-start py-2 min-w-0"><FoodIllustration name={(byEntry.get(entry.id)??[]).map(i=>i.name).join(' ')||entry.description}/><div className="min-w-0 flex-1"><p className="text-xs font-semibold break-words">{entry.description}</p><p className="text-[11px] text-gray-600">{entry.date}</p>{(byEntry.get(entry.id)??[]).map(i=><p key={i.id} className="text-[11px] text-gray-600 break-words">{i.name} · {i.kcal??'Unknown'} kcal · {i.protein??'Unknown'} g protein</p>)}</div></li>)}</ul></>}
 </section></>;
}
