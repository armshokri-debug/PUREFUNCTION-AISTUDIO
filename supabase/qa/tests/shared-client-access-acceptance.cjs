const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');

const sql = name => readFileSync(resolve(__dirname, '../../proposals', name + '.sql'), 'utf8');
const COACH = '00000000-0000-0000-0000-000000000001';
const TRAINER_B = '00000000-0000-0000-0000-000000000002';
const ATHLETE = '00000000-0000-0000-0000-000000000003';

/**
 * PGlite's multi-statement exec cannot reconcile repeated named input
 * parameters across statements, so every statement runs separately, splitting
 * only outside dollar-quoted bodies.
 */
function statements(text) {
  const out = [];
  let current = '';
  let dollarTag = null;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    current += character;
    if (dollarTag === null) {
      if (character === '$') {
        const tag = /^\$[a-zA-Z0-9_]*\$/.test(text.slice(index)) ? text.slice(index).match(/^\$[a-zA-Z0-9_]*\$/)[0] : null;
        if (tag) { dollarTag = tag; current += tag.slice(1); index += tag.length - 1; }
      } else if (character === ';') {
        if (current.trim()) out.push(current.trim());
        current = '';
      }
    } else if (text.startsWith(dollarTag, index)) {
      current += dollarTag.slice(1);
      index += dollarTag.length - 1;
      dollarTag = null;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

async function apply(db, text) {
  for (const statement of statements(text)) await db.exec(statement);
}

/** The verified deployed predicates (run 50371803481 diagnostic), verbatim. */
const DEPLOYED = `
  CREATE FUNCTION private.basic_is_coach() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
    $$ SELECT EXISTS (SELECT FROM public.profiles WHERE id = auth.uid() AND role = 'coach') $$;
  CREATE FUNCTION private.my_client_id() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
    $$ SELECT p.client_id FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'client' $$;
  CREATE FUNCTION private.can_manage_client(p_client_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
    $$ SELECT private.basic_is_coach() AND EXISTS (
         SELECT 1 FROM public.clients c WHERE c.id = p_client_id AND c.coach_id = auth.uid()) $$;
  CREATE POLICY "clients scoped read" ON public.clients FOR SELECT TO authenticated
    USING ((private.basic_is_coach() AND coach_id = auth.uid()) OR (id = private.my_client_id()));
  CREATE POLICY "clients scoped update" ON public.clients FOR UPDATE TO authenticated
    USING (private.can_manage_client(id) OR (id = private.my_client_id()));
  CREATE POLICY "clients scoped delete" ON public.clients FOR DELETE TO authenticated
    USING (private.can_manage_client(id));
  CREATE POLICY "workouts scoped read" ON public.workouts FOR SELECT TO authenticated
    USING ((private.basic_is_coach() AND client_id IN (
      SELECT c.id FROM public.clients c WHERE c.coach_id = auth.uid()))
      OR (client_id = private.my_client_id()));
  CREATE POLICY "workouts coach update" ON public.workouts FOR UPDATE TO authenticated
    USING (private.can_manage_client(client_id));
  CREATE POLICY "workouts coach delete" ON public.workouts FOR DELETE TO authenticated
    USING (private.can_manage_client(client_id));
  CREATE POLICY "notes scoped read" ON public.coach_notes_secure FOR SELECT TO authenticated
    USING (private.can_manage_client(client_id) OR (shared AND client_id = private.my_client_id()));
  GRANT SELECT ON public.clients, public.workouts, public.coach_notes_secure TO authenticated;
  GRANT EXECUTE ON FUNCTION private.basic_is_coach(), private.my_client_id(),
    private.can_manage_client(text) TO authenticated;
`;

async function run() {
  const db = new PGlite();
  try {
    await apply(db, `
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA auth, private TO authenticated;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz);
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
      CREATE TABLE public.coach_client_assignments(coach_id uuid, client_id text, assignment_role text, revoked_at timestamptz);
      ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.workouts ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.coach_notes_secure ENABLE ROW LEVEL SECURITY;
    `);
    await apply(db, DEPLOYED);
    await apply(db, `
      INSERT INTO auth.users VALUES
        ('${COACH}', 'trainer-a@example.invalid', now()),
        ('${TRAINER_B}', 'trainer-b@example.invalid', now()),
        ('${ATHLETE}', 'athlete@example.invalid', now());
      INSERT INTO public.profiles VALUES
        ('${COACH}', NULL, 'coach', 'Trainer A'),
        ('${TRAINER_B}', NULL, 'coach', 'Trainer B'),
        ('${ATHLETE}', 'client-a', 'client', 'Athlete');
      INSERT INTO public.clients VALUES
        ('client-a', 'athlete@example.invalid', '{"name":"Athlete"}'::jsonb, now(), '${COACH}', NULL),
        ('client-b', 'remote@example.invalid', '{"name":"Remote"}'::jsonb, now(), '${TRAINER_B}', NULL);
      INSERT INTO public.workouts VALUES
        ('w-shared', 'client-a', '2026-12-14', '{"title":"Shared plan"}'::jsonb, now());
      INSERT INTO public.coach_notes_secure VALUES
        ('note-shared', 'client-a', '2026-12-14', '${COACH}', 'Shared cue', true, false),
        ('note-private', 'client-a', '2026-12-14', '${COACH}', 'Private cue', false, false);
      -- The incident state: the administrator already granted TRAINER_B a
      -- contributing assignment through the existing Shared Access RPC flow.
      INSERT INTO public.coach_client_assignments VALUES ('${TRAINER_B}', 'client-a', 'contributing', NULL);
    `);

    const as = async (uid, execute) => {
      await db.exec('SET ROLE authenticated');
      try {
        await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
        return await execute();
      } finally { await db.exec('RESET ROLE'); }
    };
    const visible = uid => as(uid, () => db.query('SELECT id FROM public.clients ORDER BY id').then(r => r.rows.map(x => x.id)));

    /* ---------- reproduce the reported incident on the deployed predicates ---------- */
    assert.deepEqual(await visible(COACH), ['client-a'], 'owning trainer sees exactly their client');
    assert.deepEqual(await visible(TRAINER_B), ['client-b'],
      'reproduced: the contributing grant exists but no deployed read policy honors it');

    /* ---------- apply the fix; the preflight refuses a second application ---------- */
    await apply(db, sql('shared_client_access'));
    const preflight = sql('shared_client_access').slice(
      sql('shared_client_access').indexOf('DO $preflight$'),
      sql('shared_client_access').indexOf('END $preflight$;') + 'END $preflight$;'.length);
    await assert.rejects(apply(db, 'BEGIN;\n' + preflight), { code: '55000' });

    /* ---------- the granted trainer sees the shared client, history and shared notes ---------- */
    assert.deepEqual(await visible(TRAINER_B), ['client-a', 'client-b'], 'contributing grant makes the shared client visible');
    const workouts = await as(TRAINER_B, () => db.query('SELECT id FROM public.workouts ORDER BY id').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(workouts, ['w-shared'], 'assigned trainer reads the shared client history');
    const notes = await as(TRAINER_B, () => db.query('SELECT id, text FROM public.coach_notes_secure ORDER BY id').then(r => r.rows));
    assert.deepEqual(notes.map(n => n.id), ['note-shared'], 'contributing trainer sees shared notes only, never private ones');

    /* ---------- the owner keeps full access; private notes stay private ---------- */
    assert.deepEqual(await visible(COACH), ['client-a'], 'owning trainer unchanged');
    const ownerNotes = await as(COACH, () => db.query('SELECT id FROM public.coach_notes_secure ORDER BY id').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(ownerNotes, ['note-private', 'note-shared'], 'owning coach still sees both notes');
    const athleteNotes = await as(ATHLETE, () => db.query('SELECT id FROM public.coach_notes_secure ORDER BY id').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(athleteNotes, ['note-shared'], 'the client sees only shared notes');

    /* ---------- revocation removes access immediately ---------- */
    await db.query("UPDATE public.coach_client_assignments SET revoked_at = now() WHERE coach_id = $1", [TRAINER_B]);
    assert.deepEqual(await visible(TRAINER_B), ['client-b'], 'revoking the assignment removes shared access immediately');

    console.log('PASS: shared-client access reproduces the incident, widens reads only, isolates private notes and honors revocation');
  } finally { await db.close(); }
}
run().catch(error => {
  console.error('shared-client-access-acceptance failed:', error?.message ?? error);
  process.exitCode = 1;
});
