// Synthetic fixture only. Do not point at a real or persistent database.
const { Client } = require(process.env.PF_TEST_PG_MODULE ?? 'pg');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.PF_DISPOSABLE_STACK !== 'yes' ||
    process.env.PGPASSWORD !== 'synthetic-only') throw Error('Disposable GitHub PostgreSQL service required');
const root = resolve(__dirname, '../../..');
const read = path => readFileSync(resolve(root,path),'utf8').replace(/^\\set.*$/mg,'');
const connect = database => new Client({host:'127.0.0.1',port:5432,user:'postgres',database});
const fixture = [
  'supabase/qa/phase1/baseline_fixture.sql',
  'supabase/proposals/phase1_coach_acceptance.sql',
  'supabase/qa/phase1/contabo-coach-inventory.sql'
];
const retained = ['auth.users','public.profiles','public.clients','public.coach_client_assignments','public.workouts',
  'public.program_templates','public.coach_notes_secure','public.coach_messages'];
async function legacyRows(db) {
  return (await db.query('SELECT jsonb_build_array('+retained.map(t =>
    "(SELECT COALESCE(jsonb_agg(to_jsonb(r) - ARRAY['organization_id','location_id','assignment_role','granted_at','granted_by','revoked_at','author_id','updated_by','delivered_by','version','program_number','authored_at','author_label'] ORDER BY to_jsonb(r)::text),'[]') FROM "+t+" r)").join(',')+') AS state')).rows[0].state;
}
const rollback = read('supabase/proposals/trainer_program_library_rollback.sql');
const tables=['public.program_templates','public.workouts','public.coach_notes_secure','private.program_versions',
  'private.client_training_context','private.trainer_program_assignments'];
