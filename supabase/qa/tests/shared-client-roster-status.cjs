const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');

const sql = name => readFileSync(resolve(__dirname, '../../proposals', name + '.sql'), 'utf8');
const ids = Object.fromEntries(['head', 'primary', 'contributor', 'delivering', 'outsider', 'clientA', 'clientB']
  .map((name, index) => [name, '00000000-0000-4000-8000-00000000000' + (index + 1)]));
const org = '10000000-0000-4000-8000-000000000001';
const otherOrg = '10000000-0000-4000-8000-000000000002';

async function run() {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA auth, private, public TO authenticated;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, encrypted_password text);
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, client_id text, role text);
      CREATE TABLE public.clients(id text PRIMARY KEY, email text, coach_id uuid, organization_id uuid, data jsonb);
      CREATE TABLE public.coach_messages(id text PRIMARY KEY, client_id text, body text);
      CREATE TABLE public.org_members(organization_id uuid, user_id uuid, org_role text, deactivated_at timestamptz);
      CREATE TABLE public.coach_client_assignments(coach_id uuid, client_id text, assignment_role text, revoked_at timestamptz);
      CREATE FUNCTION private.basic_is_coach() RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.profiles p JOIN auth.users u ON u.id=p.id
             WHERE p.id=auth.uid() AND p.role='coach' AND u.email_confirmed_at IS NOT NULL) $$;
      CREATE FUNCTION private.my_client_id() RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT client_id FROM public.profiles WHERE id=auth.uid() AND role='client' $$;
      CREATE FUNCTION private.can_manage_client(p_client_id text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT private.basic_is_coach() AND EXISTS (
             SELECT FROM public.clients c JOIN public.org_members m ON m.organization_id=c.organization_id
             WHERE c.id=p_client_id AND m.user_id=auth.uid() AND m.deactivated_at IS NULL
               AND (c.coach_id=m.user_id OR m.org_role='owner' OR EXISTS (
                 SELECT FROM public.coach_client_assignments a
                 WHERE a.client_id=c.id AND a.coach_id=m.user_id AND a.revoked_at IS NULL
                   AND a.assignment_role='contributing'))) $$;
      CREATE FUNCTION private.pf_can_deliver_for_client(p_client_id text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT private.can_manage_client(p_client_id) OR (private.basic_is_coach() AND EXISTS (
             SELECT FROM public.clients c JOIN public.coach_client_assignments a ON a.client_id=c.id
             JOIN public.org_members m ON m.user_id=a.coach_id AND m.organization_id=c.organization_id
             WHERE c.id=p_client_id AND m.user_id=auth.uid() AND m.deactivated_at IS NULL
               AND a.revoked_at IS NULL AND a.assignment_role='delivering')) $$;
      INSERT INTO auth.users VALUES
        ('${ids.head}', 'head@qa.invalid', now(), 'hash'),
        ('${ids.primary}', 'primary@qa.invalid', now(), 'hash'),
        ('${ids.contributor}', 'contributor@qa.invalid', now(), 'hash'),
        ('${ids.delivering}', 'deliver@qa.invalid', now(), 'hash'),
        ('${ids.outsider}', 'outsider@qa.invalid', now(), 'hash'),
        ('${ids.clientA}', 'client.a@qa.invalid', now(), 'hash'),
        ('${ids.clientB}', 'client.b@qa.invalid', now(), 'hash');
      INSERT INTO public.profiles VALUES
        ('${ids.head}', NULL, 'coach'),
        ('${ids.primary}', NULL, 'coach'),
        ('${ids.contributor}', NULL, 'coach'),
        ('${ids.delivering}', NULL, 'coach'),
        ('${ids.outsider}', NULL, 'coach'),
        ('${ids.clientA}', 'client-a', 'client'),
        ('${ids.clientB}', 'client-b', 'client');
      INSERT INTO public.clients VALUES
        ('client-a', 'client.a@qa.invalid', '${ids.primary}', '${org}', '{"assessments":[{"id":"as-shared","notes":{"weight":"Shared assessment marker"}}]}'::jsonb),
        ('client-b', 'client.b@qa.invalid', '${ids.outsider}', '${otherOrg}', '{"assessments":[{"id":"as-outsider","notes":{"weight":"Outsider assessment marker"}}]}'::jsonb);
      INSERT INTO public.coach_messages VALUES
        ('message-a', 'client-a', 'Shared thread message'),
        ('message-b', 'client-b', 'Outsider thread message');
      INSERT INTO public.org_members VALUES
        ('${org}', '${ids.head}', 'owner', NULL),
        ('${org}', '${ids.primary}', 'trainer', NULL),
        ('${org}', '${ids.contributor}', 'trainer', NULL),
        ('${org}', '${ids.delivering}', 'trainer', NULL),
        ('${otherOrg}', '${ids.outsider}', 'trainer', NULL);
      INSERT INTO public.coach_client_assignments VALUES
        ('${ids.primary}', 'client-a', 'primary', NULL),
        ('${ids.contributor}', 'client-a', 'contributing', NULL),
        ('${ids.delivering}', 'client-a', 'delivering', NULL);
      ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.coach_messages ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "clients scoped read" ON public.clients FOR SELECT TO authenticated
        USING (private.pf_can_deliver_for_client(id) OR id = private.my_client_id());
      CREATE POLICY "coach messages scoped read" ON public.coach_messages FOR SELECT TO authenticated
        USING (private.can_manage_client(client_id) OR client_id = private.my_client_id());
      GRANT SELECT ON public.clients, public.coach_messages TO authenticated;
    `);
    await db.exec(`
      CREATE FUNCTION public.pf_joined_client_ids() RETURNS SETOF text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  select c.id
  from public.clients c
  join public.profiles p on p.client_id = c.id and p.role = 'client'
  join auth.users u on u.id = p.id
  where c.coach_id = (select auth.uid())
    and private.basic_is_coach()
    and u.email_confirmed_at is not null
    and pg_catalog.length(coalesce(u.encrypted_password, '')) > 0;
$$;
      REVOKE ALL ON FUNCTION public.pf_joined_client_ids() FROM PUBLIC, anon;
      GRANT EXECUTE ON FUNCTION public.pf_joined_client_ids() TO authenticated;
    `);
    const as = async (role, uid, execute) => {
      await db.exec('SET ROLE ' + role);
      try {
        if (uid) await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
        return await execute();
      } finally { await db.exec('RESET ROLE'); }
    };
    const joined = uid => as('authenticated', uid, () =>
      db.query('SELECT public.pf_joined_client_ids() AS id').then(r => r.rows.map(row => row.id).sort()));
    const visibleAssessments = uid => as('authenticated', uid, () =>
      db.query("SELECT id, data->'assessments'->0->'notes'->>'weight' AS marker FROM public.clients ORDER BY id").then(r => r.rows));
    const visibleMessages = uid => as('authenticated', uid, () =>
      db.query('SELECT id FROM public.coach_messages ORDER BY id').then(r => r.rows.map(row => row.id)));
    const originalDef = (await db.query("SELECT pg_get_functiondef('public.pf_joined_client_ids()'::regprocedure) AS def")).rows[0].def;
    assert.deepEqual(await joined(ids.primary), ['client-a']);
    assert.deepEqual(await joined(ids.contributor), [], 'predecessor hides an active shared client');
    assert.deepEqual(await joined(ids.delivering), [], 'predecessor hides a delivering client');
    assert.deepEqual(await visibleAssessments(ids.contributor),
      [{ id: 'client-a', marker: 'Shared assessment marker' }], 'contributing coach reads only the shared client assessment row');
    assert.deepEqual(await visibleAssessments(ids.delivering),
      [{ id: 'client-a', marker: 'Shared assessment marker' }], 'delivering coach reads only the shared client assessment row');
    assert.deepEqual(await visibleAssessments(ids.outsider),
      [{ id: 'client-b', marker: 'Outsider assessment marker' }], 'unrelated coach reads only own client assessment row');
    assert.deepEqual(await visibleAssessments(ids.clientA),
      [{ id: 'client-a', marker: 'Shared assessment marker' }], 'client reads only own assessment row');
    assert.deepEqual(await visibleMessages(ids.contributor), ['message-a'], 'contributing coach messages stay scoped to the shared client');
    assert.deepEqual(await visibleMessages(ids.delivering), [], 'delivering assignment has no coach message thread under existing RLS');
    assert.deepEqual(await visibleMessages(ids.outsider), ['message-b'], 'unrelated coach sees only own client message thread');
    assert.deepEqual(await visibleMessages(ids.clientA), ['message-a'], 'client sees only own message thread');

    await db.exec(sql('shared_client_roster_status'));
    await assert.rejects(db.exec(sql('shared_client_roster_status')), { code: '55000' });
    await db.exec('ROLLBACK');
    assert.deepEqual(await joined(ids.primary), ['client-a']);
    assert.deepEqual(await joined(ids.contributor), ['client-a'], 'contributing coach sees joined shared client');
    assert.deepEqual(await joined(ids.delivering), ['client-a'], 'delivering coach sees joined shared client');
    assert.deepEqual(await joined(ids.outsider), ['client-b'], 'unrelated organization sees only own client');
    assert.deepEqual(await joined(ids.head), ['client-a'], 'organization owner sees visible joined client');
    assert.deepEqual(await joined(ids.clientA), [], 'client role never receives coach roster IDs');
    await assert.rejects(as('anon', null, () => db.query('SELECT public.pf_joined_client_ids()')), { code: '42501' });

    await db.query("UPDATE public.coach_client_assignments SET revoked_at=now() WHERE coach_id=$1 AND client_id='client-a'", [ids.contributor]);
    assert.deepEqual(await joined(ids.contributor), [], 'revoked assignment removes joined status immediately');
    assert.deepEqual(await visibleAssessments(ids.contributor), [], 'revoked coach loses shared assessment row visibility');
    assert.deepEqual(await visibleMessages(ids.contributor), [], 'revoked coach loses shared message thread visibility');
    await db.query("UPDATE auth.users SET encrypted_password='' WHERE id=$1", [ids.clientA]);
    assert.deepEqual(await joined(ids.primary), [], 'incomplete client activation is not reported joined');
    await db.query("UPDATE auth.users SET encrypted_password='hash' WHERE id=$1", [ids.clientA]);
    await db.query("UPDATE public.coach_client_assignments SET revoked_at=NULL WHERE coach_id=$1 AND client_id='client-a'", [ids.contributor]);

    const beforeRollback = (await db.query("SELECT pg_get_functiondef('public.pf_joined_client_ids()'::regprocedure) AS def")).rows[0].def;
    assert.notEqual(beforeRollback, originalDef);
    await db.exec(sql('shared_client_roster_status_rollback'));
    assert.deepEqual(await joined(ids.contributor), [], 'rollback restores owner-only behavior');
    const restored = (await db.query("SELECT pg_get_functiondef('public.pf_joined_client_ids()'::regprocedure) AS def")).rows[0].def;
    assert.equal(restored, originalDef, 'rollback restores the exact predecessor function definition');
    await assert.rejects(db.exec(sql('shared_client_roster_status_rollback')), { code: '55000' });
    await db.exec('ROLLBACK');
    console.log('PASS: shared-client joined status, shared assessment/message row isolation, revocation, negative role isolation, replay refusal and rollback');
  } finally {
    await db.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
