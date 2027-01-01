import { describe,it,expect } from 'vitest';
import { createClientProfile } from '../clients';
import { weeklyProgress } from '../progressIntegrity';
import { assessmentWeekFor, compareAssessments, saveAssessment } from '../assessments';
import type { Workout } from '../../types';
const profile=()=>createClientProfile({name:'QA',email:'qa@example.invalid',phaseNumber:1,phaseName:'Reposition'});
const workout=(date:string,status:Workout['status']):Workout=>({id:'qa-'+date,title:'QA workout',focus:'',date,status,blocks:[]});

describe('progress data integrity',()=>{
  it('does not invent workouts or a completion rate without scheduled sessions',()=>{
    expect(weeklyProgress(profile(),'2026-11-25').every(w=>w.completed===0&&w.scheduled===0&&w.percent===null)).toBe(true);
  });
  it('counts due sessions only, including actual zero adherence and excluding future workouts',()=>{
    const c={...profile(),workouts:[workout('2026-11-16','completed'),workout('2026-11-23','completed'),workout('2026-11-24','planned'),workout('2026-11-27','planned')]};
    expect(weeklyProgress(c,'2026-11-25',2)).toEqual([
      {from:'2026-11-16',to:'2026-11-22',completed:1,scheduled:1,percent:100},
      {from:'2026-11-23',to:'2026-11-25',completed:1,scheduled:2,percent:50}
    ]);
    expect(weeklyProgress({...c,workouts:[workout('2026-11-24','planned')]},'2026-11-25',1)[0].percent).toBe(0);
  });
  it('assessment week shown while assessing matches the saved snapshot week',()=>{
    const c=profile();
    const values={inBody:c.inBody,rom:c.rom,priTests:[],gaitPosture:[],strengthTests:[],videos:[]};
    expect(assessmentWeekFor(c,'2026-11-01')).toBe(0);
    const first=saveAssessment(c,values,'2026-11-01');
    expect(assessmentWeekFor(first,'2026-11-29')).toBe(4);
    const later=saveAssessment(first,values,'2026-11-29');
    expect(later.assessments!.find(a=>a.date==='2026-11-29')!.week).toBe(4);
    // Re-saving the first day itself still shows week 0.
    expect(assessmentWeekFor(later,'2026-11-01')).toBe(0);
  });
  it('does not infer asymmetry from an unrecorded side, but preserves measured perfect symmetry',()=>{
    const c=profile();
    const values={inBody:c.inBody,rom:c.rom,priTests:[],gaitPosture:[],strengthTests:[],videos:[]};
    const first=saveAssessment(c,{...values,rom:[{...c.rom[0],left:30,right:0}]},'2026-11-01');
    const second=saveAssessment(first,{...values,rom:[{...c.rom[0],left:30,right:30}]},'2026-11-08');
    const row=compareAssessments(second.assessments![0],second.assessments![1]).find(r=>r.key.endsWith(':asym'));
    expect(row).toMatchObject({before:null,after:0});
  });
  it('does not treat negative or missing body measurements as measured progress',()=>{
    const c=profile();
    const a=saveAssessment(c,{inBody:{...c.inBody,weight:-2},rom:c.rom,priTests:[],gaitPosture:[],strengthTests:[],videos:[]},'2026-11-01').assessments![0];
    expect(compareAssessments(a,a).find(r=>r.key==='body:weight')).toMatchObject({before:null,after:null});
  });
});
