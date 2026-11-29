import {describe,it,expect} from 'vitest';
import {readCloudRows} from '../readCloudRows';

describe('complete cloud roster loading',()=>{
  const rows=Array.from({length:1251},(_,i)=>({id:String(i).padStart(5,'0')}));
  it('returns all records above the API cap in stable pages, without fetching an extra empty page',async()=>{
    const calls:string[]=[];
    const result=await readCloudRows(async(after,size,count)=>{
      calls.push(String(after));
      const all=rows.filter(r=>after===null||r.id>after);
      return {data:all.slice(0,size),count:count?rows.length:null};
    });
    expect(result).toEqual(rows);
    expect(calls).toEqual(['null','00499','00999']);
  });
  it('handles a smaller API-configured row cap and empty sets',async()=>{
    const result=await readCloudRows(async(after,size,count)=>({data:rows.filter(r=>after===null||r.id>after).slice(0,Math.min(90,size)),count:count?rows.length:null}));
    expect(result).toEqual(rows);
    expect(await readCloudRows(async()=>({data:[],count:0}))).toEqual([]);
  });
  it('rejects missing counts, duplicate rows, disappearing rows, and errors without returning partial data',async()=>{
    await expect(readCloudRows(async()=>({data:rows.slice(0,10)}))).rejects.toThrow('record count');
    await expect(readCloudRows(async()=>({data:rows.slice(0,1),count:2}))).rejects.toThrow('Records changed');
    await expect(readCloudRows(async(after)=>({data:after===null?rows.slice(0,1):[],count:2}))).rejects.toThrow('Records changed');
    await expect(readCloudRows(async(after)=>after===null?{data:rows.slice(0,1),count:2}:{data:null,error:{message:'Server unavailable'}})).rejects.toThrow('Server unavailable');
    await expect(readCloudRows(async()=>({data:rows.slice(0,2),count:1}))).rejects.toThrow('Records changed');
  });
  it('stops after cancellation rather than publishing partial state',async()=>{
    let cancelled=false;
    await expect(readCloudRows(async()=>{cancelled=true;return {data:rows.slice(0,500),count:rows.length}},()=>cancelled)).rejects.toThrow('Load cancelled');
  });
});
