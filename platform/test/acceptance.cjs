const { Client } = require(process.env.PF_TEST_PG_MODULE ?? 'pg');
const {readFileSync}=require('node:fs');
const {resolve}=require('node:path');
const assert=require('node:assert/strict');
const execute=require('node:util').promisify(require('node:child_process').execFile);
const {setTimeout:delay}=require('node:timers/promises');
const {testProvisioning}=require('./provisioning.cjs');
const root = resolve(__dirname, '../..');
const port = Number(process.env.PF_TEST_POSTGRES_PORT);
const user = process.env.PF_TEST_POSTGRES_USER;
if (!Number.isInteger(port) || port < 1024 || port > 65535 || !user) {
  throw new Error('Specify the port and user of a disposable PostgreSQL instance on loopback.');
}
const read=(path)=>readFileSync(resolve(root,path),'utf8').replace(/^\\set.*$/mg,'');
const stamp=Date.now();
const connection=(database)=>new Client({host:'127.0.0.1',port,user,database});
const paths={
  baseline:'supabase/qa/phase1/baseline_fixture.sql',
  phase1:'supabase/proposals/coaching_intelligence_phase1.sql',
  clean:'platform/sql/clean-target.sql',
  tenant:'platform/sql/tenant-plane-core.sql',
  control:'platform/sql/control-plane.sql'
};
const source=read(paths.baseline).replace(/^insert into private\.settings values .*\n/m,'')
  .replace(/-- Synthetic identities and records only\.[\s\S]*?(?=CREATE TRIGGER t8b_assign_new_client)/,'');
const hook=`
CREATE TABLE private.coach_allowlist(email text PRIMARY KEY);
CREATE FUNCTION private.on_auth_user_created() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM private.settings WHERE key='coach_email' AND value=NEW.email) THEN
   INSERT INTO public.profiles(id,role) VALUES(NEW.id,'coach');
 END IF;
 RETURN NEW;
END $$;
`;

