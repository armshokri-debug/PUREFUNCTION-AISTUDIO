import type { ClientProfile, ClientSection } from '../types';
import { addDays, estimated1RM, startOfWeek, todayISO } from './workouts';

export const ASSESSMENT_INTERVAL_DAYS = 28;
export type AttentionReason = {
  code: 'pain' | 'missed' | 'assessment' | 'adherence' | 'no_program' | 'strength' | 'access';
  label: string;
  severity: 'urgent' | 'review';
  section: ClientSection;
};

export function assessmentReview(client: ClientProfile, today = todayISO()) {
  const last = (client.assessments ?? []).filter(a => a.date <= today && /^\d{4}-\d{2}-\d{2}$/.test(a.date)).map(a => a.date).sort().at(-1);
  if (!last) return { label: 'Initial assessment needed', due: true, date: null };
  const date = addDays(last, ASSESSMENT_INTERVAL_DAYS);
  const due = date <= addDays(today, 5);
  return { label: date < today ? 'Assessment overdue' : date === today ? 'Assessment due today' : due ? 'Assessment due soon' : 'Next review', due, date };
}

/** Same exercise, completed weighted sets, three distinct dates in the last 28 days.
 * A >=10% fall across two consecutive declines is a review cue, never a diagnosis.
 */
export function decliningStrength(client: ClientProfile, today = todayISO()): {name:string;drop:number}|null {
  const series = new Map<string,{name:string;dates:Map<string,number>}>();
  for (const w of client.workouts ?? []) {
    if (w.status !== 'completed' || w.date < addDays(today,-27) || w.date > today) continue;
    for (const b of w.blocks) {
      if (!b.exerciseId) continue;
      const sets = b.loggedSets.filter(s => s.completed && typeof s.kg==='number' && Number.isFinite(s.kg) && s.kg>0 && typeof s.reps==='number' && Number.isFinite(s.reps) && s.reps>0 && s.reps<=10 && Number.isInteger(s.reps));
      if (!sets.length) continue;
      const best = Math.max(...sets.map(s=>estimated1RM(s.kg!,s.reps!)));
      if (!Number.isFinite(best)||best<=0) continue;
      const row=series.get(b.exerciseId)??{name:b.name,dates:new Map<string,number>()};
      row.dates.set(w.date,Math.max(best,row.dates.get(w.date)??0));
      series.set(b.exerciseId,row);
    }
  }
  let result:{name:string;drop:number}|null=null;
  for(const row of series.values()){
    const last=[...row.dates].sort(([a],[b])=>a.localeCompare(b)).slice(-3).map(([,v])=>v);
    if(last.length!==3||!(last[0]>last[1]&&last[1]>last[2]))continue;
    const drop=(last[0]-last[2])/last[0]*100;
    if(drop>=10&&(!result||drop>result.drop))result={name:row.name,drop};
  }
  return result;
}

export function coachDashboard(clients: readonly ClientProfile[],today = todayISO(),joinedIds?:ReadonlySet<string>,cloudMode=false) {
  const roster=clients.filter(c=>!c.archived&&!c.isTestClient);
  const accountStatusKnown=!cloudMode||joinedIds!==undefined;
  let completed=0,scheduled=0,assessmentDue=0,pending=0;
  const attention: {client:ClientProfile; reasons:AttentionReason[]; urgent:boolean}[]=[];
  for (const c of roster) {
    const reasons:AttentionReason[]=[];
    const workouts=c.workouts??[];
    const joined=accountStatusKnown&&(joinedIds===undefined||joinedIds.has(c.id));
    const assessment=assessmentReview(c,today);
    if (assessment.due) assessmentDue++;
    if (joined) {
      const due=workouts.filter(w=>w.date>=startOfWeek(today)&&w.date<=today);
      const done=due.filter(w=>w.status==='completed').length;
      completed+=done; scheduled+=due.length;
      const pain=workouts.filter(w=>w.date>=addDays(today,-13)&&w.date<=today).sort((a,b)=>b.date.localeCompare(a.date)).flatMap(w=>w.blocks).find(b=>b.pain===true);
      if(pain) reasons.push({code:'pain',label:'Pain reported · '+pain.name,severity:'urgent',section:'exercises'});
      const missed=workouts.filter(w=>(w.date>=addDays(today,-13)&&w.date<today&&w.status!=='completed')||(w.date===today&&w.status==='missed')).length;
      if(missed) reasons.push({code:'missed',label:missed+' missed '+(missed===1?'workout':'workouts'),severity:'urgent',section:'exercises'});
      // Today's not-yet-completed planned session is not treated as missed or low adherence.
      const elapsed=due.filter(w=>w.date<today||w.status==='completed'||w.status==='missed');
      const elapsedDone=elapsed.filter(w=>w.status==='completed').length;
      if(elapsed.length>=2&&elapsedDone/elapsed.length<0.5&&!missed) reasons.push({code:'adherence',label:elapsedDone+'/'+elapsed.length+' elapsed workouts completed',severity:'review',section:'exercises'});
      if(!workouts.some(w=>w.date>=today&&w.status==='planned')&&!workouts.some(w=>w.date===today&&w.status==='completed')) reasons.push({code:'no_program',label:'No upcoming workout',severity:'review',section:'exercises'});
      const decline=decliningStrength(c,today);
      if(decline) reasons.push({code:'strength',label:'Estimated strength down '+Math.round(decline.drop)+'% · '+decline.name,severity:'review',section:'progression'});
    } else if(accountStatusKnown) { pending++; reasons.push({code:'access',label:'Account not activated',severity:'review',section:'exercises'}); }
    if(assessment.due) reasons.push({code:'assessment',label:assessment.label,severity:'review',section:'assessment'});
    if(reasons.length)attention.push({client:c,reasons,urgent:reasons.some(r=>r.severity==='urgent')});
  }
  attention.sort((a,b)=>Number(b.urgent)-Number(a.urgent)||b.reasons.filter(r=>r.severity==='urgent').length-a.reasons.filter(r=>r.severity==='urgent').length||a.client.name.localeCompare(b.client.name)||a.client.id.localeCompare(b.client.id));
  return {activeCount:roster.length,accountStatusKnown,completed,scheduled,adherence:scheduled?Math.round(completed/scheduled*100):null,assessmentDue,pending,attention};
}
