import { describe, expect, it } from 'vitest';
import { assessmentReview, coachDashboard, decliningStrength } from '../coachDashboard';
import { createClientProfile } from '../clients';
import { saveAssessment } from '../assessments';
import type { ClientProfile, Workout, WorkoutBlock } from '../../types';

const today='2026-11-25';
const client=(id:string):ClientProfile=>({...createClientProfile({name:id,email:id+'@example.invalid',phaseNumber:1,phaseName:'Reposition'}),id});
const block=(kg:number, reps=5, completed=true, pain=false):WorkoutBlock=>({id:'b',exerciseId:'squat',name:'Squat',sets:1,reps:'5',loadKg:100,restSec:90,notes:'',loggedSets:[{setNumber:1,kg,reps,completed}],pain});
const workout=(date:string,status:Workout['status'],blocks:WorkoutBlock[]=[]):Workout=>({id:'w-'+date,date,title:'Workout',focus:'',status,blocks});
const assessed=(c:ClientProfile,date:string)=>saveAssessment(c,{inBody:c.inBody,rom:c.rom,priTests:[],gaitPosture:[],strengthTests:[],videos:[]},date);
describe('coach dashboard',()=>{
  it('excludes archived and demo clients and future workouts, ignores stale cached counters',()=>{
    const a={...client('a'),adherenceCompleted:99,adherenceTotal:99,workouts:[workout('2026-11-23','completed'),workout('2026-11-24','missed'),workout('2026-11-25','planned'),workout('2026-11-26','planned')]};
    const b={...client('b'),workouts:[workout('2026-11-23','completed')]};
    const data=coachDashboard([a,b,{...a,id:'archived',archived:true},{...a,id:'demo',isTestClient:true}],today);
    expect(data).toMatchObject({activeCount:2,completed:2,scheduled:4,adherence:50,assessmentDue:2});
    expect(data.attention.map(x=>x.client.id)).toEqual(['a','b']);
    expect(data.attention[0].reasons.find(x=>x.code==='missed')?.label).toBe('1 missed workout');
  });
  it('keeps unknown account status separate and pending invitations out of training alerts',()=>{
    const c={...client('pending'),workouts:[workout('2026-11-24','missed')]};
    const pending=coachDashboard([c],today,new Set(),true);
    expect(pending).toMatchObject({pending:1,scheduled:0,adherence:null,accountStatusKnown:true});
    expect(pending.attention[0].reasons.map(x=>x.code)).toEqual(['access','assessment']);
    const unknown=coachDashboard([c],today,undefined,true);
    expect(unknown).toMatchObject({accountStatusKnown:false,pending:0,adherence:null});
    expect(unknown.attention[0].reasons.map(x=>x.code)).toEqual(['assessment']);
  });
  it('derives the suggested review from saved assessment dates, not stale counters',()=>{
    const c=assessed(client('review'),'2026-11-01');
    expect(assessmentReview({...c,nextAssessmentDays:99},today)).toEqual({label:'Assessment due soon',date:'2026-11-29',due:true});
    expect(assessmentReview(c,'2026-11-30').label).toBe('Assessment overdue');
    expect(assessmentReview(assessed(c,'2026-11-25'),today)).toMatchObject({due:false,date:'2026-12-23'});
    expect(assessmentReview(client('new'),today)).toMatchObject({date:null,due:true});
  });
  it('does not flag planned sessions today or in the future as missed, and flags recent logged pain',()=>{
    const c={...client('pain'),workouts:[workout('2026-11-24','completed',[block(30,5,true,true)]),workout(today,'planned'),workout('2026-11-26','planned')]};
    const data=coachDashboard([c],today);
    expect(data.attention[0].urgent).toBe(true);
    expect(data.attention[0].reasons.map(x=>x.code)).toEqual(['pain','assessment']);
  });
  it('only flags a consistent decline from three distinct dates of completed weighted sets',()=>{
    const c={...client('strength'),workouts:[workout('2026-11-18','completed',[block(100)]),workout('2026-11-21','completed',[block(95)]),workout('2026-11-24','completed',[block(85)])]};
    expect(decliningStrength(c,today)?.name).toBe('Squat');
    expect(decliningStrength(c,today)?.drop).toBeCloseTo(15);
    expect(coachDashboard([c],today).attention[0].reasons.find(x=>x.code==='strength')?.section).toBe('progression');
    expect(decliningStrength({...c,workouts:[...c.workouts.slice(0,2),workout('2026-11-24','planned',[block(80)])]},today)).toBeNull();
    expect(decliningStrength({...c,workouts:[...c.workouts.slice(0,2),workout('2026-11-24','completed',[block(80,15)])]},today)).toBeNull();
    expect(decliningStrength({...c,workouts:[...c.workouts.slice(0,2),workout('2026-11-21','completed',[block(80)])]},today)).toBeNull();
    expect(decliningStrength({...c,workouts:[...c.workouts.slice(0,2),workout('2026-11-24','completed',[block(80,5,false)])]},today)).toBeNull();
    expect(decliningStrength({...c,workouts:[...c.workouts.slice(0,2),workout('2026-11-24','completed',[block(100)])]},today)).toBeNull();
  });
});