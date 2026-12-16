const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');
const proposal = name => readFileSync(path.join(__dirname, '../../proposals', name + '.sql'), 'utf8');
const definitions = (sql, start, end) => sql.slice(sql.indexOf(start), sql.indexOf(end, sql.indexOf(start)));
const actors = Object.fromEntries(['head', 'trainer', 'client', 'outsider'].map((name, index) => [name, '00000000-0000-0000-0000-00000000000' + (index + 1)]));
const org = '10000000-0000-0000-0000-000000000001';
const otherOrg = '10000000-0000-0000-0000-000000000002';

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated;
      CREATE SCHEMA auth; CREATE SCHEMA private; CREATE SCHEMA realtime;
      GRANT USAGE ON SCHEMA auth, private TO authenticated;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz);
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, role text, client_id text);
      CREATE TABLE private.coach_allowlist(email text PRIMARY KEY);
      CREATE TABLE public.org_members(user_id uuid PRIMARY KEY, organization_id uuid, org_role text, deactivated_at timestamptz);
      CREATE TABLE public.clients(id text PRIMARY KEY, email text, coach_id uuid, organization_id uuid);
      CREATE UNIQUE INDEX clients_basic_unique_email ON public.clients(lower(email));
      CREATE TABLE public.workouts(id text PRIMARY KEY, client_id text REFERENCES public.clients(id), date date,
        data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(client_id,date));
      CREATE TABLE public.coach_client_assignments(coach_id uuid, client_id text, assignment_role text, revoked_at timestamptz);
      CREATE TABLE realtime.events(payload jsonb, topic text, private boolean);
      CREATE FUNCTION realtime.send(jsonb,text,text,boolean) RETURNS void LANGUAGE sql AS
        $$ INSERT INTO realtime.events VALUES ($1,$3,$4) $$;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('fixture.actor', true),'')::uuid $$;
      CREATE FUNCTION private.basic_is_coach() RETURNS bool LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.profiles WHERE id=auth.uid() AND role='coach') $$;
      CREATE FUNCTION private.my_client_id() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT client_id FROM public.profiles WHERE id=auth.uid() AND role='client' $$;
    `);
    const phase = proposal('coaching_intelligence_phase1');
    const collaboration = proposal('coach_collaboration');
    await db.exec(definitions(phase, 'CREATE OR REPLACE FUNCTION private.can_manage_client(', 'REVOKE ALL ON FUNCTION private.pf_is_active_member()'));
    await db.exec(definitions(collaboration, 'CREATE OR REPLACE FUNCTION private.pf_broadcast_client_change()', 'CREATE TRIGGER collaboration_notes_live'));
    await db.exec(definitions(proposal('phase1_coach_acceptance'), 'CREATE OR REPLACE FUNCTION public.save_coach_workout_batch', '-- Extend the locked result-field'));
    await db.exec(`
      ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.workouts ENABLE ROW LEVEL SECURITY;
      GRANT SELECT,INSERT ON public.clients,public.workouts TO authenticated;
      GRANT UPDATE ON public.workouts TO authenticated;
      CREATE POLICY workouts_update ON public.workouts FOR UPDATE TO authenticated USING (private.can_manage_client(client_id));
      CREATE POLICY clients_read ON public.clients FOR SELECT TO authenticated USING (private.pf_can_read_client(id));
      CREATE POLICY clients_insert ON public.clients FOR INSERT TO authenticated WITH CHECK (private.basic_is_coach() AND coach_id=auth.uid());
      CREATE POLICY workouts_read ON public.workouts FOR SELECT TO authenticated USING (private.pf_can_read_client(client_id));
      CREATE POLICY workouts_insert ON public.workouts FOR INSERT TO authenticated WITH CHECK (private.can_manage_client(client_id));
      CREATE TRIGGER workouts_live AFTER INSERT OR UPDATE OR DELETE ON public.workouts
        FOR EACH ROW EXECUTE FUNCTION private.pf_broadcast_client_change();
      INSERT INTO auth.users VALUES
      ('${actors.head}','head@example.test',now()), ('${actors.trainer}','trainer@example.test',now()),
      ('${actors.client}','client@example.test',now()), ('${actors.outsider}','outsider@example.test',now());
      INSERT INTO private.coach_allowlist VALUES ('head@example.test'),('trainer@example.test'),('outsider@example.test');
      INSERT INTO public.profiles VALUES ('${actors.head}','coach',NULL),('${actors.trainer}','coach',NULL),
        ('${actors.client}','client','canonical'),('${actors.outsider}','coach',NULL);
      INSERT INTO public.org_members VALUES ('${actors.head}','${org}','owner',NULL),
        ('${actors.trainer}','${org}','trainer',NULL),('${actors.outsider}','${otherOrg}','owner',NULL);
      INSERT INTO public.clients VALUES ('canonical','client@example.test','${actors.head}','${org}');
    `);
    const as = async (actor, fn) => {
      await db.exec('SET ROLE authenticated');
      try {
        await db.query("SELECT set_config('fixture.actor',$1,false)", [actors[actor]]);
        return await fn();
      } finally { await db.exec('RESET ROLE'); }
    };
    const list = table => db.query('SELECT id FROM public.' + table + ' ORDER BY id').then(result => result.rows.map(row => row.id));
    const workout = (id, date, client_id = 'canonical') => ({
      id, date, client_id, expected_version: null, data: { id, date, status: 'planned', blocks: [] }
    });
    const batch = rows => db.query('SELECT * FROM public.save_coach_workout_batch($1::jsonb)', [JSON.stringify(rows)]);
    const occupied = workout('existing', '2026-12-14');
    const recovered = workout('saved-draft', '2026-12-15');
    await as('head', () => batch([occupied]));
    await as('trainer', async () => {
      assert.deepEqual(await list('clients'), []);
      await assert.rejects(db.query('INSERT INTO public.clients VALUES ($1,$2,$3,$4)',
        ['shadow','CLIENT@example.test',actors.trainer,org]), { code: '23505' });
      await assert.rejects(batch([workout('draft', recovered.date, 'shadow')]), { code: '42501' });
      await assert.rejects(batch([recovered]), { code: '42501' });
    });
    // Emulate the authorized transfer's canonical row and primary assignment.
    // Production's transfer RPC itself is covered by the browser journey.
    await db.query('UPDATE public.clients SET coach_id=$1 WHERE id=$2', [actors.trainer,'canonical']);
    await db.query("INSERT INTO public.coach_client_assignments VALUES ($1,'canonical','primary',NULL)", [actors.trainer]);
    await db.exec('TRUNCATE realtime.events');
    await as('trainer', async () => {
      assert.deepEqual(await list('clients'), ['canonical']);
      await assert.rejects(batch([recovered, workout('z-conflict', occupied.date)]), { code: '23505' });
      assert.deepEqual(await list('workouts'), ['existing']);
      assert.deepEqual((await batch([recovered])).rows, (await batch([recovered])).rows);
      await assert.rejects(batch([{ ...recovered, data: { ...recovered.data, title: 'Overwritten' } }]), { code: '40001' });
    });
    for (const actor of ['head','trainer','client']) {
      await as(actor, async () => {
        assert.deepEqual(await list('clients'), ['canonical']);
        assert.deepEqual(await list('workouts'), ['existing','saved-draft']);
      });
    }
    await as('client', () => assert.rejects(batch([workout('forged','2026-12-16')]), { code: '42501' }));
    await as('outsider', async () => {
      assert.deepEqual(await list('clients'), []);
      assert.deepEqual(await list('workouts'), []);
      await assert.rejects(batch([recovered]), { code: '42501' });
    });
    const events = (await db.query('SELECT topic,payload,private FROM realtime.events ORDER BY topic')).rows;
    assert.deepEqual(events, ['head','trainer','client'].map(actor => ({
      topic: 'user:' + actors[actor], private: true,
      payload: { table: 'workouts', operation: 'INSERT', client_id: 'canonical' }
    })));
    console.log('PASS: canonical identity, insert-only recovery, organization RLS, and exact private Realtime audience');
    // Exercise the deployed assignment, receipt, source trigger and batch together.
    await db.exec(`
      ALTER TABLE public.profiles ADD COLUMN display_name text;
      CREATE TABLE public.program_templates(id text PRIMARY KEY, owner_id uuid, data jsonb, version bigint DEFAULT 1);
      CREATE TABLE public.coach_notes_secure(id text);
    `);
    await db.exec(definitions(phase, 'CREATE OR REPLACE FUNCTION private.pf_org_of_client(', 'CREATE OR REPLACE FUNCTION private.pf_is_org_owner('));
    await db.exec(proposal('trainer_program_library'));
    const plan = { id: 'plan', name: 'Plan', library: { status: 'ready', category: 'Strength',
      duration: { value: 1, unit: 'weeks' }, sessionsPerWeek: 1 },
      days: [{ offset: 0, workout: { title: 'Squat', blocks: [{ id: 'b', name: 'Squat', sets: 2 }] } }] };
    const assign = (request, revision = 1) => db.query(`SELECT public.pf_assign_trainer_program(
      $1,'plan',$2,'canonical','2027-01-04','{0}',1,'weeks','{2027-01-04}','{}',0) AS receipt`, [request, revision]);
    await as('head', () => db.query("SELECT public.pf_save_trainer_program('plan',NULL,$1)", [plan]));
    for (const actor of ['client','outsider']) {
      await as(actor, () => assert.rejects(assign(actors[actor]), { code: '42501' }));
    }
    await as('trainer', async () => {
      await assert.rejects(assign(actors.trainer,2), { code: '40001' });
      const result = (await assign(actors.trainer)).rows;
      assert.equal(result[0].receipt.assigned, 1);
      assert.deepEqual((await assign(actors.trainer)).rows, result);
      await assert.rejects(assign(actors.head), { code: '40001' });
    });
    await as('client', async () => {
      const { rows } = await db.query("SELECT data FROM public.workouts WHERE date='2027-01-04'");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].data.programSource.createdBy, actors.head);
      assert.equal(rows[0].data.programSource.assignedBy, actors.trainer);
      assert.equal(rows[0].data.status, 'planned');
    });
    console.log('PASS: shared program, assignment authorization, concurrency, replay and attribution');
  } finally { await db.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