async function database(admin, type) {
  const name=`commercial_${type}_${stamp}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const client=connection(name);
  await client.connect();
  return client;
}

async function apply(db, path, sql=read(path)) {
  try {
    await db.query(sql);
  } catch(error) {
    console.error(path, error.position, error.where);
    throw error;
  }
}

async function testAdoption(admin, db) {
  const owner='00000000-0000-4000-8000-000000000001';
  const tenant='50000000-0000-4000-8000-000000000003';
  await apply(db,paths.baseline,read(paths.baseline)+hook);
  await apply(db,paths.phase1);
  const {rows:[{id:organization}]}=await db.query('SELECT id FROM public.organizations');
  await db.query("INSERT INTO storage.objects(bucket_id,name) VALUES ('client-videos','client-a/original.txt')");
  const tables=['auth.users','public.profiles','public.organizations','public.org_members',
    'public.clients','public.coach_client_assignments','public.workouts','public.program_templates',
    'public.coach_notes_secure','storage.objects','private.settings','private.coach_allowlist'];
  const snapshotRows=async()=> (await db.query('SELECT jsonb_build_array('+tables.map(table=>
    `(SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM ${table} t
      ${table==='public.clients' ? "WHERE id IN ('client-a','client-b')" : ''}
      ${table==='public.coach_client_assignments' ? "WHERE client_id IN ('client-a','client-b')" : ''})`).join(',')+') AS preserved')).rows[0].preserved;
  const original=await snapshotRows();
  const vars={tenant_id:tenant,organization_id:organization,owner_id:owner,revision:1,
    name:'Pure Function',accent:'#225566',owner_email:'head@qa.invalid',subscription:'active',
    term_end:'2099-01-01T00:00:00Z',max_clients:3,max_coaches:3};
  const migrate=async(overrides={})=>{
    const args=Object.entries({...vars,...overrides}).flatMap(([key,value])=>['-v',key+'='+value]);
    const {stdout}=await execute('psql',['-XqAtw','-h','127.0.0.1','-p',String(port),'-U',user,
      '-d', db.database,'-v','VERBOSITY=verbose',...args,
      '-f',resolve(root,'platform/sql/adopt-existing-tenant.sql')],
      {timeout:20000,env:{...process.env,PGAPPNAME:'pf-adoption-test'}});
    return stdout.trim()==='ROLLED_BACK' ? 'ROLLED_BACK' : JSON.parse(stdout.trim());
  };
  const noTenantPlane=async()=>{
    const {rows:[{relation}]}=await db.query("SELECT to_regclass('private.pf_tenant_entitlement') AS relation");
    assert.equal(relation,null);
    assert.deepEqual(await snapshotRows(),original);
  };
  await assert.rejects(migrate({owner_id:tenant}),/55000/);
  await noTenantPlane();
  await assert.rejects(migrate({max_clients:1}),/PT402/);
  await noTenantPlane();
  assert.equal(await migrate({pf_rehearsal_rollback:1}),'ROLLED_BACK');
  await noTenantPlane();

  const writer=connection(db.database);
  const late=connection(db.database);
  const addClient=(session,id)=>session.query(
    "INSERT INTO public.clients(id,coach_id,data,organization_id) VALUES($1,$2,'{}',$3)",[id,owner,organization]);
  await writer.connect();
  await late.connect();
  try {
    for(const session of [writer,late]) {
      await session.query("SELECT set_config('request.jwt.claim.sub',$1,false)",[owner]);
      await session.query("SET ROLE authenticated");
    }
    await late.query("SET statement_timeout='12s'");
    await writer.query('BEGIN');
    await addClient(writer,'before-adoption');
    const adopting=migrate().then(receipt=>({receipt}),error=>({error}));
    for(let i=0;i<60;i++){
      const {rows:[{waiting}]}=await admin.query(`SELECT EXISTS(
        SELECT FROM pg_stat_activity WHERE application_name='pf-adoption-test' AND wait_event_type='Lock'
      ) AS waiting`);
      if(waiting) break;
      if(i===59) throw Error('adoption did not wait for the preceding writer');
      await delay(25);
    }
    const lateResult=addClient(late,'after-adoption').then(()=>null,error=>error);
    await writer.query('COMMIT');
    const {receipt,error}=await adopting;
    if(error) throw error;
    assert.deepEqual(receipt,{id:tenant,revision:1,clients_used:3,coaches_used:3});
    assert.equal((await lateResult)?.code,'PT402');
    assert.deepEqual(await migrate(),receipt);
    await assert.rejects(migrate({tenant_id:owner}),/PT409/);
    await assert.rejects(migrate({accent:'#000000'}),/PT409/);
    assert.deepEqual(await snapshotRows(),original);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.clients")).rows[0].n,3);
    assert.equal((await db.query("SELECT public.pf_tenant_brand()->>'id' AS id")).rows[0].id,tenant);
  } finally {
    await writer.query('ROLLBACK');
    await Promise.all([writer.end(),late.end()]);
  }
  console.log('PASS populated adoption, transactional DDL rollback, fingerprints, concurrent roster writes, quota and retries');
}

async function main() {
  const admin=connection('postgres');
  await admin.connect();
  const databases=[];
  try {
    await admin.query("DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
    const control=await database(admin,'control');
    databases.push(control);
    await apply(control,paths.baseline,source);
    await apply(control,paths.control);
    await apply(control,'platform/test/control-assertions.sql');
    console.log('PASS central administration, operator isolation, worker permissions, retry and audit');
    const first=await database(admin,'first');
    const second=await database(admin,'second');
    databases.push(first,second);
    for(const tenant of [first,second]) {
      await apply(tenant,paths.baseline,source+hook);
      await tenant.query("INSERT INTO auth.users(id,email) VALUES('50000000-0000-4000-8000-000000000001','legacy@example.test')");
      await assert.rejects(tenant.query(read(paths.clean)),{code:'55000'});
      await tenant.query("ROLLBACK");
      assert.equal((await tenant.query("SELECT count(*)::int AS n FROM auth.users")).rows[0].n,1);
      await tenant.query("DELETE FROM auth.users WHERE email='legacy@example.test'");
      await apply(tenant,paths.clean);
      await apply(tenant,paths.phase1);
      await apply(tenant,paths.tenant,"BEGIN; SET LOCAL lock_timeout='5s';\n"+read(paths.tenant)+'COMMIT;');
    }
    const firstDesired = await control.query("SELECT public.pf_platform_desired('first-org') AS state");
    await first.query("SELECT set_config('pf.test_tenant_id',$1,false)", [firstDesired.rows[0].state.id]);
    await apply(first,'platform/test/tenant-assertions.sql');
    console.log('PASS empty-target guards, owner membership, usage, renewal status and stale revision rejection');
    const {rows:[{state}]}=await control.query("SELECT public.pf_platform_desired('second-org') AS state");
    const arguments_=[state.id,state.revision,state.name,state.accent,state.owner_email,state.subscription,
      state.term_end,state.max_clients,state.max_coaches];
    await testProvisioning(control,second,state);
    await assert.rejects(first.query("SELECT public.pf_tenant_apply($1,$2,$3,$4,$5,$6,$7,$8,$9)",arguments_),{code:'PT409'});
    const {rows:[isolated]}=await second.query("SELECT (SELECT count(*)::int FROM public.clients) AS clients, (SELECT count(*)::int FROM auth.users) AS accounts, public.pf_tenant_brand()->>'name' AS brand");
    assert.deepEqual(isolated,{clients:0, accounts:0, brand:'Second organization'});
    assert.equal((await first.query("SELECT public.pf_tenant_brand()->>'name' AS brand")).rows[0].brand,'New brand');
    await second.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES('20000000-0000-4000-8000-000000000001','owner@example.test',now())");
    const {rows:[{first_id}]}=await first.query("SELECT organization_id AS first_id FROM public.org_members WHERE org_role='owner'");
    const {rows:[{second_id}]}=await second.query("SELECT organization_id AS second_id FROM public.org_members WHERE org_role='owner'");
    assert.notEqual(first_id,second_id);
    console.log('PASS a second organization followed the same onboarding using a distinct database with no records from the first');
    const existing=await database(admin,'existing');
    databases.push(existing);
    await testAdoption(admin,existing);
    const programs=await database(admin,'programs');
    databases.push(programs);
    await apply(programs,paths.baseline);
    await apply(programs,paths.phase1);
    await apply(programs,'supabase/proposals/phase1_coach_acceptance.sql');
    await apply(programs,'supabase/proposals/trainer_program_library.sql');
    await apply(programs,'supabase/qa/phase1/trainer-program-library.sql');
    const copy=connection(programs.database);
    await copy.connect();
    try {
      const source=await programs.query("SELECT data FROM public.program_templates WHERE id='qa-library'");
      for(const db of [programs,copy]) {
        await db.query("SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',false)");
        await db.query('SET ROLE authenticated');
      }
      const updates=await Promise.allSettled([programs,copy].map((db,i) => db.query(
        "SELECT public.pf_save_trainer_program('qa-library',2,$1) AS version",
        [{ ...source.rows[0].data, name: 'Concurrent edit '+i }])));
      assert.equal(updates.filter(result => result.status==='fulfilled').length,1);
      assert.equal(updates.find(result => result.status==='rejected').reason.code,'40001');
      console.log('PASS trainer library ownership, 24-workout schedule, retries, notes privacy and concurrent edits');
    } finally { await copy.end(); }
    await programs.query('RESET ROLE');
    await apply(programs,'supabase/proposals/trainer_program_library_rollback.sql');
    const rolled=await programs.query(
      "SELECT to_regprocedure('public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint)') AS rpc,"
      +" to_regclass('private.client_training_context') AS context,"
      +" to_regclass('private.trainer_program_assignments') AS receipts,"
      +" (SELECT count(*) FROM public.program_templates) AS templates,"
      +" (SELECT count(*) FROM private.program_versions) AS revisions");
    assert.equal(rolled.rows[0].rpc,null);
    assert.equal(rolled.rows[0].context,null);
    assert.equal(rolled.rows[0].receipts,null);
    assert.ok(rolled.rows[0].templates>=3,'every template survives the rollback');
    assert.ok(rolled.rows[0].revisions>0,'template revision history survives the rollback');
    console.log('PASS the trainer library rollback removes only its own objects and keeps templates, revisions and the coach batch endpoint');
  } finally { await Promise.all(databases.map(db=>db.end())); await admin.end(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
