// Stable bounded keyset scan; never send from a silently truncated roster.
// Exact count detects observable concurrent insert/delete drift, not a snapshot.
export async function readReminderRows<T extends {id:string}>(
  read:(after:string|null,limit:number,count:boolean)=>PromiseLike<{data:T[]|null;error?:unknown;count?:number|null}>
):Promise<{data:T[]|null;error?:unknown}> {
  const rows:T[]=[]; const seen=new Set<string>(); let after:string|null=null; let expected:number|null=null;
  try {
    for (;;) {
      const page=await read(after,500,expected===null);
      if(page.error||!Array.isArray(page.data)) throw Error('incomplete reminder roster');
      if(expected===null){
        if(typeof page.count!=='number'||!Number.isSafeInteger(page.count)||page.count<0||page.count>10000) throw Error('unverified reminder count');
        expected=page.count;
      }
      if(page.data.length>500) throw Error('invalid reminder page');
      for(const row of page.data){
        if(typeof row.id!=='string'||!row.id||seen.has(row.id)) throw Error('duplicate reminder row');
        seen.add(row.id);rows.push(row);
      }
      if(rows.length>expected||(!page.data.length&&rows.length!==expected))throw Error('incomplete reminder roster');
      if(rows.length===expected)return {data:rows};
      after=page.data[page.data.length-1].id;
    }
  }catch{return {data:null,error:'reminder_roster_unavailable'};}
}
