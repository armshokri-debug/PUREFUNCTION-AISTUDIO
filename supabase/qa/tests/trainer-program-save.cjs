// P0 program persistence reproduction against the deployed definition.
// Fixture only: synthetic identities, no database connection.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');

const proposal = name => readFileSync(path.join(__dirname, '../../proposals', name + '.sql'), 'utf8');
// The deployed definition ships in trainer_program_library.sql; the fix is the
// reviewed replacement in trainer_program_membership.sql.
const definition = (sql, routine) => {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.' + routine + '(') >= 0
    ? sql.indexOf('CREATE OR REPLACE FUNCTION public.' + routine + '(')
    : sql.indexOf('CREATE FUNCTION public.' + routine + '(');
  assert(start >= 0, 'missing routine ' + routine);
  const end = sql.indexOf('END $$;', start);
  assert(end > start, 'unterminated routine ' + routine);
  return sql.slice(start, end + 'END $$;'.length);
};
const deployed = definition(proposal('trainer_program_library'), 'pf_save_trainer_program');
const fixed = proposal('trainer_program_membership');

const phase = proposal('coaching_intelligence_phase1');
function section(start, end) {
  const i = phase.indexOf(start), j = phase.indexOf(end, i);
  assert(i >= 0 && j > i);
  return phase.slice(i, j);
}
const ids = {
  head: '00000000-0000-4000-8000-000000000001',
  trainer: '00000000-0000-4000-8000-000000000002',
  unlisted: '00000000-0000-4000-8000-000000000003',
  unverified: '00000000-0000-4000-8000-000000000004',
  athlete: '00000000-0000-4000-8000-000000000005',
  later: '00000000-0000-4000-8000-000000000006'
};
const org = '10000000-0000-4000-8000-000000000001';
const otherOrg = '10000000-0000-4000-8000-000000000002';

const program = (id, overrides = {}) => ({
  id, name: 'Minimal strength block', scope: 'program', createdAt: '2026-12-16T00:00:00.000Z',
  days: [{ offset: 0, workout: { id: id + '-w1', date: '2026-12-16', title: 'Day 1', status: 'planned', blocks: [
    { id: id + '-b1', exerciseId: 'ex-squat', name: 'Squat', sets: 3, reps: '8', loadKg: 40, restSec: 90, notes: '', loggedSets: [] }
  ] } }],
  library: { category: 'Strength', goal: 'Build a base', status: 'ready', duration: { value: 4, unit: 'weeks' }, sessionsPerWeek: 1 },
  ...overrides
});

(async () => {
  const db = new PGlite();
  // Every actor-scoped assertion runs as `authenticated`, never as the fixture
  // superuser: pf_save_trainer_program is SECURITY DEFINER, so a superuser
  // session would pass even if the execute grant were missing. current_user is
  // asserted so a later edit cannot silently regain superuser rights.
  const as = async (actor, work) => {
    await db.exec('SET ROLE authenticated');
    try {
      const who = (await db.query('SELECT current_user AS role')).rows[0].role;
      assert.equal(who, 'authenticated', 'actor context must be the authenticated role');
      await db.query("SELECT set_config('fixture.actor',$1,false)", [ids[actor] || actor]);
      return await work();
    } finally { await db.exec('RESET ROLE'); }
  };
  const save = (id, version, data) => db.query('SELECT public.pf_save_trainer_program($1,$2,$3::jsonb) AS version', [id, version, JSON.stringify(data)]);
  const members = async () => (await db.query('SELECT user_id, organization_id, org_role FROM public.org_members ORDER BY user_id')).rows;
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated;
      CREATE SCHEMA auth; CREATE SCHEMA private;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('fixture.actor', true),'')::uuid $$;
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, role text, display_name text);
      CREATE TABLE private.coach_allowlist(email text PRIMARY KEY);
      CREATE TABLE public.organizations(id uuid PRIMARY KEY, name text);
      CREATE TABLE public.org_members(user_id uuid PRIMARY KEY, organization_id uuid, org_role text, deactivated_at timestamptz);
      CREATE TABLE public.program_templates(id text PRIMARY KEY, owner_id uuid NOT NULL, data jsonb NOT NULL,
        version bigint NOT NULL DEFAULT 1, program_number bigint GENERATED ALWAYS AS IDENTITY);
      ${section('CREATE TABLE IF NOT EXISTS private.program_versions', 'REVOKE ALL ON private.program_versions')}
      ${section('CREATE OR REPLACE FUNCTION private.pf_template_version()', 'FOR EACH ROW EXECUTE FUNCTION private.pf_template_version();')}
      FOR EACH ROW EXECUTE FUNCTION private.pf_template_version();
      CREATE FUNCTION private.basic_is_coach() RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.profiles WHERE id=auth.uid() AND role='coach') $$;
      CREATE FUNCTION private.pf_org_of_user(p_user_id uuid) RETURNS uuid
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT organization_id FROM public.org_members WHERE user_id=p_user_id AND deactivated_at IS NULL $$;
      CREATE FUNCTION private.pf_preserve_program_identity() RETURNS trigger
      LANGUAGE plpgsql SET search_path='' AS $$
        BEGIN
          IF (NEW.id,NEW.owner_id,NEW.program_number) IS DISTINCT FROM (OLD.id,OLD.owner_id,OLD.program_number) THEN
            RAISE EXCEPTION 'Program identity is immutable' USING ERRCODE='42501';
          END IF;
          RETURN NEW;
        END $$;
      CREATE TRIGGER program_identity BEFORE UPDATE ON public.program_templates
        FOR EACH ROW EXECUTE FUNCTION private.pf_preserve_program_identity();
      INSERT INTO auth.users VALUES
        ('${ids.head}','head@example.test',now()), ('${ids.trainer}','trainer@example.test',now()),
        ('${ids.unlisted}','unlisted@example.test',now()), ('${ids.unverified}','unverified@example.test',NULL),
        ('${ids.later}','later@example.test',now()), ('${ids.athlete}','athlete@example.test',now());
      INSERT INTO private.coach_allowlist VALUES ('head@example.test'),('trainer@example.test'),('unverified@example.test'),('athlete@example.test');
      INSERT INTO public.profiles VALUES
        ('${ids.head}','coach',''), ('${ids.trainer}','coach',''), ('${ids.unlisted}','coach',''),
        ('${ids.unverified}','coach',''), ('${ids.later}','coach',''), ('${ids.athlete}','client','');
      INSERT INTO public.organizations VALUES ('${org}','Pure Function');
      -- Only the Head Coach is enrolled, as on a fresh production deployment.
      INSERT INTO public.org_members VALUES ('${ids.head}','${org}','owner',NULL);
      -- Mirror the deployed grants and policies, not looser ones:
      --   coaching_intelligence_phase1: GRANT SELECT ON public.org_members TO authenticated
      --   baseline_fixture: program_templates RLS (read/insert/delete own,
      --   direct UPDATE denied) — direct writes go through the RPC only.
      GRANT USAGE ON SCHEMA auth,private TO authenticated;
      GRANT SELECT ON public.org_members TO authenticated;
      ALTER TABLE public.org_members ENABLE ROW LEVEL SECURITY;
      ${section('CREATE OR REPLACE FUNCTION private.pf_is_org_owner(', '-- An existing coach')}
      ${section('CREATE POLICY "org members self read"', 'CREATE POLICY "org members owner insert"')}
      GRANT SELECT, INSERT, DELETE, UPDATE ON public.program_templates TO authenticated;
      ALTER TABLE public.program_templates ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "coach templates read" ON public.program_templates FOR SELECT TO authenticated
        USING ((SELECT private.basic_is_coach()) AND owner_id=(SELECT auth.uid()));
      CREATE POLICY "coach templates insert" ON public.program_templates FOR INSERT TO authenticated
        WITH CHECK ((SELECT private.basic_is_coach()) AND owner_id=(SELECT auth.uid()));
      CREATE POLICY "coach templates delete" ON public.program_templates FOR DELETE TO authenticated
        USING ((SELECT private.basic_is_coach()) AND owner_id=(SELECT auth.uid()));
      CREATE POLICY "coach templates deny direct update" ON public.program_templates FOR UPDATE TO authenticated
        USING (false) WITH CHECK (false);
    `);

    // --- Reproduction with the deployed definition -------------------------
    await db.exec(deployed);
    await as('trainer', async () => {
      await assert.rejects(save('deployed-program', null, program('deployed-program')), { code: '42501' });
    });
    const before = await members();
    assert.deepEqual(before.map(row => row.user_id), [ids.head], 'deployed save refused and enrolled nobody');
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.program_templates WHERE owner_id=$1", [ids.trainer])).rows[0].n, 0,
      'nothing was written by the refused save');
    console.log('REPRODUCED: a verified allowlisted trainer without an organization membership cannot save (42501)');

    // --- The reviewed replacement ------------------------------------------
    await db.exec(fixed);
    await db.exec('SET ROLE anon');
    try { await assert.rejects(save('anon', null, program('anon')), { code: '42501' }); }
    finally { await db.exec('RESET ROLE'); }

    const accepted = await as('trainer', async () => {
      const first = await save('trainer-program', null, program('trainer-program'));
      assert.equal(first.rows[0].version, 1, 'first revision');
      return first.rows[0].version;
    });
    const enrolled = (await members()).filter(row => row.user_id === ids.trainer);
    assert.deepEqual(enrolled, [{ user_id: ids.trainer, organization_id: org, org_role: 'trainer' }],
      'exactly one membership in the single organization');
    console.log('PASS: the eligible trainer is enrolled once and saves revision ' + accepted);

    // Idempotent membership: a second save must not add another row or fail.
    await as('trainer', async () => {
      assert.deepEqual((await members()).map(r => r.user_id), [ids.trainer]);
      const second = await save('trainer-program', 1, program('trainer-program', { name: 'Minimal strength block v2' }));
      assert.equal(second.rows[0].version, 2, 'second revision');
      await assert.rejects(save('trainer-program', 1, program('trainer-program')), { code: '40001' });
    });
    assert.equal((await members()).filter(row => row.user_id === ids.trainer).length, 1, 'one membership after re-save');
    console.log('PASS: editing keeps optimistic concurrency (40001 on a stale revision) and does not duplicate membership');

    // Head Coach keeps working and owns their own program.
    await as('head', async () => {
      assert.equal((await save('head-program', null, program('head-program'))).rows[0].version, 1);
    });
    // Head Coach may see the trainer's ready program through the organization.
    assert.equal((await members()).length, 2, 'head plus enrolled trainer');
    console.log('PASS: Head Coach saves independently');

    // Validation is unchanged by the fix.
    await as('trainer', async () => {
      await assert.rejects(save('invalid-category', null, program('invalid-category', { library: { category: '  ', goal: '', status: 'draft', duration: { value: 4, unit: 'weeks' }, sessionsPerWeek: 1 } })), { code: '22023' });
      await assert.rejects(save('invalid-offset', null, program('invalid-offset', { days: [{ offset: 99, workout: program('x').days[0].workout }] })), { code: '22023' });
      await assert.rejects(save('wrong-id', null, program('other-id')), { code: '22023' });
      await assert.rejects(save('empty-ready', null, program('empty-ready', { days: [] })), { code: '22023' });
    });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.program_templates WHERE id LIKE 'invalid-%' OR id IN ('wrong-id','empty-ready')")).rows[0].n, 0,
      'rejected payloads wrote nothing');
    console.log('PASS: payload validation still refuses bad programmes without writing');

    // Ownership cannot move. The deployed "deny direct update" policy refuses a
    // browser UPDATE outright; if it were reachable, the identity trigger raises
    // 42501. Either way the accepted write is unchanged.
    await as('trainer', async () => {
      try {
        await db.query("UPDATE public.program_templates SET owner_id=$1 WHERE id='trainer-program'", [ids.unlisted]);
      } catch (error) {
        assert.equal(error.code, '42501');
      }
    });
    assert.equal((await db.query("SELECT owner_id FROM public.program_templates WHERE id='trainer-program'")).rows[0].owner_id,
      ids.trainer, 'ownership cannot be reassigned');
    console.log('PASS: program ownership cannot be reassigned');

    // --- Negative authorization --------------------------------------------
    await as('athlete', async () => {
      await assert.rejects(save('client-program', null, program('client-program')), { code: '42501' });
    });
    await as('unverified', async () => {
      await assert.rejects(save('unverified-program', null, program('unverified-program')), { code: '42501' });
    });
    // A verified coach who is not on the allowlist is refused and not enrolled.
    await as('unlisted', async () => {
      await assert.rejects(save('unlisted-program', null, program('unlisted-program')), { code: '42501' });
    });
    const after = await members();
    assert.deepEqual(after.filter(row => [ids.athlete, ids.unverified, ids.unlisted].includes(row.user_id)), [],
      'no membership for a client, an unverified coach or an unlisted coach');
    console.log('PASS: client, unverified coach and unlisted coach are refused and never enrolled');

    await db.query('UPDATE public.org_members SET deactivated_at=now() WHERE user_id=$1', [ids.trainer]);
    await as('trainer', () => assert.rejects(save('trainer-program', 2, program('trainer-program')), { code: '42501' }));
    await db.query('UPDATE public.org_members SET deactivated_at=NULL WHERE user_id=$1', [ids.trainer]);
    await as('head', () => assert.rejects(save('trainer-program', 2, program('trainer-program')), { code: '40001' }));
    // Multiple organizations must fail closed even for a verified, allowlisted
    // trainer who is not yet enrolled: the single-organization rule keeps its
    // guarantee, so the fix can never pick an organization on the owner's behalf.
    await db.query('INSERT INTO public.organizations VALUES ($1,$2)', [otherOrg, 'Second organization']);
    await db.query("INSERT INTO private.coach_allowlist VALUES ('later@example.test')");
    await as('later', async () => {
      await assert.rejects(save('multi-org-listed', null, program('multi-org-listed')), { code: '42501' });
    });
    assert.deepEqual((await members()).filter(row => [ids.unverified, ids.later].includes(row.user_id)), [],
      'no enrollment while more than one organization exists');
    console.log('PASS: with more than one organization an unenrolled trainer still fails closed');
    const snapshot = async () => [(await members()), (await db.query('SELECT * FROM public.program_templates ORDER BY id')).rows];
    const saved = await snapshot();
    await db.exec(proposal('trainer_program_membership_rollback'));
    assert.deepEqual(await snapshot(), saved);
    await as('trainer', () => save('trainer-program', 2, program('trainer-program')));
    console.log('PASS: role boundaries, inactive trainers, rollback and legacy saves');
  } finally {
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