async function snapshot(db) {
  return (await db.query('SELECT jsonb_build_array('+tables.map(t =>
    '(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)::text),\'[]\'::jsonb) FROM '+t+' r)').join(',')+') AS state')).rows[0].state;
}
async function main(){
  const { coachReleaseSql } = await import('../../../scripts/migration/render-contabo-coach-release.mjs');
  const { collaborationReleaseSql } = await import('../../../scripts/migration/render-contabo-collaboration-release.mjs');
  const admin=connect('postgres'); await admin.connect();
  const clients=[]; const names=[];
  async function fresh(tag){
    const name='coach_library_'+tag+'_'+Date.now(); names.push(name);
    await admin.query('CREATE DATABASE '+name);
    const db=connect(name); clients.push(db); await db.connect();
    for(const path of fixture){try{await db.query(read(path))}catch(e){console.error(path,e.code,e.position,e.where);throw e}}
    const before = await legacyRows(db);
    if (tag === 'cold') {
      const aborted = coachReleaseSql().replace(/COMMIT;\s*$/, () => "DO $$ BEGIN RAISE EXCEPTION 'synthetic cutover stop'; END $$; COMMIT;");
      await assert.rejects(db.query(aborted), e => e.code === 'P0001');
      await db.query('ROLLBACK');
      assert.deepEqual(await legacyRows(db), before);
      assert.equal((await db.query("SELECT to_regclass('public.organizations') AS org")).rows[0].org, null);
      assert.equal((await db.query("SELECT count(*)::int AS published FROM pg_publication_tables WHERE pubname='supabase_realtime'")).rows[0].published, 6);
      console.log('PASS forced cutover failure rolls back schema, data and original publication together');
    }
    await db.query(coachReleaseSql());
    assert.deepEqual(await legacyRows(db), before, 'legacy account, ownership and application rows preserved');
    return db;
  }
  try{
    const db=await fresh('populated');
    await db.query(read('supabase/qa/phase1/contabo-coach-realtime-assertions.sql'));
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
    // The packaged release (preflight + migration + postflight) is what ships;
    // exercise exactly that, and prove a replay is refused before any change.
    await db.query(collaborationReleaseSql());
    const replay = collaborationReleaseSql().replace(/COMMIT;\s*$/, () => '');
    await assert.rejects(db.query(replay), e => e.code === '55000');
    await db.query('ROLLBACK');
    assert.ok((await db.query("SELECT to_regprocedure('public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)') AS rpc")).rows[0].rpc);
    console.log('PASS packaged collaboration release applies once and refuses a replay before any change');
    await db.query(read('supabase/qa/phase1/coach-collaboration.sql'));
    // Race two verified coaches using identical versions, over separate connections.
    for (const [actor, connection] of [[1,db],[3,copy]]) {
      await connection.query("SELECT set_config('request.jwt.claim.sub',$1,false)",['00000000-0000-4000-8000-00000000000'+actor]);
      await connection.query('SET ROLE authenticated');
    }
    for (const [query, values] of [
      ["SELECT public.pf_save_training_context('client-b',1,$1)", i=>[{goals:[{label:'Concurrent '+i,patterns:[],term:'long'}],limitations:[]}]],
      ["SELECT public.pf_write_coach_note('client-b','collab-note',3,$1,false,false)", i=>['Concurrent note '+i]]
    ]) {
      const race = await Promise.allSettled([db,copy].map((c,i)=>c.query(query,values(i))));
      assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
      assert.equal(race.find(x=>x.status==='rejected').reason.code,'40001');
    }
    await db.query('RESET ROLE'); await copy.query('RESET ROLE');
    // The optional identity read model is tested against the same populated
    // release chain, including the grant/revoke fixture just executed.
    // Reconstruct the recorded predecessor's additive contracts on disposable PG.
    // The final signed release must not replay these against the live database.
    // The historical roster proposal requires the named index already present
    // in production; the older disposable coach fixture only has the unique
    // (client_id,date) constraint. Reproduce the prerequisite as in the roster benchmark.
    await db.query('CREATE INDEX workouts_client_date_idx ON public.workouts (client_id, date)');
    await db.query(read('supabase/proposals/trainer_program_membership.sql'));
    await db.query(read('supabase/proposals/roster_read_model.sql'));
    const final = JSON.parse(execFileSync('python3',['-I',resolve(root,'scripts/release/final-coach-sql.py')],{encoding:'utf8'}));
    const identityBefore = await snapshot(db);
    await db.query(final.sql);
    await db.query(final.activate);
    await assert.rejects(db.query(final.sql),e=>e.code==='55000');
    await db.query('ROLLBACK');
    await db.query(final.activate);
    // Reproduce the actual deployed authorization behavior, including the
    // contributor's private-note leak, then verify the minimal hardening.
    const privacyCatalog = async () => (await db.query(`SELECT jsonb_build_array(
      (SELECT jsonb_agg(jsonb_build_array(oid::regprocedure::text,pg_get_functiondef(oid),proacl,proowner) ORDER BY oid::regprocedure::text)
       FROM pg_proc WHERE oid IN ('public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)'::regprocedure,
        'private.pf_broadcast_client_change()'::regprocedure)),
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY policyname) FROM pg_policies p
       WHERE schemaname='public' AND tablename='coach_notes_secure')) AS state`)).rows[0].state;
    const privacyBefore = await privacyCatalog();
    const privacyRows = await snapshot(db);
    const privacySql = read('supabase/proposals/shared_client_access.sql');
    const privacyUndo = read('supabase/proposals/shared_client_access_rollback.sql');
    await db.query(read('supabase/qa/phase1/shared-client-access.sql'));
    await db.query(privacySql);
    await assert.rejects(db.query(privacySql),e=>e.code==='55000');
    await db.query('ROLLBACK');
    await db.query(read('supabase/qa/phase1/shared-client-access.sql'));
    await db.query(privacyUndo);
    assert.deepEqual(await privacyCatalog(),privacyBefore,'byte-exact functions, ACL and RLS rollback');
    assert.deepEqual(await snapshot(db),privacyRows,'privacy release and rollback preserve stored rows');
    await assert.rejects(db.query(privacyUndo),e=>e.code==='55000');
    await db.query('ROLLBACK');
    console.log('PASS deployed shared-client grant, roster, history, private-note isolation, workout writes/attribution, revocation and exact rollback');
    const labelQuery = "SELECT public.pf_workout_coach_labels('client-b',ARRAY['collab-delivery-workout']) AS labels";
    const expectedLabels = name => [{ id:'collab-delivery-workout',createdBy:name,updatedBy:name,completedBy:name }];
    for (const [actor,allowed] of [
      ['00000000-0000-4000-8000-000000000001',true],
      ['00000000-0000-4000-8000-000000000002',false],
      ['00000000-0000-4000-8000-000000000003',true],
      ['00000000-0000-4000-8000-000000000005',true],
      ['ba000000-0000-0000-0000-000000000002',false]
    ]) {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[actor]);
      await db.query('SET ROLE authenticated');
      try {
        const expected = allowed ? expectedLabels(actor.endsWith('000005') ? 'Trainer' : 'Trainer A') : [];
        assert.deepEqual((await db.query(labelQuery)).rows[0].labels,expected);
        assert.deepEqual((await db.query(labelQuery.replace('public.','private.'))).rows[0].labels,expected);
        assert.deepEqual((await db.query("SELECT public.pf_workout_coach_labels('client-a',ARRAY['collab-delivery-workout']) AS labels")).rows[0].labels,[]);
      } finally { await db.query('RESET ROLE'); }
    }
    // Historical identity must not fall back to an email-shaped display name.
    await db.query('BEGIN');
    try {
      await db.query("UPDATE public.profiles SET display_name='synthetic@example.test' WHERE id='00000000-0000-4000-8000-000000000002'");
      await db.query("SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000005',true)");
      await db.query('SET LOCAL ROLE authenticated');
      assert.deepEqual((await db.query(labelQuery)).rows[0].labels,expectedLabels(null));
    } finally { await db.query('ROLLBACK'); }
    await db.query('SET ROLE anon');
    try { await assert.rejects(db.query(labelQuery),e=>e.code==='42501'); }
    finally { await db.query('RESET ROLE'); }
    await db.query(final['undo-sql']);
    assert.deepEqual(await snapshot(db),identityBefore,'identity install and rollback must not change saved rows');
    assert.equal((await db.query("SELECT to_regprocedure('public.pf_workout_coach_labels(text,text[])') AS rpc")).rows[0].rpc,null);
    assert.ok((await db.query("SELECT to_regprocedure('public.pf_client_workouts(text,date,int)') AS rpc")).rows[0].rpc);
    // Missing SQL must prevent activation. Previously installed contracts stay.
    await assert.rejects(db.query(final.activate));
    await db.query('ROLLBACK');
    console.log('PASS exact final release transactions, replay refusal and prior schema preservation');
    console.log('PASS scoped server-derived workout coach names, revoked/foreign/anonymous denial and read-only rollback');
    const oversightBefore = await snapshot(db);
    const listBefore = (await db.query("SELECT pg_get_functiondef('public.pf_list_trainer_programs()'::regprocedure) AS definition")).rows[0].definition;
    await db.query(read('supabase/proposals/head_coach_program_oversight.sql'));
    await db.query(read('supabase/qa/phase1/head-coach-program-oversight.sql'));
    const definitions = async () => (await db.query(`SELECT pg_get_functiondef(p.oid) AS definition, p.proacl::text AS acl FROM pg_proc p
      WHERE p.oid IN ('public.pf_list_trainer_programs()'::regprocedure,'public.pf_save_trainer_program(text,bigint,jsonb)'::regprocedure) ORDER BY p.oid`)).rows;
    const editingBefore = await definitions();
    const editing = read('supabase/proposals/head_coach_program_editing.sql');
    await db.query(editing);
    await assert.rejects(db.query(editing),e=>e.code==='55000');
    await db.query('ROLLBACK');
    await db.query(read('supabase/qa/phase1/head-coach-program-editing.sql'));
    await db.query(read('supabase/proposals/head_coach_program_editing_rollback.sql'));
    assert.deepEqual(await definitions(),editingBefore);
    assert.equal((await db.query("SELECT to_regprocedure('private.pf_can_edit_program(uuid)') AS fn")).rows[0].fn,null);
    console.log('PASS Head Coach program editing, trainer/client/foreign denial, stale edit refusal, unchanged ownership and exact rollback');
    await db.query(read('supabase/proposals/head_coach_program_oversight_rollback.sql'));
    assert.equal((await db.query("SELECT pg_get_functiondef('public.pf_list_trainer_programs()'::regprocedure) AS definition")).rows[0].definition,listBefore);
    assert.deepEqual(await snapshot(db),oversightBefore,'oversight install, synthetic tests and rollback preserve saved data');
    console.log('PASS Head Coach saved draft review, owner-only writes, draft assignment denial, inactive and cross-organization denial, exact rollback');
    const after = await snapshot(db);
    const assignments = (await db.query('SELECT * FROM public.coach_client_assignments ORDER BY client_id,coach_id')).rows;
    await db.query(read('supabase/proposals/coach_collaboration_rollback.sql'));
    assert.deepEqual(await snapshot(db),after,'operational rollback preserves all saved notes, contexts and workouts');
    assert.deepEqual((await db.query('SELECT * FROM public.coach_client_assignments ORDER BY client_id,coach_id')).rows,assignments);
    console.log('PASS shared access, head/primary/client/foreign authorization, private signal boundaries, concurrent context and note CAS, and data-preserving rollback');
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
