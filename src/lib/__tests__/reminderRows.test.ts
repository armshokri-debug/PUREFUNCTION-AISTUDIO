import { describe,expect,it,vi } from 'vitest';
import { readReminderRows } from '../../../supabase/functions/daily-reminders/read-rows';
describe('reminder roster',()=>{
  const rows=Array.from({length:1201},(_,i)=>({id:String(i).padStart(5,'0')}));
  it('reads all pages beyond the REST row cap',async()=>{
    const read=vi.fn(async(after:string|null,limit:number,count:boolean)=>({data:rows.filter(r=>after===null||r.id>after).slice(0,limit),count:count?rows.length:null}));
    expect(await readReminderRows(read)).toEqual({data:rows});
    expect(read).toHaveBeenCalledTimes(3);
  });
  it('rejects a partial scan and count above the bounded ceiling',async()=>{
    const read=vi.fn().mockResolvedValueOnce({data:rows.slice(0,500),count:1201}).mockResolvedValueOnce({data:[]});
    expect((await readReminderRows(read)).data).toBeNull();
    expect((await readReminderRows(async()=>({data:[],count:10001}))).data).toBeNull();
  });
});
