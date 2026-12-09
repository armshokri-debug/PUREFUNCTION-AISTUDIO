// Synthetic fixture only. Do not point at a real or persistent database.
const { Client } = require(process.env.PF_TEST_PG_MODULE ?? 'pg');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.PF_DISPOSABLE_STACK !== 'yes' ||
    process.env.PGPASSWORD !== 'synthetic-only') throw Error('Disposable GitHub PostgreSQL service required');
const root = resolve(__dirname, '../../..');
const read = path => readFileSync(resolve(root,path),'utf8').replace(/^\\set.*$/mg,'');
const connect = database => new Client({host:'127.0.0.1',port:5432,user:'postgres',database});
const fixture = [
  'supabase/qa/phase1/baseline_fixture.sql',
  'supabase/proposals/coaching_intelligence_phase1.sql',
  'supabase/proposals/phase1_coach_acceptance.sql',
  'supabase/proposals/trainer_program_library.sql'
];
const rollback = read('supabase/proposals/trainer_program_library_rollback.sql');
const tables=['public.program_templates','public.workouts','public.coach_notes_secure','private.program_versions',
  'private.client_training_context','private.trainer_program_assignments'];
async function snapshot(db) {
  return (await db.query('SELECT jsonb_build_array('+tables.map(t =>
    '(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)::text),\'[]\'::jsonb) FROM '+t+' r)').join(',')+') AS state')).rows[0].state;
}
async function main(){
  const admin=connect('postgres'); await admin.connect();
  const clients=[]; const names=[];
  async function fresh(tag){
    const name='coach_library_'+tag+'_'+Date.now(); names.push(name);
    await admin.query('CREATE DATABASE '+name);
    const db=connect(name); clients.push(db); await db.connect();
    for(const path of fixture){try{await db.query(read(path))}catch(e){console.error(path,e.code,e.position,e.where);throw e}}
    return db;
  }
  try{
    const db=await fresh('populated');
    await db.query(read('supabase/qa/phase1/trainer-program-library.sql'));
    const copy=connect(db.database); clients.push(copy); await copy.connect();
    const source=(await db.query("SELECT data FROM public.program_templates WHERE id='qa-library'")).rows[0].data;
    for(const c of [db,copy]){
      await c.query("SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',false)");
      await c.query('SET ROLE authenticated');
    }
    const updates=await Promise.allSettled([db,copy].map((c,i)=>c.query(
      "SELECT public.pf_save_trainer_program('qa-library',2,$1) AS version",
      [{...source,name:'Concurrent edit '+i}])));
    assert.equal(updates.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(updates.find(x=>x.status==='rejected').reason.code,'40001');
    await db.query("SELECT public.pf_save_training_context('client-a',0,$1)",[{
      goals:[{label:'Balance',patterns:['balance']}],limitations:[{kind:'movement',value:'overhead pressing'}]
    }]);
    await db.query('RESET ROLE'); await copy.query('RESET ROLE');
    const before=await snapshot(db);
    await db.query("SET pf.trainer_library_disposable_rollback='yes'");
    await assert.rejects(db.query(rollback),e=>e.code==='55000');
    await db.query('ROLLBACK');
    assert.deepEqual(await snapshot(db),before);
    assert.ok((await db.query("SELECT to_regprocedure('public.pf_list_trainer_programs()') AS rpc")).rows[0].rpc);
    console.log('PASS populated uninstall rejected; programs, workouts, notes, context, receipts and revisions unchanged');
    const cold=await fresh('cold');
    await assert.rejects(cold.query(rollback),e=>e.code==='55000');
    await cold.query('ROLLBACK');
    await cold.query("SET pf.trainer_library_disposable_rollback='yes'");
    const oldTemplates=(await cold.query('SELECT id,data,owner_id FROM public.program_templates ORDER BY id')).rows;
    await cold.query(rollback);
    assert.deepEqual((await cold.query('SELECT id,data,owner_id FROM public.program_templates ORDER BY id')).rows,oldTemplates);
    assert.equal((await cold.query("SELECT to_regclass('private.client_training_context') AS context")).rows[0].context,null);
    console.log('PASS disposable cold uninstall, legacy templates unchanged');
  } finally{
    await Promise.allSettled(clients.map(c=>c.end()));
    for(const name of names) await admin.query('DROP DATABASE IF EXISTS '+name);
    await admin.end();
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
