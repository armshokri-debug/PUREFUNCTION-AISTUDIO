import React, { useMemo } from 'react';
import { CalendarDays, Dumbbell, TrendingUp, Utensils, ChevronRight, Play } from 'lucide-react';
import type { ClientProfile, ClientSection } from '../../types';
import { loggedExercises, strengthSeries, linearTrend, type Point } from '../../lib/trends';
import { addDays, startOfWeek, todayISO, formatDate, parseISODate } from '../../lib/workouts';
import { roundLb } from '../../lib/units';

const valid=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>0;

/** Small display-only chart: actual recorded samples, no invented progress. */
function PerformanceSpark({points,label}:{points:Point[];label:string}){
  const id=React.useId();
  if(points.length<2||points[0].date===points.at(-1)?.date)return <div className="pf-home-empty">{points.length?'Measurements on one date':'No strength measurements yet'}</div>;
  const t=(d:string)=>Date.parse(d+'T12:00:00Z');
  const start=t(points[0].date), span=Math.max(1,t(points.at(-1)!.date)-start);
  const low=Math.min(...points.map(p=>p.value)),high=Math.max(...points.map(p=>p.value));
  const range=Math.max(1,high-low);
  const xy=points.map(p=>[10+(t(p.date)-start)/span*240,82-(p.value-low)/range*64]);
  const line=xy.map(([x,y])=>x+','+y).join(' ');
  return <figure className="min-w-0">
    <svg role="img" aria-label={label+' measured strength trend'} viewBox="0 0 260 100" className="pf-home-spark">
      <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop stopColor="#FFC809" stopOpacity=".30"/><stop offset="100%" stopColor="#FFC809" stopOpacity=".02"/></linearGradient></defs>
      {[18,50,82].map(y=><line key={y} x1="10" x2="250" y1={y} y2={y} stroke="#edf0f3"/>)}
      <polygon points={'10,90 '+line+' 250,90'} fill={'url(#'+id+')'}/>
      <polyline points={line} fill="none" stroke="#DAA400" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round"/>
      {xy.map(([x,y],i)=><circle key={i} cx={x} cy={y} r="3.5" fill="#FFC809" stroke="white" strokeWidth="1.5"><title>{formatDate(points[i].date)}: {points[i].value} lb</title></circle>)}
    </svg>
    <figcaption className="flex justify-between gap-2 text-[10px] text-gray-500"><span>{formatDate(points[0].date)}</span><span>{formatDate(points.at(-1)!.date)}</span></figcaption>
  </figure>;
}

export function ClientOverview({client,onSelect}:{client:ClientProfile;onSelect:(s:ClientSection)=>void}){
  const today=todayISO(), start=startOfWeek(today);
  const history=useMemo(()=>({...client,workouts:(client.workouts??[]).filter(w=>w.date<=today)}),[client,today]);
  const lifts=useMemo(()=>loggedExercises(history).slice(0,3).map(l=>({...l,points:strengthSeries(history,l.id).e1rm.filter(p=>valid(p.value))})).filter(l=>l.points.length).sort((a,b)=>b.points.at(-1)!.date.localeCompare(a.points.at(-1)!.date)||b.points.length-a.points.length),[history]);
  const lift=lifts[0],points=(lift?.points??[]).map(p=>({...p,value:roundLb(p.value)}));
  const latest=points.at(-1),trend=linearTrend(points);
  const change=trend&&points[0].value>0?trend.total/points[0].value*100:null;
  const n=client.nutrition;
  const target=valid(n?.calories)?n.calories:null;
  const macros=[['Protein',n?.protein],['Carbs',n?.carbs],['Fat',n?.fat]] as const;
  const macroTotal=macros.reduce((total,[,v])=>total+(valid(v)?v:0),0);
  const week=Array.from({length:7},(_,i)=>{const date=addDays(start,i);return {date,workout:(client.workouts??[]).find(w=>w.date===date)}});
  return <div className="pf-reference-overview min-w-0" data-pf-client-overview>
    <section className="pf-surface pf-reference-card" aria-label="Client weekly workout preview">
      <header className="pf-reference-card-header"><h3><CalendarDays aria-hidden="true"/>Workout Plan</h3><span className="pf-reference-tag">This week</span></header>
      <div className="pf-home-week" aria-label="Seven-day workout schedule">
        {week.map(({date,workout})=><div key={date} className="pf-home-day" data-today={date===today} data-workout={!!workout} title={formatDate(date)+' · '+(workout?(workout.title||'Workout'):'Rest')}>
          <span className="font-semibold">{parseISODate(date).toLocaleDateString('en-US',{weekday:'short'})}</span>
          <Dumbbell aria-hidden="true" className="w-4 h-4"/>
          <span>{workout?'Train':'Rest'}</span>
        </div>)}
      </div>
      <button type="button" aria-label="View client workout plan" onClick={()=>onSelect('exercises')} className="pf-gold-action pf-glass-button pf-reference-workout-action min-h-[44px] w-full flex items-center justify-center gap-2 text-sm font-semibold border cursor-pointer"><Play className="w-4 h-4" aria-hidden="true"/>Open Workout</button>
    </section>
    <section aria-label="Client performance preview" className="pf-surface pf-reference-card">
      <header className="pf-reference-card-header"><h3><TrendingUp aria-hidden="true"/>Performance</h3>{change!==null&&<span className={'pf-reference-tag '+(change>0?'pf-positive':change<0?'pf-negative':'')}>{change>0?'+':''}{change.toFixed(1)}%</span>}</header>
      <div className="pf-reference-chart-button">
        <PerformanceSpark points={points} label={lift?.name??'Strength'}/>
        <button type="button" aria-label="View client progression" onClick={()=>onSelect('progression')} className="pf-reference-stat min-h-[44px] cursor-pointer text-left"><span className="min-w-0"><strong>{lift?.name??'Strength'}</strong><small>Est. 1RM{change!==null?' · recorded period':''}</small></span><b>{latest?latest.value+' lb':'—'}</b></button>
      </div>
    </section>
    <section className="pf-surface pf-reference-card" aria-label="Client nutrition targets preview">
      <header className="pf-reference-card-header"><h3><Utensils aria-hidden="true"/>Nutrition Summary</h3><span className="pf-reference-tag">Daily</span></header>
      <button type="button" aria-label="View client nutrition" onClick={()=>onSelect('nutrition')} className="pf-reference-nutrition cursor-pointer">
        <span className="pf-reference-ring"><b>{target??'—'}</b><small>kcal target</small></span>
        <span className="pf-reference-macros">{macros.map(([label,v])=><span key={label}><span><span>{label}</span><b>{valid(v)?v+' g':'—'}</b></span><span className="pf-reference-track"><span style={{width:(valid(v)&&macroTotal?v/macroTotal*100:0)+'%'}}/></span></span>)}</span>
      </button>
      <p className="text-[10px] text-gray-500 mt-auto">Prescribed targets · relative macro grams</p>
    </section>
  </div>;
}
