import React, { useMemo } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { ClientProfile, ClientSection } from '../../types';
import { CLIENT_WORKSPACE_SECTIONS } from './ClientWorkspaceNavigation';
import { loggedExercises, strengthSeries } from '../../lib/trends';
import { addDays, startOfWeek, todayISO, formatDate, parseISODate } from '../../lib/workouts';
import { formatWeight } from '../../lib/units';
import { assessmentReview } from '../../lib/coachDashboard';
import { useSecureNotes } from '../../cloud/secureNotes';

/** Compact read-only previews. Keep each existing section's action and permission
 * boundary. Private notes are read only from the existing coach-scoped hook. */
export function ClientOverview({client,onSelect}:{client:ClientProfile;onSelect:(s:ClientSection)=>void}){
  const today=todayISO();
  const start=startOfWeek(today);
  const history=useMemo(()=>({...client,workouts:(client.workouts??[]).filter(w=>w.date<=today)}),[client,today]);
  const lift=useMemo(()=>{
    for(const exercise of loggedExercises(history).slice(0,3)){
      const latest=strengthSeries(history,exercise.id).e1rm.filter(p=>Number.isFinite(p.value)&&p.value>0).at(-1);
      if(latest)return {name:exercise.name,value:latest.value,date:latest.date};
    }
    return null;
  },[history]);
  const assessments=(client.assessments??[]).filter(a=>a.date<=today);
  const review=assessmentReview(client,today);
  const {notes,ready,error}=useSecureNotes(client);
  const latestNote=[...notes].sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||b.date.localeCompare(a.date))[0];
  const goals=client.goals??[];
  const target=client.nutrition;
  const valid=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>0;
  const days=Array.from({length:7},(_,i)=>{
    const date=addDays(start,i);
    const workout=(client.workouts??[]).find(w=>w.date===date);
    return {date,workout};
  });
  const done=days.filter(d=>d.workout?.status==='completed').length;
  const scheduled=days.filter(d=>d.workout).length;
  const order:ClientSection[]=['exercises','goals','assessment','notes','progression','nutrition'];
  const descriptions:Record<ClientSection,React.ReactNode>={
    exercises:<><span className="pf-card-stat">{done}/{scheduled} <span>this week</span></span><span className="pf-mini-week" aria-label="Weekly workout schedule">{days.map(({date,workout})=><span key={date} data-today={date===today} data-planned={!!workout} data-done={workout?.status==='completed'} title={formatDate(date)+' · '+(workout?(workout.status==='completed'?'Completed':workout.title||'Workout'):'Rest day')}><span>{parseISODate(date).toLocaleDateString('en-US',{weekday:'narrow'})}</span><i aria-hidden="true"/></span>)}</span></>,
    goals:<><span className="pf-card-stat">{goals.length} <span>{goals.length===1?'goal':'goals'}</span></span><span className="pf-card-detail">{goals[0]?.label??'No goals set'}</span></>,
    assessment:<><span className="pf-card-stat">{assessments.length} <span>completed</span></span><span className="pf-card-detail">{review.label}{review.date?' · '+formatDate(review.date):''}</span></>,
    notes:<>{error?<span className="pf-card-detail">Notes unavailable</span>:!ready?<span className="pf-card-detail">Loading notes…</span>:latestNote?<><span className="pf-card-detail">{latestNote.text}</span><span className="pf-card-meta">{formatDate(latestNote.date)} · {latestNote.shared?'Shared':'Private'}</span></>:<span className="pf-card-detail">No notes yet</span>}</>,
    progression:<>{lift?<><span className="pf-card-stat">{formatWeight(lift.value)} <span>est. 1RM</span></span><span className="pf-card-detail">{lift.name}</span></>:<span className="pf-card-detail">No strength measurements</span>}</>,
    nutrition:<><span className="pf-card-stat">{valid(target?.calories)?target.calories:'—'} <span>kcal target</span></span><span className="pf-card-detail">P {valid(target?.protein)?target.protein+'g':'—'} · C {valid(target?.carbs)?target.carbs+'g':'—'} · F {valid(target?.fat)?target.fat+'g':'—'}</span></>
  };
  return <div className="pf-six-cards mt-2 min-w-0" data-pf-client-overview>
    {order.map(id=>{
      const section=CLIENT_WORKSPACE_SECTIONS.find(s=>s.id===id)!;
      const Icon=section.icon;
      return <button key={id} type="button" data-pf-preview-section={id} aria-label={'Open '+section.label+' preview'} onClick={()=>onSelect(id)} className="pf-section-preview min-w-0 text-left cursor-pointer">
        <span className="pf-preview-heading"><Icon className="w-4 h-4 shrink-0" aria-hidden="true"/><span className="min-w-0">{section.label}</span><ArrowUpRight className="w-3.5 h-3.5 ml-auto shrink-0" aria-hidden="true"/></span>
        <span className="pf-preview-body">{descriptions[id]}</span>
      </button>;
    })}
  </div>;
}
