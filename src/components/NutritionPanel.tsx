import React from 'react';
import { FoodDiary } from './FoodDiary';
import { formatWeight } from '../lib/units';
import { ClientProfile, NutritionLogDay, NutritionPlan } from '../types';
import { addDays, dayShort, formatDate, todayISO } from '../lib/workouts';

const TARGETS: { key: keyof NutritionPlan; label: string; unit: string; step?: number }[] = [
  { key: 'calories', label: 'Calories', unit: 'kcal' },
  { key: 'protein', label: 'Protein', unit: 'g' },
  { key: 'carbs', label: 'Carbs', unit: 'g' },
  { key: 'fat', label: 'Fat', unit: 'g' },
  { key: 'waterL', label: 'Water', unit: 'L', step: 0.1 }
];

const num = (v: string) => (v === '' ? undefined : Number(v));

export function upsertLog(plan: NutritionPlan, day: NutritionLogDay): NutritionPlan {
  const log = (plan.log ?? []).filter((d) => d.date !== day.date);
  return { ...plan, log: [...log, day].sort((a, b) => a.date.localeCompare(b.date)).slice(-120) };
}

/** Coach: targets, meal plan and the client's last 7 days. */
export const NutritionPanel: React.FC<{ client: ClientProfile; onUpdateClient: (c: ClientProfile) => void }> = ({ client, onUpdateClient }) => {
  const plan = client.nutrition ?? {};
  const set = (patch: Partial<NutritionPlan>) => onUpdateClient({ ...client, nutrition: { ...plan, ...patch } });
  const today = todayISO();
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i - 6));
  const logOf = (d: string) => plan.log?.find((x) => x.date === d);

  const positive = (v: unknown): v is number => typeof v==='number' && Number.isFinite(v) && v>0;
  const macros=[['Protein',plan.protein],['Carbs',plan.carbs],['Fat',plan.fat]] as const;
  const total=macros.reduce((a,[,v])=>a+(positive(v)?v:0),0);
  const values=days.map(d=>({date:d,value:logOf(d)?.calories}));
  const logged=values.filter(v=>typeof v.value==='number'&&Number.isFinite(v.value)&&v.value>=0);
  const max=Math.max(1,positive(plan.calories)?plan.calories:0,...logged.map(v=>v.value!));
  const body=client.inBody;
  return (
    <div className="pf-nutrition-grid grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3 min-w-0">
      <section className="pf-surface p-4 min-w-0">
        <h3 className="text-base font-bold mb-3">Nutrition targets</h3>
        <div className="flex items-center gap-3">
          <div className="w-24 h-24 rounded-full border-[8px] border-[#FFC809] bg-[#FFFDF5] shrink-0 flex flex-col items-center justify-center">
            <span className="text-lg font-bold tabular-nums">{positive(plan.calories)?plan.calories:'—'}</span><span className="text-xs text-gray-600">kcal target</span>
          </div>
          <div className="flex-1 min-w-0 space-y-2">{macros.map(([label,v])=><div key={label}><div className="flex justify-between gap-1 text-xs"><span>{label}</span><strong>{positive(v)?v+' g':'—'}</strong></div><div className="h-1.5 bg-gray-100 rounded-full mt-1"><div className="h-full bg-[#FFC809] rounded-full" style={{width:positive(v)&&total?v/total*100+'%':'0%'}}/></div></div>)}</div>
        </div>
        <p className="text-[11px] text-gray-600 mt-2">Prescribed targets · relative macro grams</p>
        <div className="grid grid-cols-3 gap-1 bg-gray-50 rounded-xl p-2 mt-3 text-center text-xs"><div>Weight<strong className="block mt-1">{positive(body?.weight)?formatWeight(body.weight):'—'}</strong></div><div>Body fat<strong className="block mt-1">{positive(body?.bodyFatPercent)?body.bodyFatPercent+'%':'—'}</strong></div><div>Muscle<strong className="block mt-1">{positive(body?.skeletalMuscleMass)?formatWeight(body.skeletalMuscleMass):'—'}</strong></div></div>
      </section>
      <section className="pf-surface p-4 min-w-0">
        <h3 className="text-base font-bold mb-3">Daily targets</h3>
        <div className="grid grid-cols-2 gap-2">{TARGETS.map(t=><label key={t.key} className="min-w-0 rounded-xl border border-gray-200 bg-[#F7F8FA] p-2"><span className="text-xs text-gray-600">{t.label}</span><div className="flex items-center gap-1"><input aria-label={t.label+' target'} type="number" min="0" step={t.step??1} inputMode="decimal" value={(plan[t.key] as number|undefined)??''} onChange={e=>{const value=num(e.target.value);if(value===undefined||(Number.isFinite(value)&&value>=0))set({[t.key]:value} as Partial<NutritionPlan>);}} className="min-w-0 w-full min-h-[44px] text-sm font-semibold bg-transparent"/><span className="text-xs text-gray-500">{t.unit}</span></div></label>)}</div>
      </section>
      <section className="pf-surface p-4 min-w-0">
        <h3 className="text-base font-bold">Last 7 days</h3><p className="text-xs text-gray-600 mb-3">Daily check-in calories · separate from food diary</p>
        <div className="grid grid-cols-7 gap-1.5 items-end h-24">{values.map(({date,value})=><div className="min-w-0 flex flex-col items-center justify-end h-full" key={date}><div className="text-[10px] tabular-nums">{typeof value==='number'&&Number.isFinite(value)&&value>=0?value:'—'}</div><div className="w-full flex-1 flex items-end bg-gray-100 rounded-t-md overflow-hidden mt-1"><div className="w-full rounded-t-md bg-gradient-to-t from-[#A16207] to-[#FFC809]" style={{height:typeof value==='number'&&Number.isFinite(value)&&value>=0?value/max*100+'%':'0%'}}/></div><span className="text-[10px] text-gray-600 mt-1">{dayShort(date)}</span></div>)}</div>
        <p className="text-xs text-gray-600 mt-2">{logged.length?Math.round(logged.reduce((a,v)=>a+v.value!,0)/logged.length)+' kcal average · '+logged.length+' logged days':'No calorie check-ins recorded'}</p>
        <details className="mt-2 text-xs"><summary className="min-h-[44px] flex items-center font-semibold cursor-pointer">Protein, water &amp; daily notes</summary><div className="divide-y divide-gray-100">{days.map(d=>{const l=logOf(d);return <div key={d} className="py-2 break-words"><strong>{dayShort(d)} · {formatDate(d)}</strong><p className="text-gray-600">{l?[l.protein!=null?'Protein '+l.protein+' g':null,l.waterL!=null?'Water '+l.waterL+' L':null,l.note].filter(Boolean).join(' · ')||'No protein or water recorded':'Not logged'}</p></div>})}</div></details>
      </section>
      <div className="min-w-0"><FoodDiary key={client.id} clientId={client.id} readOnly compact /></div>
      <section className="pf-surface p-4 min-w-0"><label className="block"><span className="text-base font-bold">Meal plan</span><textarea value={plan.mealPlan??''} onChange={e=>set({mealPlan:e.target.value})} rows={4} placeholder="Meal plan" className="mt-3 w-full border border-gray-200 rounded-xl px-3 py-2 text-sm resize-y"/></label></section>
      <section className="pf-surface p-4 min-w-0"><label className="block"><span className="text-base font-bold">Coach note</span><textarea value={plan.coachNote??''} onChange={e=>set({coachNote:e.target.value})} rows={4} placeholder="Coach note" className="mt-3 w-full border border-[#F0DF9D] bg-[#FFFDF5] rounded-xl px-3 py-2 text-sm resize-y"/></label></section>
    </div>
  );
};

