import { describe, expect, it } from 'vitest';
import { blankWorkout, cloneWorkout } from '../workouts';
import { durationEnd, previewProgramAssignment, validateTrainingPlan, type TrainerProgram } from '../trainerPrograms';

const source: TrainerProgram = {
  id: 'program-24', name: 'Jump', scope: 'program', createdAt: '2026-12-09',
  days: Array.from({length:24},(_,i) => ({ offset: Math.floor(i/3)*7+(i%3)*2,
    workout: { ...blankWorkout('2026-12-09'), title: 'Session '+(i+1) } })),
};

describe('trainer program planning', () => {
  it('previews exactly 24 ordered slots and preserves occupied date information', () => {
    const rows=previewProgramAssignment(source,{start:'2027-01-04',weekdays:[0,2,4],duration:{value:8,unit:'weeks'}},new Set(['2027-01-06']));
    expect(rows.map(row=>row.workout.title)).toEqual(source.days.map(day=>day.workout.title));
    expect(rows[1]).toMatchObject({date:'2027-01-06',conflict:true});
    expect(rows[23].date).toBe('2027-02-26');
    const copy=cloneWorkout(rows[0].workout,rows[0].date);
    copy.title='Independent workout';
    expect(source.days[0].workout.title).toBe('Session 1');
  });

  it('uses calendar months with end-of-month clamping and rejects a truncated schedule', () => {
    expect(durationEnd('2028-01-31',{value:1,unit:'months'})).toBe('2028-02-29');
    expect(durationEnd('2028-01-31',{value:4,unit:'weeks'})).toBe('2028-02-28');
    expect(() => previewProgramAssignment(source,{start:'2027-01-04',weekdays:[0,2,4],duration:{value:1,unit:'months'}},new Set())).toThrow(/cuts off/);
    expect(() => previewProgramAssignment(source,{start:'2027-01-04',weekdays:[0,2],duration:{value:8,unit:'weeks'}},new Set())).toThrow(/training days/);
  });

  it('distinguishes exact recorded constraints from uncertain coverage', () => {
    const workout={ ...blankWorkout('2027-01-04'), blocks:[{
      id:'a',exerciseId:'squat',name:'Squat',sets:3,reps:'8',loadKg:0,restSec:60,notes:'',loggedSets:[],
    }] };
    const findings=validateTrainingPlan([workout],{goals:[{label:'Jump',patterns:['jump']}], limitations:[
      {kind:'exercise',value:' SQUAT '},{kind:'equipment',value:'Barbell'},
    ]},()=>undefined);
    expect(findings.filter(item=>item.kind==='rule')).toEqual([{kind:'rule',message:'Squat matches recorded exercise limitation “ SQUAT ”.'}]);
    expect(findings.filter(item=>item.kind==='suggestion')).toHaveLength(2);
    expect(workout.blocks[0].sets).toBe(3);
  });
});
