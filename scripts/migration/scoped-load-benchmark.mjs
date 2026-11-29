// Real Supabase REST/RLS workload. Only invoked inside the disposable schema
// harness. Never use production or QA endpoints, credentials or user records.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { readCloudRows } from '../../src/cloud/readCloudRows.ts';

const ok=async request=>{
  const {data,error}=await request;
  if(error)throw Error('Benchmark API error: '+String(error.code||error.status||'unknown'));
  return data;
};
const pct=(values,p)=>Math.round([...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]*10)/10;
const summary=values=>({samples:values.length,p50_ms:pct(values,.5),p95_ms:pct(values,.95),max_ms:pct(values,1)});
const date=i=>new Date(Date.UTC(2026,7,1+i)).toISOString().slice(0,10);
const checkLoopback=u=>assert(['localhost','127.0.0.1'].includes(new URL(u).hostname),'Non-local benchmark target blocked');

export async function benchmarkScopedLoad({api,db,coach,member,foreign,coachId,clientId,prefix}){
  checkLoopback(api);checkLoopback(db);
  for(const c of [coach,member,foreign])checkLoopback(c.supabaseUrl);
  assert.match(prefix,/^[a-f0-9]{12}$/);
  const extraClients=Array.from({length:19},(_,i)=>({id:'pf-perf-'+prefix+'-'+String(i).padStart(2,'0'),email:'pf-perf-'+prefix+'-'+i+'@example.test',coach_id:coachId,data:{name:'Synthetic workload profile '+i}}));
  const ids=[clientId,...extraClients.map(c=>c.id)];
  const blocks=Array.from({length:6},(_,i)=>({id:'block-'+i,exerciseId:'synthetic-'+i,name:'Synthetic exercise '+i,sets:3,reps:'8',loadKg:40,restSec:90,notes:'',loggedSets:Array.from({length:3},(_,j)=>({setNumber:j+1,kg:null,reps:null,completed:false}))}));
  const fixtures=ids.flatMap((id,i)=>Array.from({length:60},(_,j)=>{
    const wid='pf-perf-w-'+prefix+'-'+String(i).padStart(2,'0')+'-'+String(j).padStart(2,'0');
    return {id:wid,client_id:id,date:date(j),data:{id:wid,date:date(j),title:'Synthetic training session',focus:'Strength',status:'planned',blocks}};
  }));
  const memberFixtures=fixtures.filter(w=>w.client_id===clientId);
  const load=async (user,table,select)=>readCloudRows((after,size,count)=>{
    const q=user.from(table).select(select,count?{count:'exact'}:{}).order('id').limit(size);
    const request=after===null?q:q.gt('id',after);
    return request.abortSignal(AbortSignal.timeout(15000));
  });
  try {
    await ok(coach.from('clients').insert(extraClients));
    for(let i=0;i<fixtures.length;i+=100)await ok(coach.from('workouts').insert(fixtures.slice(i,i+100)));
    const [allClients,allWorkouts,own,denied]=await Promise.all([
      load(coach,'clients','id,email,data,updated_at'),
      load(coach,'workouts','id,client_id,date,data,updated_at'),
      load(member,'workouts','id,client_id,date,data,updated_at'),
      load(foreign,'workouts','id,client_id,date,data,updated_at')
    ]);
    assert.equal(allClients.length,20);
    assert.equal(allWorkouts.length,1201);
    assert.equal(new Set(allWorkouts.map(r=>r.id)).size,1201);
    assert.equal(own.length,61);
    assert(own.every(w=>w.client_id===clientId));
    assert.equal(denied.length,0);
    console.log('PASS: actual PostgREST pagination and RLS with 20 synthetic clients, 1,201 workouts and 6 exercises per added workout');
    const timed=async(fn,arr)=>{
      const start=performance.now();const result=await fn();arr.push(performance.now()-start);return result;
    };
    // Streams are concurrent logical requests sharing the two synthetic role
    // sessions, not a claim of that many distinct signed-in users.
    for(const streams of [5,10,25]){
      const coachMs=[],clientMs=[],start=performance.now();
      for(let round=0;round<3;round++){
        await Promise.all(Array.from({length:streams},(_,i)=>i%5===0?
          timed(async()=>{const w=await load(coach,'workouts','id,client_id,date,data,updated_at');assert.equal(w.length,1201)},coachMs):
          timed(async()=>{const w=await load(member,'workouts','id,client_id,date,data,updated_at');assert.equal(w.length,61);assert(w.every(r=>r.client_id===clientId));},clientMs)));
      }
      console.log('PERF_READ '+JSON.stringify({streams,rounds:3,elapsed_ms:Math.round(performance.now()-start),coach_full_history:summary(coachMs),client_history:summary(clientMs)}));
    }
    const toWrite=memberFixtures.slice(0,10);
    const versionRows=await ok(member.from('workouts').select('id,updated_at').in('id',toWrite.map(w=>w.id)));
    const versions=new Map(versionRows.map(w=>[w.id,w.updated_at]));
    const writeMs=[];
    await Promise.all(toWrite.map(async w=>{
      const r={status:'completed',completedAt:'2026-11-29T00:00:00.000Z',sessionRpe:7,clientFeedback:'Synthetic workload',blocks:blocks.map(b=>({id:b.id,loggedSets:b.loggedSets.map(s=>({...s,kg:40,reps:8,completed:true})),rpe:7,pain:false,clientNote:''}))};
      const result=await timed(()=>ok(member.rpc('save_workout_results_secure',{p_workout_id:w.id,p_client_id:clientId,p_expected_version:versions.get(w.id),p_results:r}).abortSignal(AbortSignal.timeout(15000))),writeMs);
      assert(result[0]?.updated_version);
    }));
    const saved=await ok(coach.from('workouts').select('id,data').in('id',toWrite.map(w=>w.id)));
    assert.equal(saved.length,10);assert(saved.every(w=>w.data.status==='completed'&&w.data.blocks.every(b=>b.loadKg===40&&b.loggedSets.every(s=>s.completed&&s.reps===8))));
    console.log('PERF_WRITE '+JSON.stringify({concurrent_distinct_workout_saves:10,...summary(writeMs),persisted:saved.length}));
    console.log('PASS: bounded mixed-role read workload and ten concurrent independent secure result saves; no missing rows or cross-coach reads');
  } finally {
    // All IDs are generated in this isolated invocation; keep original security-test rows.
    await ok(coach.from('workouts').delete().in('id',memberFixtures.map(w=>w.id)));
    await ok(coach.from('clients').delete().in('id',extraClients.map(c=>c.id)));
  }
}