/** Client: today's protein and water, logged in one tap. */
export const NutritionTodayCard: React.FC<{ client: ClientProfile; onUpdateClient: (c: ClientProfile) => void }> = ({ client, onUpdateClient }) => {
  const plan = client.nutrition;
  if (!plan || (!plan.protein && !plan.waterL && !plan.mealPlan)) return null;
  const today = todayISO();
  const l: NutritionLogDay = plan.log?.find((x) => x.date === today) ?? { date: today };
  const save = (patch: Partial<NutritionLogDay>) => onUpdateClient({ ...client, nutrition: upsertLog(plan, { ...l, ...patch }) });
  const bump = (key: 'protein' | 'waterL', by: number) => save({ [key]: Math.max(0, Math.round(((l[key] ?? 0) + by) * 10) / 10) });
  const row = (key: 'protein' | 'waterL', label: string, unit: string, target: number | undefined, step: number) =>
    target ? (
      <div className="py-2.5">
        <div className="flex items-center justify-between text-sm">
          <span className="font-semibold text-[#111827]">{label}</span>
          <span className="tabular-nums text-gray-600">
            <b className="text-[#111827]">{l[key] ?? 0}</b> / {target} {unit}
          </span>
        </div>
        <div className="flex items-center gap-2 mt-2">
          <div className="flex-1 h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className="h-2 bg-[#FFC809] rounded-full" style={{ width: `${Math.min(100, ((l[key] ?? 0) / target) * 100)}%` }} />
          </div>
          <button onClick={() => bump(key, -step)} aria-label={`Less ${label}`} className="w-8 h-8 rounded-full border border-gray-200 text-sm font-bold cursor-pointer">−</button>
          <button onClick={() => bump(key, step)} aria-label={`More ${label}`} className="w-8 h-8 rounded-full bg-[#111827] text-white text-sm font-bold cursor-pointer">+</button>
        </div>
      </div>
    ) : null;
  return (
    <section className="bg-white rounded-[28px] border border-gray-100 shadow-[0_2px_14px_rgba(0,0,0,0.04)] p-4 sm:p-5 mb-4">
      <h2 className="text-sm font-bold text-[#111827]">Nutrition today</h2>
      {row('protein', 'Protein', 'g', plan.protein, 10)}
      {row('waterL', 'Water', 'L', plan.waterL, 0.25)}
      {(plan.mealPlan || plan.coachNote) && (
        <details className="mt-1">
          <summary className="text-xs font-semibold text-gray-600 cursor-pointer">Meal plan & coach note</summary>
          {plan.mealPlan && <p className="text-sm text-gray-700 whitespace-pre-wrap mt-2">{plan.mealPlan}</p>}
          {plan.coachNote && <p className="text-xs text-gray-500 mt-2">Coach: {plan.coachNote}</p>}
        </details>
      )}
    </section>
  );
};
