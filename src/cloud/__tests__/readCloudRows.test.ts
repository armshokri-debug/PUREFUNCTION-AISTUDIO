import {describe,it,expect} from 'vitest';
import {CLOUD_MAX_LOADS,readCloudRows} from '../readCloudRows';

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
    // Three data pages, then one single-row read whose count proves completeness.
    expect(calls).toEqual(['null','00499','00999','null']);
  });
  it('handles a smaller API-configured row cap and empty sets',async()=>{
    const result=await readCloudRows(async(after,size,count)=>({data:rows.filter(r=>after===null||r.id>after).slice(0,Math.min(90,size)),count:count?rows.length:null}));
    expect(result).toEqual(rows);
    expect(await readCloudRows(async()=>({data:[],count:0}))).toEqual([]);
  });
  it('rejects missing counts, oversized pages and errors without returning partial data',async()=>{
    await expect(readCloudRows(async()=>({data:rows.slice(0,10)}))).rejects.toThrow('record count');
    await expect(readCloudRows(async()=>({data:rows.slice(0,2),count:1}))).rejects.toThrow('Records changed');
    await expect(readCloudRows(async(after)=>after===null?{data:rows.slice(0,1),count:2}:{data:null,error:{message:'Server unavailable'}})).rejects.toThrow('Server unavailable');
  });
  it('stops after cancellation rather than publishing partial state',async()=>{
    let cancelled=false;
    await expect(readCloudRows(async()=>{cancelled=true;return {data:rows.slice(0,500),count:rows.length}},()=>cancelled)).rejects.toThrow('Load cancelled');
  });
});

describe('a concurrent writer cannot abort a colleague\'s load',()=>{
  const base=(n:number)=>Array.from({length:n},(_,i)=>({id:String(i).padStart(5,'0')}));

  it('a client added behind the cursor triggers one clean re-scan, then succeeds',async()=>{
    // Pass 1 reads a stale snapshot whose fresh count already includes the row a
    // colleague inserted behind the cursor. That mismatch repeats the scan; the
    // second pass sees the row and proves complete.
    let loads=0;
    const stale=base(5);
    const settled=[...base(5),{id:'00002b'}].sort((a,b)=>a.id.localeCompare(b.id));
    const result=await readCloudRows(async(after,size,count)=>{
      // Only a full data page starts a pass; the verification read uses size 1.
      if(after===null&&size>1)loads++;
      const source=loads===1?stale:settled;
      const all=source.filter(r=>after===null||r.id>after);
      // On the first pass report the newer total, as a concurrent commit would.
      const total=loads===1?6:settled.length;
      return {data:all.slice(0,size),count:count?total:null};
    });
    expect(result.map(r=>r.id)).toEqual(['00000','00001','00002','00002b','00003','00004']);
    expect(loads).toBe(2);
  });

  it('a stable set still needs only one pass',async()=>{
    let loads=0;
    const source=base(30);
    const result=await readCloudRows(async(after,size,count)=>{
      if(after===null&&size>1)loads++;
      const all=source.filter(r=>after===null||r.id>after);
      return {data:all.slice(0,size),count:count?source.length:null};
    });
    expect(result).toEqual(source);
    expect(loads).toBe(1);
  });

  it('fails closed, never partially, when the set never settles',async()=>{
    let calls=0;
    await expect(readCloudRows(async(after,size,count)=>{
      calls++;
      const all=base(5).filter(r=>after===null||r.id>after);
      return {data:all.slice(0,size),count:count?6:null};
    })).rejects.toThrow('Records changed');
    expect(calls).toBeLessThanOrEqual(CLOUD_MAX_LOADS*2);
  });
});
