const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');

const sql = name => readFileSync(resolve(__dirname, '../../proposals', name + '.sql'), 'utf8');
const HEAD = '00000000-0000-0000-0000-000000000001';
const TRAINER_A = '00000000-0000-0000-0000-000000000002';
const TRAINER_B = '00000000-0000-0000-0000-000000000003';
const OUTSIDER = '00000000-0000-0000-0000-000000000004';
const ATHLETE = '00000000-0000-0000-0000-000000000005';
const ORG = '00000000-0000-0000-0000-000000000006';
const OTHER_ORG = '00000000-0000-0000-0000-000000000007';

const CLIENTS_VISIBLE = 'client-a';

async function run() {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA auth, private TO authenticated;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, is_anonymous boolean);
      CREATE TABLE public.clients(
        id text PRIMARY KEY, email text NOT NULL DEFAULT '', data jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(), coach_id uuid, organization_id uuid);
      CREATE TABLE public.workouts(
        id text PRIMARY KEY, client_id text NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
        date date NOT NULL, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (client_id, date));
      CREATE TABLE public.coach_notes_secure(
        id text PRIMARY KEY, client_id text NOT NULL, date date NOT NULL,
        author_id uuid, text text NOT NULL, shared boolean NOT NULL DEFAULT false,
        pinned boolean NOT NULL DEFAULT false);
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, client_id text, role text, display_name text);
      CREATE TABLE public.org_members(organization_id uuid, user_id uuid, deactivated_at timestamptz);
      CREATE TABLE public.coach_client_assignments(
        coach_id uuid, client_id text, assignment_role text, revoked_at timestamptz);
      ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.workouts ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.coach_notes_secure ENABLE ROW LEVEL SECURITY;
      -- Mirror the verified fixtures' grants: RLS decides visibility, the grant
      -- decides reachability. Without them the authenticated role is refused.
      GRANT SELECT ON public.clients, public.workouts, public.coach_notes_secure TO authenticated;
      CREATE FUNCTION private.basic_is_coach() RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.profiles WHERE id = auth.uid() AND role = 'coach') $$;
      CREATE FUNCTION private.my_client_id() RETURNS text
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT client_id FROM public.profiles WHERE id = auth.uid() AND role = 'client' $$;
      CREATE FUNCTION private.can_manage_client(p_client text) RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.clients WHERE id = p_client AND coach_id = auth.uid()) $$;
      -- The deployed incident shape: delivery-only assignments can read.
      -- Verbatim deployed predicates (coaching_intelligence_phase1.sql); only the
      -- PGlite-excecuted parameter name differs (positional calls unaffected).
      CREATE FUNCTION private.pf_can_deliver_for_client(p_client text) RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT private.can_manage_client(p_client) OR (private.basic_is_coach() AND EXISTS (
             SELECT 1 FROM public.clients c JOIN public.coach_client_assignments a ON a.client_id = c.id
             JOIN public.org_members m ON m.user_id = a.coach_id AND m.organization_id = c.organization_id
             WHERE c.id = p_client AND m.user_id = auth.uid() AND m.deactivated_at IS NULL
               AND a.revoked_at IS NULL AND a.assignment_role = 'delivering')) $$;
      CREATE FUNCTION private.pf_can_read_client(p_client text) RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT coalesce(p_client = private.my_client_id(), false)
             OR private.pf_can_deliver_for_client(p_client) $$;
      CREATE POLICY "clients scoped read" ON public.clients FOR SELECT TO authenticated
        USING ((SELECT private.pf_can_read_client(id)));
      CREATE POLICY "workouts scoped read" ON public.workouts FOR SELECT TO authenticated
        USING ((SELECT private.pf_can_read_client(client_id)));
      CREATE POLICY "notes scoped read" ON public.coach_notes_secure FOR SELECT TO authenticated
        USING (private.pf_can_deliver_for_client(client_id)
          OR (shared AND client_id = private.my_client_id()));
      GRANT EXECUTE ON FUNCTION private.pf_can_read_client(text), private.basic_is_coach(),
        private.my_client_id(), private.can_manage_client(text),
        private.pf_can_deliver_for_client(text) TO authenticated;
      INSERT INTO auth.users VALUES
        ('${HEAD}', 'head@example.invalid', now(), false),
        ('${TRAINER_A}', 'trainer-a@example.invalid', now(), false),
        ('${TRAINER_B}', 'trainer-b@example.invalid', now(), false),
        ('${OUTSIDER}', 'outsider@example.invalid', now(), false),
        ('${ATHLETE}', 'athlete@example.invalid', now(), false);
      INSERT INTO public.profiles VALUES
        ('${HEAD}', NULL, 'coach', 'Head'),
        ('${TRAINER_A}', NULL, 'coach', 'Trainer A'),
        ('${TRAINER_B}', NULL, 'coach', 'Trainer B'),
        ('${OUTSIDER}', NULL, 'coach', 'Outsider'),
        ('${ATHLETE}', '${CLIENTS_VISIBLE}', 'client', 'Athlete');
      INSERT INTO public.org_members VALUES ('${ORG}', '${TRAINER_A}', NULL), ('${ORG}', '${TRAINER_B}', NULL);
      -- The incident state: the administrator already granted TRAINER_B a
      -- contributing assignment through the existing Shared Access RPC flow.
      INSERT INTO public.coach_client_assignments VALUES ('${TRAINER_B}', '${CLIENTS_VISIBLE}', 'contributing', NULL);
      INSERT INTO public.clients VALUES
        ('${CLIENTS_VISIBLE}', 'athlete@example.invalid', '{"name":"Athlete"}'::jsonb, now(), '${TRAINER_A}', '${ORG}'),
        ('client-other-org', 'remote@example.invalid', '{"name":"Remote"}'::jsonb, now(), '${OUTSIDER}', '${OTHER_ORG}');
      INSERT INTO public.workouts VALUES
        ('w-shared', '${CLIENTS_VISIBLE}', '2026-12-14', '{"title":"Shared plan"}'::jsonb, now());
      INSERT INTO public.coach_notes_secure VALUES
        ('note-shared', '${CLIENTS_VISIBLE}', '2026-12-14', '${TRAINER_A}', 'Shared cue', true, false),
        ('note-private', '${CLIENTS_VISIBLE}', '2026-12-14', '${TRAINER_A}', 'Private cue', false, false);
    `);

    const as = async (uid, execute) => {
      await db.exec('SET ROLE authenticated');
      try {
        await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
        return await execute();
      } finally { await db.exec('RESET ROLE'); }
    };
    const visible = uid => as(uid, () => db.query('SELECT id FROM public.clients ORDER BY id').then(r => r.rows.map(x => x.id)));

    /* ---------- reproduce the reported incident on the deployed shape ---------- */
    assert.deepEqual(await visible(TRAINER_A), [CLIENTS_VISIBLE], 'owning trainer sees exactly their client');
    assert.deepEqual(await visible(TRAINER_B), [],
      'reproduced: the contributing grant exists but the deployed predicate hides the client');

    /* ---------- apply the fix; the preflight refuses a second application ---------- */
    await db.exec(sql('shared_client_access'));
    await assert.rejects(db.exec(sql('shared_client_access')), { code: '55000' });

    /* ---------- trainer B sees the shared client, its workouts and shared notes ---------- */
    assert.deepEqual(await visible(TRAINER_B), [CLIENTS_VISIBLE], 'contributing grant makes the shared client visible');
    const workouts = await as(TRAINER_B, () => db.query('SELECT id FROM public.workouts').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(workouts, ['w-shared'], 'assigned trainer reads the shared client history');
    const notes = await as(TRAINER_B, () => db.query('SELECT id, text FROM public.coach_notes_secure ORDER BY id').then(r => r.rows));
    assert.deepEqual(notes.map(n => n.id), ['note-shared'], 'contributing trainer sees shared notes only, never private ones');
    /* ---------- the owner keeps full access; private notes stay private ---------- */
    assert.deepEqual(await visible(TRAINER_A), [CLIENTS_VISIBLE], 'owning trainer unchanged');
    const ownerNotes = await as(TRAINER_A, () => db.query('SELECT id FROM public.coach_notes_secure ORDER BY id').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(ownerNotes, ['note-private', 'note-shared'], 'owning coach still sees both notes');
    const athleteNotes = await as(ATHLETE, () => db.query('SELECT id FROM public.coach_notes_secure ORDER BY id').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(athleteNotes, ['note-shared'], 'the client sees only shared notes');

    /* ---------- no grant, no access; other organizations stay invisible ---------- */
    assert.deepEqual(await visible(OUTSIDER), ['client-other-org'], 'a coach in another organization sees only their own');
    assert.deepEqual(await visible(HEAD), [], 'an allowlisted coach without membership or assignment sees nothing');
    const revoked = await as(TRAINER_B, async () => {
      await db.query('UPDATE public.coach_client_assignments SET revoked_at = now() WHERE coach_id = $1', [TRAINER_B]);
      return visible(TRAINER_B);
    });
    assert.deepEqual(revoked, [], 'revoking the assignment removes access immediately');

    console.log('PASS: shared-client read access reproduces the incident, widens reads only, and keeps isolation');
  } finally { await db.close(); }
}
run().catch(error => {
  console.error('shared-client-access-acceptance failed:', error?.message ?? error);
  process.exitCode = 1;
});
