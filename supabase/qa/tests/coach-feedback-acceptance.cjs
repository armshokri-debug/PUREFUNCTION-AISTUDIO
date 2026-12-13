const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');

const sql = name => readFileSync(resolve(__dirname, '../../proposals', name + '.sql'), 'utf8');
const athlete = '00000000-0000-0000-0000-000000000001';
const other = '00000000-0000-0000-0000-000000000002';
const coach = '00000000-0000-0000-0000-000000000003';
const org = '00000000-0000-0000-0000-000000000004';

async function run() {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE SCHEMA private;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, is_anonymous boolean);
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, client_id text, role text, display_name text);
      CREATE TABLE public.clients(id text PRIMARY KEY, coach_id uuid, organization_id uuid);
      CREATE TABLE public.org_members(organization_id uuid, user_id uuid, deactivated_at timestamptz);
      CREATE TABLE private.coach_allowlist(email text);
      CREATE TABLE private.client_training_context(client_id text PRIMARY KEY, data jsonb, version bigint DEFAULT 1);
      CREATE FUNCTION private.can_manage_client(client text) RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT EXISTS (SELECT FROM public.clients WHERE id=client AND coach_id=auth.uid()) $$;
      CREATE FUNCTION private.pf_can_read_client(client text) RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT private.can_manage_client(client) OR EXISTS
          (SELECT FROM public.profiles WHERE id=auth.uid() AND client_id=client AND role='client') $$;
      INSERT INTO auth.users VALUES
        ('${athlete}', 'athlete@example.invalid', now(), false),
        ('${other}', 'other@example.invalid', now(), false),
        ('${coach}', 'trainer.handle@example.invalid', now(), false);
      INSERT INTO public.profiles VALUES
        ('${athlete}', 'client-1', 'client', 'Athlete One'),
        ('${other}', 'client-2', 'client', 'Athlete Two'),
        ('${coach}', NULL, 'coach', '   Daniel   Rivera   ');
      INSERT INTO private.coach_allowlist VALUES ('trainer.handle@example.invalid');
      INSERT INTO public.clients VALUES ('client-1', '${coach}', '${org}'),
        ('client-2', '${coach}', '00000000-0000-0000-0000-000000000005');
      INSERT INTO public.org_members VALUES ('${org}', '${coach}', NULL);
    `);
    const team = sql('coach_team_management');
    await db.exec(team.slice(team.indexOf('CREATE FUNCTION private.pf_active_team_coach('),
      team.indexOf('-- This invoker trigger')));
    await db.exec(sql('client_trainer_first_name'));

    const as = async (role, uid, execute) => {
      await db.exec('SET ROLE ' + role);
      try {
        await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
        return await execute();
      } finally { await db.exec('RESET ROLE'); }
    };
    const first = () => db.query('SELECT public.pf_my_trainer_first_name() AS name').then(r => r.rows[0].name);
    assert.equal(await as('authenticated', athlete, first), 'Daniel');
    assert.equal(await as('authenticated', other, first), null);
    assert.equal(await as('authenticated', coach, first), null);
    await assert.rejects(as('anon', athlete, first), { code: '42501' });
    for (const value of ['TRAINER.HANDLE', 'trainer.handle@example.invalid', '   ']) {
      await db.query('UPDATE public.profiles SET display_name=$1 WHERE id=$2', [value, coach]);
      assert.equal(await as('authenticated', athlete, first), null);
    }
    await db.query("UPDATE public.profiles SET display_name='Marcus Jones' WHERE id=$1", [coach]);
    await db.query('UPDATE auth.users SET email_confirmed_at=NULL WHERE id=$1', [coach]);
    assert.equal(await as('authenticated', athlete, first), null);

    const collaboration = sql('coach_collaboration');
    await db.exec(collaboration.slice(collaboration.indexOf('CREATE OR REPLACE FUNCTION public.pf_get_training_context('),
      collaboration.indexOf('ALTER POLICY "notes scoped read"')));
    const read = () => db.query("SELECT public.pf_get_training_context('client-1') AS context").then(r => r.rows[0].context);
    const write = (version, data) => db.query("SELECT public.pf_save_training_context('client-1',$1,$2) AS version",
      [version, JSON.stringify(data)]).then(r => Number(r.rows[0].version));
    const old = { goals: [{ label: 'First\nexisting goal', term: 'short', patterns: ['balance'] },
      { label: 'Second goal', term: 'long', patterns: [] }], limitations: [{ kind: 'equipment', value: 'No rope' }] };
    assert.equal(await as('authenticated', coach, () => write(0, old)), 1);
    assert.deepEqual((await as('authenticated', athlete, read)).data, old);
    const update = { ...old, goalsText: 'First\nexisting goal\n\nSecond goal\n\n' + 'طولانی\n'.repeat(200),
      limitationsText: 'No rope\n\nAvoid overhead loading.' };
    assert.equal(await as('authenticated', coach, () => write(1, update)), 2);
    await assert.rejects(as('authenticated', coach, () => write(1, old)), { code: '40001' });
    await assert.rejects(as('authenticated', athlete, () => write(2, old)), { code: '42501' });
    await assert.rejects(as('authenticated', other, read), { code: '42501' });
    await assert.rejects(as('authenticated', coach, () => write(2, { ...update, goalsText: 'é'.repeat(21_000) })), { code: '22023' });
    assert.deepEqual(await as('authenticated', athlete, read), { data: update, version: 2, canEdit: false });
    console.log('PASS: scoped verified trainer identity and exact legacy/multiline training-context RPC persistence');
  } finally { await db.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
