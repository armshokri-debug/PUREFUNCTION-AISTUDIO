import { describe,expect,it,vi } from 'vitest';
import { fetchWorkoutCoachLabels,safeCoachFirstName } from '../workoutCoachLabels';

const fake = (result: unknown) => ({ rpc: vi.fn(async () => result) });
describe('read-only workout attribution', () => {
  it('only accepts scoped workout IDs and safe display names', async () => {
    const client = fake({ data: [{id:'w1',createdBy:'Alex Smith',updatedBy:'alex@example.com',completedBy:'Sara'}],error:null });
    expect(await fetchWorkoutCoachLabels(client as never,'c1',['w1','w1'])).toEqual([
      {id:'w1',createdBy:'Alex',updatedBy:null,completedBy:'Sara'}
    ]);
    expect(client.rpc).toHaveBeenCalledWith('pf_workout_coach_labels',{p_client:'c1',p_workouts:['w1']});
    expect(await fetchWorkoutCoachLabels(client as never,'c1',['w1'],false)).toEqual([
      {id:'w1',createdBy:'Alex Smith',updatedBy:null,completedBy:'Sara'}
    ]);
  });
  it('never renders an unrequested record, duplicate or additional payload', async () => {
    const row = {id:'w1',createdBy:'Alex',updatedBy:null,completedBy:null};
    for (const data of [[{...row,id:'other'}],[row,row],[{...row,email:'private@example.com'}]]) {
      expect(await fetchWorkoutCoachLabels(fake({data,error:null}) as never,'c1',['w1'])).toEqual([]);
    }
  });
  it('fails closed on absent RPC, permission loss and excessive request size', async () => {
    for (const code of ['PGRST202','42501']) {
      expect(await fetchWorkoutCoachLabels(fake({data:null,error:{code}}) as never,'c1',['w1'])).toEqual([]);
    }
    const client = fake({data:[],error:null});
    expect(await fetchWorkoutCoachLabels(client as never,'c1',Array.from({length:101},(_,i)=>'w'+i))).toEqual([]);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(safeCoachFirstName('123456')).toBeNull();
    expect(safeCoachFirstName('coach@example.test')).toBeNull();
    expect(safeCoachFirstName('آرمین شکری')).toBe('آرمین');
  });
});
