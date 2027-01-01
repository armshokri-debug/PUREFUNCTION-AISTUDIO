// Disposable PostgreSQL WASM test for the additive cross-client group move RPC.
// No production, network, Auth or real data is touched.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');

const sql = (name) => readFileSync(resolve(__dirname, '../../proposals', name + '.sql'), 'utf8');
const ids = Object.fromEntries(['head', 'primary', 'contributor', 'delivering', 'outsider', 'client']
  .map((name, index) => [name, '00000000-0000-4000-8000-00000000000' + (index + 1)]));
const org = '10000000-0000-4000-8000-000000000001';
const otherOrg = '10000000-0000-4000-8000-000000000002';
const OLD = '2020-01-01T00:00:00.000Z';

const iso = (value) => value instanceof Date ? value.toISOString() : new Date(value).toISOString();
const timeOf = (value) => new Date(value).getTime();

function block(overrides = {}) {
  return {
    id: 'b-1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
    loadKg: 24, restSec: 90, notes: 'Tempo note',
    loggedSets: [
      { setNumber: 1, kg: null, reps: null, completed: false },
      { setNumber: 2, kg: null, reps: null, completed: false },
      { setNumber: 3, kg: null, reps: null, completed: false }
    ],
    ...overrides
  };
}

function workout(id, date, overrides = {}) {
  return {
    id, date, title: `Plan ${id}`, focus: 'Strength', durationMin: 40, status: 'planned',
    coachNotes: 'Workout prescription note', blocks: [block()],
    ...overrides
  };
}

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
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz);
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, client_id text, role text);
      CREATE TABLE public.clients(
        id text PRIMARY KEY, email text, coach_id uuid, organization_id uuid,
        data jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE TABLE public.org_members(
        organization_id uuid, user_id uuid, org_role text, deactivated_at timestamptz
      );
      CREATE TABLE public.coach_client_assignments(
        coach_id uuid, client_id text, assignment_role text, revoked_at timestamptz
      );
      CREATE TABLE public.workouts(
        id text PRIMARY KEY,
        client_id text NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
        date date NOT NULL,
        data jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (client_id, date)
      );
      CREATE FUNCTION private.touch_updated_at() RETURNS trigger
      LANGUAGE plpgsql SET search_path = '' AS $$
      BEGIN
        NEW.updated_at := now();
        RETURN NEW;
      END $$;
      CREATE TRIGGER workouts_touch BEFORE UPDATE ON public.workouts
        FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();
      CREATE TABLE public.coach_notes_secure(
        id text PRIMARY KEY, client_id text NOT NULL, date date, text text, shared boolean DEFAULT false
      );
      CREATE TABLE public.coach_messages(
        id text PRIMARY KEY, client_id text NOT NULL, body text, from_coach boolean DEFAULT true
      );
      CREATE FUNCTION private.basic_is_coach() RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT EXISTS (
          SELECT FROM public.profiles p JOIN auth.users u ON u.id = p.id
          WHERE p.id = auth.uid() AND p.role = 'coach' AND u.email_confirmed_at IS NOT NULL
        ) $$;
      CREATE FUNCTION private.my_client_id() RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT client_id FROM public.profiles WHERE id = auth.uid() AND role = 'client' $$;
      CREATE FUNCTION private.can_manage_client(p_client_id text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
        SELECT private.basic_is_coach() AND EXISTS (
          SELECT FROM public.clients c
          JOIN public.org_members m ON m.organization_id = c.organization_id
          WHERE c.id = p_client_id AND m.user_id = auth.uid() AND m.deactivated_at IS NULL
            AND (c.coach_id = m.user_id OR m.org_role = 'owner' OR EXISTS (
              SELECT FROM public.coach_client_assignments a
              WHERE a.client_id = c.id AND a.coach_id = m.user_id AND a.revoked_at IS NULL
                AND a.assignment_role = 'contributing'))
        ) $$;
      INSERT INTO auth.users VALUES
        ('${ids.head}', 'head@qa.invalid', now()),
        ('${ids.primary}', 'primary@qa.invalid', now()),
        ('${ids.contributor}', 'contributor@qa.invalid', now()),
        ('${ids.delivering}', 'delivering@qa.invalid', now()),
        ('${ids.outsider}', 'outsider@qa.invalid', now()),
        ('${ids.client}', 'client@qa.invalid', now());
      INSERT INTO public.profiles VALUES
        ('${ids.head}', NULL, 'coach'),
        ('${ids.primary}', NULL, 'coach'),
        ('${ids.contributor}', NULL, 'coach'),
        ('${ids.delivering}', NULL, 'coach'),
        ('${ids.outsider}', NULL, 'coach'),
        ('${ids.client}', 'client-a', 'client');
      INSERT INTO public.clients(id, email, coach_id, organization_id, data) VALUES
        ('client-a', 'client.a@qa.invalid', '${ids.primary}', '${org}',
          '{"name":"Client A","assessments":[{"id":"assessment-a","notes":{"weight":"Private assessment marker"}}]}'::jsonb),
        ('client-b', 'client.b@qa.invalid', '${ids.primary}', '${org}',
          '{"name":"Client B","assessments":[]}'::jsonb),
        ('client-out', 'client.out@qa.invalid', '${ids.outsider}', '${otherOrg}',
          '{"name":"Outsider Client","assessments":[]}'::jsonb);
      UPDATE public.clients SET updated_at = '2026-01-01T00:00:00.000Z';
      INSERT INTO public.coach_client_assignments VALUES
        ('${ids.contributor}', 'client-a', 'contributing', NULL),
        ('${ids.contributor}', 'client-b', 'contributing', NULL),
        ('${ids.delivering}', 'client-a', 'delivering', NULL);
      INSERT INTO public.org_members VALUES
        ('${org}', '${ids.head}', 'owner', NULL),
        ('${org}', '${ids.primary}', 'trainer', NULL),
        ('${org}', '${ids.contributor}', 'trainer', NULL),
        ('${org}', '${ids.delivering}', 'trainer', NULL),
        ('${otherOrg}', '${ids.outsider}', 'owner', NULL);
      INSERT INTO public.coach_notes_secure VALUES
        ('note-a', 'client-a', DATE '2027-01-04', 'Private coach note marker', false),
        ('shared-note-a', 'client-a', DATE '2027-01-04', 'Shared coach note marker', true);
      INSERT INTO public.coach_messages VALUES
        ('msg-a', 'client-a', 'Private message marker', true),
        ('msg-b', 'client-b', 'Destination message marker', true);
      GRANT SELECT ON public.workouts, public.clients, public.coach_notes_secure, public.coach_messages TO authenticated;
    `);
    await db.exec(sql('cross_client_workout_move'));

    const as = async (uid, execute) => {
      await db.exec('SET ROLE authenticated');
      try {
        await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
        return await execute();
      } finally {
        await db.exec('RESET ROLE');
      }
    };
    const clientVersion = async (id) => {
      const result = await db.query('SELECT updated_at FROM public.clients WHERE id = $1', [id]);
      assert.equal(result.rows.length, 1);
      return result.rows[0].updated_at;
    };
    const workoutVersion = async (id) => {
      const result = await db.query('SELECT updated_at FROM public.workouts WHERE id = $1', [id]);
      assert.equal(result.rows.length, 1);
      return result.rows[0].updated_at;
    };
    const seed = async (id, clientId, date, data = workout(id, date), updatedAt = OLD) => {
      await db.query(
        'INSERT INTO public.workouts(id, client_id, date, data, updated_at) VALUES ($1,$2,$3::date,$4::jsonb,$5::timestamptz)',
        [id, clientId, date, JSON.stringify(data), updatedAt]
      );
    };
    const resetWorkouts = () => db.exec('TRUNCATE public.workouts');
    const rowsFor = async (clientId) => (await db.query(
      'SELECT id, client_id, date, data, updated_at FROM public.workouts WHERE client_id=$1 ORDER BY date, id',
      [clientId]
    )).rows;
    const row = async (id) => (await db.query(
      'SELECT id, client_id, date, data, updated_at FROM public.workouts WHERE id=$1', [id]
    )).rows[0];
    const move = async (actor, moves, options = {}) => {
      const sourceVersion = options.sourceVersion ?? await clientVersion('client-a');
      const destinationVersion = options.destinationVersion ?? await clientVersion('client-b');
      return as(ids[actor], () => db.query(
        `SELECT workout_id, updated_version
           FROM public.pf_move_workouts_between_clients($1,$2,$3::timestamptz,$4::timestamptz,$5::jsonb)
          ORDER BY workout_id`,
        [options.source ?? 'client-a', options.destination ?? 'client-b',
          sourceVersion, destinationVersion, JSON.stringify(moves)]
      )).then((result) => result.rows);
    };
    const moveItem = (id, sourceDate, targetDate, expectedVersion) => ({
      id, source_date: sourceDate, target_date: targetDate, expected_version: expectedVersion
    });
    const expectError = async (promise, code, pattern) => {
      await assert.rejects(promise, (error) => {
        assert.equal(error.code, code);
        if (pattern) assert.match(String(error.message), pattern);
        return true;
      });
    };

    const def = (await db.query(
      "SELECT pg_get_functiondef('public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb)'::regprocedure) AS def"
    )).rows[0].def;
    assert.match(def, /ORDER BY c\.id\s+FOR UPDATE/, 'client rows lock in deterministic id order');
    assert.match(def, /ORDER BY value->>'id'/, 'workout rows lock in deterministic id order');
    assert.match(def, /marker: cross-client-workout-move\/1/);
    assert.match(def, /SECURITY DEFINER/);
    assert.match(def, /search_path/);

    // 1) Multi-row success: all move, stable IDs, new server versions, no
    //    private note/assessment/message transfer, idempotent repeat.
    const a1 = workout('a1', '2027-01-04', { title: 'Source Mon', blocks: [block({ notes: 'Prescription note' })] });
    const a2 = workout('a2', '2027-01-05', { title: 'Source Tue' });
    const stay = workout('stay', '2027-01-06', { title: 'Stay Wed' });
    const keep = workout('keep', '2027-02-01', { title: 'Destination Keep' });
    await seed('a1', 'client-a', '2027-01-04', a1);
    await seed('a2', 'client-a', '2027-01-05', a2);
    await seed('stay', 'client-a', '2027-01-06', stay);
    await seed('keep', 'client-b', '2027-02-01', keep);
    const vA1 = await workoutVersion('a1');
    const vA2 = await workoutVersion('a2');
    const notesBefore = JSON.stringify((await db.query('SELECT * FROM public.coach_notes_secure ORDER BY id')).rows);
    const messagesBefore = JSON.stringify((await db.query('SELECT * FROM public.coach_messages ORDER BY id')).rows);
    const clientsBefore = JSON.stringify((await db.query('SELECT id, data FROM public.clients ORDER BY id')).rows);
    const totalBefore = Number((await db.query('SELECT count(*) AS n FROM public.workouts')).rows[0].n);

    const moves = [
      moveItem('a2', '2027-01-05', '2027-01-12', vA2),
      moveItem('a1', '2027-01-04', '2027-01-11', vA1)
    ];
    const saved = await move('primary', moves);
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.map((entry) => entry.workout_id), ['a1', 'a2']);
    assert.ok(saved.every((entry) => iso(entry.updated_version) !== OLD));
    const movedA1 = await row('a1');
    const movedA2 = await row('a2');
    assert.equal(movedA1.client_id, 'client-b');
    assert.equal(movedA1.date, '2027-01-11');
    assert.deepEqual(movedA1.data, { ...a1, date: '2027-01-11' });
    assert.equal(movedA2.client_id, 'client-b');
    assert.equal(movedA2.date, '2027-01-12');
    assert.deepEqual(movedA2.data, { ...a2, date: '2027-01-12' });
    assert.equal(iso(movedA1.updated_at), iso(saved.find((entry) => entry.workout_id === 'a1').updated_version));
    assert.equal((await rowsFor('client-a')).map((entry) => entry.id).join(','), 'stay');
    assert.equal((await rowsFor('client-b')).map((entry) => entry.id).join(','), 'a1,a2,keep');
    const totalAfter = Number((await db.query('SELECT count(*) AS n FROM public.workouts')).rows[0].n);
    assert.equal(totalAfter, totalBefore, 'no duplicate or missing workout row');
    assert.equal(JSON.stringify((await db.query('SELECT * FROM public.coach_notes_secure ORDER BY id')).rows), notesBefore);
    assert.equal(JSON.stringify((await db.query('SELECT * FROM public.coach_messages ORDER BY id')).rows), messagesBefore);
    assert.equal(JSON.stringify((await db.query('SELECT id, data FROM public.clients ORDER BY id')).rows), clientsBefore);
    const movedText = JSON.stringify([movedA1.data, movedA2.data]);
    assert.ok(!movedText.includes('Private coach note marker'));
    assert.ok(!movedText.includes('Private assessment marker'));
    assert.ok(!movedText.includes('Private message marker'));
    assert.deepEqual((await db.query("SELECT data FROM public.clients WHERE id='client-b'")).rows[0].data,
      { name: 'Client B', assessments: [] });
    const repeated = await move('primary', moves);
    assert.deepEqual(repeated, saved, 'exact repeated request returns the same versions');
    assert.equal(timeOf((await row('a1')).updated_at), timeOf(movedA1.updated_at));
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM public.workouts')).rows[0].n), totalBefore);

    // Fresh role/session readback sees the committed destination rows.
    const freshB = await as(ids.head, () => db.query(
      "SELECT id FROM public.workouts WHERE client_id='client-b' ORDER BY id"
    )).then((result) => result.rows.map((entry) => entry.id));
    assert.deepEqual(freshB, ['a1', 'a2', 'keep']);

    // 2) Client and workout versions are both checked; nothing changes on refusal.
    await expectError(move('primary', moves, { sourceVersion: '2020-01-01T00:00:00.000Z' }),
      'PT409', /Client changed/);
    await expectError(move('primary', moves, { destinationVersion: '2020-01-01T00:00:00.000Z' }),
      'PT409', /Client changed/);
    assert.equal((await row('a1')).client_id, 'client-b');
    assert.equal(timeOf((await row('a1')).updated_at), timeOf(movedA1.updated_at));

    // 3) Occupied destination and second-row failure roll back the whole batch.
    await resetWorkouts();
    const b1 = workout('b1', '2027-01-04');
    const b2 = workout('b2', '2027-01-05');
    await seed('b1', 'client-a', '2027-01-04', b1);
    await seed('b2', 'client-a', '2027-01-05', b2);
    await seed('occupied', 'client-b', '2027-01-12', workout('occupied', '2027-01-12'));
    const vB1 = await workoutVersion('b1');
    const vB2 = await workoutVersion('b2');
    await expectError(move('primary', [
      moveItem('b1', '2027-01-04', '2027-01-11', vB1),
      moveItem('b2', '2027-01-05', '2027-01-12', vB2)
    ]), '23505', /Destination day occupied/);
    assert.deepEqual((await rowsFor('client-a')).map((entry) => entry.id), ['b1', 'b2']);
    assert.deepEqual((await rowsFor('client-b')).map((entry) => entry.id), ['occupied']);
    assert.equal(timeOf((await row('b1')).updated_at), new Date(vB1).getTime());
    assert.equal(timeOf((await row('b2')).updated_at), new Date(vB2).getTime());

    await resetWorkouts();
    await seed('c1', 'client-a', '2027-01-04', workout('c1', '2027-01-04'));
    await seed('c2', 'client-a', '2027-01-05', workout('c2', '2027-01-05', {
      status: 'planned',
      blocks: [block({ loggedSets: [{ setNumber: 1, kg: 40, reps: null, completed: false }] })]
    }));
    const vC1 = await workoutVersion('c1');
    const vC2 = await workoutVersion('c2');
    await expectError(move('primary', [
      moveItem('c1', '2027-01-04', '2027-01-11', vC1),
      moveItem('c2', '2027-01-05', '2027-01-12', vC2)
    ]), 'PT409', /Workout has recorded results/);
    assert.deepEqual((await rowsFor('client-a')).map((entry) => entry.id), ['c1', 'c2']);
    assert.deepEqual((await rowsFor('client-b')), []);

    await resetWorkouts();
    await seed('d1', 'client-a', '2027-01-04', workout('d1', '2027-01-04'));
    await seed('d2', 'client-a', '2027-01-05', workout('d2', '2027-01-05'), '2020-01-02T00:00:00.000Z');
    const vD1 = await workoutVersion('d1');
    await expectError(move('primary', [
      moveItem('d1', '2027-01-04', '2027-01-11', vD1),
      moveItem('d2', '2027-01-05', '2027-01-12', OLD)
    ]), 'PT409', /Workout changed/);
    assert.deepEqual((await rowsFor('client-a')).map((entry) => entry.id), ['d1', 'd2']);
    assert.deepEqual((await rowsFor('client-b')), []);

    // 4) Every recorded-result shape, including weight-only logging, is refused.
    const protectedCases = [
      ['completed status', { status: 'completed' }],
      ['completedAt alone', { completedAt: '2027-01-04T10:00:00.000Z' }],
      ['session RPE', { sessionRpe: 7 }],
      ['client feedback', { clientFeedback: 'Felt strong' }],
      ['block RPE', { blocks: [block({ rpe: 8 })] }],
      ['block pain', { blocks: [block({ pain: true })] }],
      ['block client note', { blocks: [block({ clientNote: 'Pain here' })] }],
      ['completed set', { blocks: [block({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: true }] })] }],
      ['reps only', { blocks: [block({ loggedSets: [{ setNumber: 1, kg: null, reps: 8, completed: false }] })] }],
      ['duration only', { blocks: [block({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false, durationSec: 30 }] })] }],
      ['left duration only', { blocks: [block({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false, durationLeftSec: 15 }] })] }],
      ['right duration only', { blocks: [block({ loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false, durationRightSec: 15 }] })] }],
      ['weight-only edited load', { blocks: [block({ loggedSets: [{ setNumber: 1, kg: 40, reps: null, completed: false }] })] }]
    ];
    for (const [name, overrides] of protectedCases) {
      await resetWorkouts();
      await seed('p1', 'client-a', '2027-01-04', workout('p1', '2027-01-04', overrides));
      const expected = await workoutVersion('p1');
      await expectError(
        move('primary', [moveItem('p1', '2027-01-04', '2027-01-11', expected)]),
        'PT409', /Workout has recorded results/
      );
      assert.equal((await row('p1')).client_id, 'client-a', name + ' keeps the row in source');
      assert.deepEqual(await rowsFor('client-b'), [], name + ' leaves destination empty');
    }
    // Prefilled prescribed weights equal to loadKg are not a client edit.
    await resetWorkouts();
    await seed('ok1', 'client-a', '2027-01-04', workout('ok1', '2027-01-04', {
      blocks: [
        block({ id: 'b1', loadKg: 24, loggedSets: [{ setNumber: 1, kg: 24, reps: null, completed: false }] }),
        block({ id: 'b2', loadKg: 0, loggedSets: [{ setNumber: 1, kg: 0, reps: null, completed: false }] })
      ]
    }));
    const expectedOk = await workoutVersion('ok1');
    const okSaved = await move('primary', [moveItem('ok1', '2027-01-04', '2027-01-11', expectedOk)]);
    assert.equal(okSaved.length, 1);
    assert.equal((await row('ok1')).client_id, 'client-b');

    // 5) Permissions: contributing works on both sides; revoked or delivering
    //    only or client/anon/outsider is refused with no write.
    await resetWorkouts();
    await seed('g1', 'client-a', '2027-01-04', workout('g1', '2027-01-04'));
    const vG1 = await workoutVersion('g1');
    const contribSaved = await move('contributor', [moveItem('g1', '2027-01-04', '2027-01-11', vG1)]);
    assert.equal(contribSaved.length, 1);
    assert.equal((await row('g1')).client_id, 'client-b');

    await resetWorkouts();
    await seed('h1', 'client-a', '2027-01-04', workout('h1', '2027-01-04'));
    const vH1 = await workoutVersion('h1');
    await db.query("UPDATE public.coach_client_assignments SET revoked_at=now() WHERE coach_id=$1 AND client_id='client-b'",
      [ids.contributor]);
    await expectError(move('contributor', [moveItem('h1', '2027-01-04', '2027-01-11', vH1)]),
      '42501', /Client unavailable/);
    assert.equal((await row('h1')).client_id, 'client-a');
    assert.deepEqual(await rowsFor('client-b'), []);
    await db.query("UPDATE public.coach_client_assignments SET revoked_at=NULL WHERE coach_id=$1 AND client_id='client-b'",
      [ids.contributor]);
    await expectError(move('delivering', [moveItem('h1', '2027-01-04', '2027-01-11', vH1)]),
      '42501', /Client unavailable/);
    await expectError(move('client', [moveItem('h1', '2027-01-04', '2027-01-11', vH1)]),
      '42501', /Client unavailable/);
    await expectError(move('outsider', [moveItem('h1', '2027-01-04', '2027-01-11', vH1)]),
      '42501', /Client unavailable/);
    await db.exec('SET ROLE anon');
    try {
      await expectError(db.query(
        'SELECT * FROM public.pf_move_workouts_between_clients($1,$2,$3::timestamptz,$4::timestamptz,$5::jsonb)',
        ['client-a', 'client-b', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', JSON.stringify([
          moveItem('h1', '2027-01-04', '2027-01-11', vH1)
        ])]
      ), '42501', /permission denied/);
    } finally {
      await db.exec('RESET ROLE');
    }
    assert.equal((await row('h1')).client_id, 'client-a');

    // 6) Invalid shapes, same client and missing/duplicate entries write nothing.
    await expectError(move('primary', []), '22023', /Invalid cross-client workout move/);
    await expectError(move('primary', [moveItem('h1', '2027-01-04', '2027-01-11', vH1), moveItem('h1', '2027-01-05', '2027-01-12', vH1)]),
      '22023', /Invalid cross-client workout move/);
    await expectError(move('primary', [moveItem('h1', '2027-01-04', '2027-01-11', vH1)], { destination: 'client-a' }),
      '22023', /Invalid cross-client workout move/);
    assert.equal((await row('h1')).client_id, 'client-a');

    // 7) Rollback removes only the RPC and leaves every moved row and private
    //    record intact, without deleting data.
    await resetWorkouts();
    await seed('r1', 'client-a', '2027-01-04', workout('r1', '2027-01-04'));
    await seed('r2', 'client-a', '2027-01-05', workout('r2', '2027-01-05'));
    const vR1 = await workoutVersion('r1');
    const vR2 = await workoutVersion('r2');
    await move('primary', [
      moveItem('r1', '2027-01-04', '2027-01-11', vR1),
      moveItem('r2', '2027-01-05', '2027-01-12', vR2)
    ]);
    const movedSnapshot = JSON.stringify(await rowsFor('client-b'));
    const sourceSnapshot = JSON.stringify(await rowsFor('client-a'));
    const notesSnapshot = JSON.stringify((await db.query('SELECT * FROM public.coach_notes_secure ORDER BY id')).rows);
    const messagesSnapshot = JSON.stringify((await db.query('SELECT * FROM public.coach_messages ORDER BY id')).rows);
    await db.exec(sql('cross_client_workout_move_rollback'));
    assert.equal((await db.query(
      "SELECT to_regprocedure('public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb)') AS fn"
    )).rows[0].fn, null);
    assert.equal(JSON.stringify(await rowsFor('client-b')), movedSnapshot);
    assert.equal(JSON.stringify(await rowsFor('client-a')), sourceSnapshot);
    assert.equal(JSON.stringify((await db.query('SELECT * FROM public.coach_notes_secure ORDER BY id')).rows), notesSnapshot);
    assert.equal(JSON.stringify((await db.query('SELECT * FROM public.coach_messages ORDER BY id')).rows), messagesSnapshot);
    await db.exec(sql('cross_client_workout_move_rollback'));
    assert.equal(JSON.stringify(await rowsFor('client-b')), movedSnapshot);

    console.log('PASS isolated PostgreSQL: atomic cross-client group move, both-side versions and permissions, deterministic locks, recorded/weight-only guard, occupied destination, rollback without data loss, idempotent retry and private-record isolation');
  } finally {
    await db.close();
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
