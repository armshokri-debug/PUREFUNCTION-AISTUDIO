const { Client } = require(process.env.PF_TEST_PG_MODULE ?? 'pg');
const {readFileSync}=require('node:fs');
const {resolve}=require('node:path');
const assert=require('node:assert/strict');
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
  tenant:'platform/sql/tenant-plane.sql',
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
      await apply(tenant,paths.tenant);
    }
    const firstDesired = await control.query("SELECT public.pf_platform_desired('first-org') AS state");
    await first.query("SELECT set_config('pf.test_tenant_id',$1,false)", [firstDesired.rows[0].state.id]);
    await apply(first,'platform/test/tenant-assertions.sql');
    console.log('PASS empty-target guards, owner membership, usage, renewal status and stale revision rejection');
    const {rows:[{state}]}=await control.query("SELECT public.pf_platform_desired('second-org') AS state");
    const arguments_=[state.id,state.revision,state.name,state.accent,state.owner_email,state.subscription,
      state.term_end,state.max_clients,state.max_coaches];
    const {rows:[{receipt}]}=await second.query("SELECT public.pf_tenant_apply($1,$2,$3,$4,$5,$6,$7,$8,$9) AS receipt",arguments_);
    await control.query("SELECT public.pf_platform_record_applied($1,$2,$3,$4)",[receipt.id,receipt.revision,receipt.clients_used,receipt.coaches_used]);
    await assert.rejects(first.query("SELECT public.pf_tenant_apply($1,$2,$3,$4,$5,$6,$7,$8,$9)",arguments_),{code:'PT409'});
    const {rows:[isolated]}=await second.query("SELECT (SELECT count(*)::int FROM public.clients) AS clients, (SELECT count(*)::int FROM auth.users) AS accounts, public.pf_tenant_brand()->>'name' AS brand");
    assert.deepEqual(isolated,{clients:0, accounts:0, brand:'Second organization'});
    assert.equal((await first.query("SELECT public.pf_tenant_brand()->>'name' AS brand")).rows[0].brand,'New brand');
    await second.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES('20000000-0000-4000-8000-000000000001','owner@example.test',now())");
    const {rows:[{first_id}]}=await first.query("SELECT organization_id AS first_id FROM public.org_members WHERE org_role='owner'");
    const {rows:[{second_id}]}=await second.query("SELECT organization_id AS second_id FROM public.org_members WHERE org_role='owner'");
    assert.notEqual(first_id,second_id);
    console.log('PASS a second organization followed the same onboarding using a distinct database with no records from the first');
  } finally { await Promise.all(databases.map(db=>db.end())); await admin.end(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
