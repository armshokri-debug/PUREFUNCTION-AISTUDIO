// Disposable PostgreSQL WASM test. PF_TEST_PGLITE_MODULE may point to an external installation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');
const root = path.join(__dirname, '../..');
const reference = require('../../schema-reference-2026-11-13.json');
const proposal = fs.readFileSync(path.join(root, 'proposals/phase1_coach_acceptance.sql'), 'utf8');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE authenticated; CREATE ROLE anon;
      CREATE SCHEMA auth; CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA auth, private TO authenticated;
      CREATE FUNCTION auth.uid() RETURNS text LANGUAGE sql STABLE AS
        $$ SELECT current_setting('fixture.uid', true) $$;
      CREATE FUNCTION private.my_client_id() RETURNS text LANGUAGE sql STABLE AS
        $$ SELECT CASE auth.uid() WHEN 'client' THEN 'c1' WHEN 'other-client' THEN 'c2' END $$;
      CREATE FUNCTION private.can_manage_client(text) RETURNS bool LANGUAGE sql STABLE AS
        $$ SELECT auth.uid() = 'coach' AND $1 = 'c1' $$;
      CREATE TABLE public.workouts (id text PRIMARY KEY, client_id text NOT NULL, date date NOT NULL,
        data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(client_id,date));
      ALTER TABLE public.workouts ENABLE ROW LEVEL SECURITY;
      GRANT SELECT, INSERT, UPDATE ON public.workouts TO authenticated;
      CREATE POLICY read_own ON public.workouts FOR SELECT TO authenticated
        USING (private.can_manage_client(client_id) OR client_id = private.my_client_id());
      CREATE POLICY insert_own ON public.workouts FOR INSERT TO authenticated WITH CHECK (private.can_manage_client(client_id));
      CREATE POLICY update_own ON public.workouts FOR UPDATE TO authenticated USING (private.can_manage_client(client_id));
    `);
    await db.exec(reference.functions.find(fn => fn.proname === 'save_workout_results_secure').definition);
    await db.exec(proposal);
    await db.exec(proposal);
    await db.exec("SET ROLE authenticated; SET fixture.uid = 'coach'");
    const row = (id, date, client_id = 'c1', expected_version = null) => ({
      id, date, client_id, expected_version, data: { id, date, status: 'planned',
        blocks: [{ id: 'b', notes: 'Prescription unchanged', loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false }] }] }
    });
    const batch = async entries => (await db.query('SELECT * FROM public.save_coach_workout_batch($1::jsonb)', [JSON.stringify(entries)])).rows;
    const one = row('a', '2027-01-02');
    const two = row('b', '2027-01-05');
    const saved = await batch([one, two]);
    assert.deepEqual(await batch([one, two]), saved);
    const changed = { ...one, expected_version: saved[0].updated_version, data: { ...one.data, title: 'Updated' } };
    await assert.rejects(batch([changed, row('z', two.date)]), e => e.code === '23505');
    assert.equal((await db.query("SELECT data->>'title' AS title FROM public.workouts WHERE id='a'")).rows[0].title, null);
    await assert.rejects(batch([row('foreign', '2027-01-12', 'c2')]), e => e.code === '42501');
    const updated = await batch([changed]);
    await assert.rejects(batch([{ ...changed, data: { ...changed.data, title: 'Stale' } }]), e => e.code === '40001');
    await db.exec("SET fixture.uid = 'client'");
    const log = async (version, fields, clientId = 'c1') => (await db.query(
      'SELECT * FROM public.save_workout_results_secure($1,$2,$3,$4)', ['a', clientId, version, {
        status: 'completed', blocks: [{ id: 'b', rpe: 8, loggedSets: [{ setNumber: 1, kg: 5, reps: 6, completed: true, ...fields }] }]
      }]
    )).rows[0].updated_version;
    const logged = await log(updated[0].updated_version, { durationSec: 60, durationLeftSec: 45, durationRightSec: 46 });
    await assert.rejects(log(updated[0].updated_version, { durationSec: 70 }), e => e.code === '40001');
    const olderApp = await log(logged, {});
    await assert.rejects(log(olderApp, { durationSec: '60' }), e => e.code === '22023');
    await log(olderApp, { durationRightSec: null });
    const { data } = (await db.query("SELECT data FROM public.workouts WHERE id='a'")).rows[0];
    assert.deepEqual(data.blocks[0].loggedSets[0], { setNumber: 1, kg: 5, reps: 6, completed: true,
      durationSec: 60, durationLeftSec: 45, durationRightSec: null });
    assert.equal(data.blocks[0].notes, 'Prescription unchanged');
    await db.exec("SET fixture.uid = 'other-client'");
    assert.equal((await db.query("SELECT * FROM public.workouts WHERE id='a'")).rows.length, 0);
    await assert.rejects(log(olderApp, {}), e => e.code === '42501');
    console.log('PASS isolated PostgreSQL: atomic rollback, retries, stale writes, ownership, durations and older payloads');
  } finally { await db.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
