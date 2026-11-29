import React, { useMemo } from 'react';
import { ArrowUpRight, CalendarDays, ClipboardCheck, Dumbbell, TrendingUp, Utensils } from 'lucide-react';
import type { ClientProfile, ClientSection } from '../../types';
import { loggedExercises, strengthSeries, linearTrend } from '../../lib/trends';
import { addDays, startOfWeek, todayISO, formatDate, parseISODate } from '../../lib/workouts';
import { roundLb, formatWeight } from '../../lib/units';
import { assessmentReview } from '../../lib/coachDashboard';
import { LineChart } from '../LineChart';
import { FoodDiary } from '../FoodDiary';

/** Read-only client overview. All values derive from the current client's records.
 * No generated health scores, trends, media, or assumed nutritional consumption.
 */
export function ClientOverview({client,onSelect}:{client:ClientProfile;onSelect:(s:ClientSection)=>void}){
  const today=todayISO();
  const start=startOfWeek(today);
  const history=useMemo(()=>({...client,workouts:(client.workouts??[]).filter(w=>w.date<=today)}),[client,today]);
  const lifts=useMemo(()=>loggedExercises(history).slice(0,3).map(l=>({...l,points:strengthSeries(history,l.id).e1rm.filter(p=>Number.isFinite(p.value)&&p.value>0)})).filter(l=>l.points.length).sort((a,b)=>b.points.at(-1)!.date.localeCompare(a.points.at(-1)!.date)||b.points.length-a.points.length),[history]);
  const lift=lifts[0];
  const points=(lift?.points??[]).map(p=>({...p,value:roundLb(p.value)}));
  const latest=points.at(-1);
  const trend=linearTrend(points);
  const change=trend&&points[0].value>0?trend.total/points[0].value*100:null;
  const assessments=[...(client.assessments??[])].filter(a=>a.date<=today).sort((a,b)=>a.date.localeCompare(b.date));
  const assessment=assessments.at(-1);
  const review=assessmentReview(client,today);
  const n=client.nutrition;
  const target=typeof n?.calories==='number'&&n.calories>0&&Number.isFinite(n.calories)?n.calories:null;
  const macros=[['Protein',n?.protein],['Carbs',n?.carbs],['Fat',n?.fat]] as const;
  const macroTotal=macros.reduce((total,[,v])=>total+(typeof v==='number'&&v>0&&Number.isFinite(v)?v:0),0);
  const days=Array.from({length:7},(_,i)=>addDays(start,i));
  const week=days.map(date=>({date,workout:(client.workouts??[]).find(w=>w.date===date)}));
  const open=(section:ClientSection,label:string,dark=false)=><button type="button" aria-label={label} onClick={()=>onSelect(section)} className={`min-h-[44px] inline-flex shrink-0 items-center gap-1 rounded-full px-3 text-xs font-semibold cursor-pointer ${dark?'bg-white/10 text-white hover:bg-white/20':'bg-gray-100 text-[#111827] hover:bg-[#FFF4CF]'}`}>View <ArrowUpRight className="w-3.5 h-3.5"/></button>;
  return <div className="pf-overview-grid grid grid-cols-1 gap-2.5 mt-3 min-w-0" data-pf-client-overview>
    <section aria-label="Client performance preview" className="pf-hero p-3 sm:p-4 min-w-0">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0"><TrendingUp className="w-4 h-4 text-[#FFC809] shrink-0"/><h3 className="text-xs uppercase tracking-[.12em] font-semibold text-white">Performance trend</h3></div>
        {open('progression','View client progression',true)}
      </div>
      <div className="grid grid-cols-1 gap-2 items-center">
        <div className="min-w-0">
          <p className="pf-hero-title text-xl sm:text-2xl font-bold break-words">{lift?.name??'Strength'}</p>
          <p className="pf-muted text-xs mt-1">Estimated 1RM · recorded sets</p>
          {latest?<><p className="pf-hero-value text-2xl sm:text-3xl font-bold tabular-nums mt-3">{latest.value} <span className="text-lg">lb</span></p>
          <p className="pf-muted text-xs mt-1">{change===null?'One recorded measurement':`${change>=0?'+':''}${change.toFixed(1)}% since first measurement`}</p></>:<p className="pf-muted text-sm py-4">No logged strength measurements yet.</p>}
        </div>
        {points.length>1?<LineChart points={points} unit="lb" label={lift!.name+' overview'} theme="dark" color="#FFC809"/>:<div className="rounded-xl border border-white/10 py-2 px-3 text-center pf-muted text-xs">{latest?'Trend appears after the next measured session.':'Progress will appear after completed weighted sets are logged.'}</div>}
      </div>
      {lifts.length>1&&<div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-3 border-t border-white/10 pt-3">{lifts.slice(1,3).map(l=><div key={l.id} className="flex justify-between items-center gap-2 text-xs min-w-0"><span className="pf-muted truncate">{l.name}</span><span className="font-semibold text-white shrink-0">{formatWeight(l.points.at(-1)!.value)}</span></div>)}</div>}
    </section>
    <section className="pf-surface p-3 sm:p-4 min-w-0" aria-label="Client weekly workout preview">
      <div className="flex items-center justify-between gap-2 mb-2"><h3 className="font-semibold text-sm flex items-center gap-2"><CalendarDays className="w-4 h-4 text-[#9A6500]"/>Workout plan</h3>{open('exercises','View client workout plan')}</div>
      <div className="pf-preview-week grid grid-cols-4 gap-1.5">
        {week.map(({date,workout})=><div key={date} className={`min-w-0 rounded-xl border px-1.5 py-2 text-center ${date===today?'bg-[#FFF4CF] border-[#E8B400]':'bg-[#F7F8FA] border-gray-100'}`}>
          <div className="text-[11px] font-semibold">{parseISODate(date).toLocaleDateString('en-US',{weekday:'short'})} {parseISODate(date).getDate()}</div>
          <div className="flex justify-center my-1"><Dumbbell className={`w-4 h-4 ${workout?'text-[#9A6500]':'text-gray-400'}`}/></div>
          <p className="text-[11px] break-words font-medium leading-tight line-clamp-2">{workout?(workout.title||'Workout'):'Rest'}</p>
          {workout&&<p className="text-[10px] mt-1 text-gray-600">{workout.blocks.length} exercises</p>}
          {date===today&&<p className="text-[10px] font-semibold mt-1 text-[#854D0E]">Today</p>}
        </div>)}
      </div>
    </section>
    <div className="contents">
      <section className="pf-surface p-3 sm:p-4 min-w-0" aria-label="Client assessment preview">
        <div className="flex items-center justify-between gap-1"><h3 className="font-semibold text-sm flex items-center gap-2"><ClipboardCheck className="w-4 h-4 text-[#9A6500]"/>Assessment snapshot</h3>{open('assessment','View client assessment')}</div>
        <p className="text-2xl font-bold mt-2 tabular-nums">{assessments.length}<span className="text-xs font-medium text-gray-600 ml-1"> completed</span></p>
        <p className="text-xs text-gray-600 mt-1">{assessment?'Latest · '+formatDate(assessment.date):'No completed assessment'}</p>
        <p className="text-xs mt-2 font-semibold text-[#92400E]">{review.label}{review.date?' · '+formatDate(review.date):''}</p>
      </section>
      <section className="pf-surface p-3 sm:p-4 min-w-0" aria-label="Client nutrition targets preview">
        <div className="flex items-center justify-between gap-1"><h3 className="font-semibold text-sm flex items-center gap-2"><Utensils className="w-4 h-4 text-[#9A6500]"/>Nutrition targets</h3>{open('nutrition','View client nutrition')}</div>
        <div className="mt-2 flex items-center gap-3 min-w-0">
          <div className="w-[82px] h-[82px] rounded-full border-[6px] border-[#F3D475] bg-[#FFFDF4] flex flex-col items-center justify-center shrink-0"><span className="text-lg font-bold tabular-nums">{target??'—'}</span><span className="text-[10px] text-gray-600">kcal target</span></div>
          <div className="flex-1 min-w-0 space-y-2">{macros.map(([label,v])=><div key={label}><div className="flex justify-between gap-1 text-xs"><span>{label}</span><span className="font-semibold">{typeof v==='number'&&Number.isFinite(v)&&v>0?v+' g':'—'}</span></div><div className="h-1 rounded-full bg-gray-100 mt-1"><div className="h-full rounded-full bg-[#FFC809]" style={{width:`${typeof v==='number'&&v>0&&Number.isFinite(v)&&macroTotal>0?v/macroTotal*100:0}%`}}/></div></div>)}</div>
        </div>
        <p className="text-[11px] text-gray-600 mt-2">Prescribed daily targets · bars show relative target grams, not consumption.</p>
      </section>
    </div>
    <div className="pf-overview-food min-w-0"><FoodDiary key={client.id} clientId={client.id} readOnly compact preview /></div>
  </div>;
}
