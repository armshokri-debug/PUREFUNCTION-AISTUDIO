const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
require('tsx/cjs');
const { projectCoachDashboard } = require('../../../src/lib/coachDashboard.ts');
const { performance } = require('node:perf_hooks');
const { spawn } = require('node:child_process');
const { randomBytes, createHmac } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { createClient } = require('@supabase/supabase-js');
const { fetchRosterSummaries, fetchClientWorkoutsPage } = require('../../../src/cloud/rosterReadModel.ts');
const { readCloudRows } = require('../../../src/cloud/readCloudRows.ts');

const sql = name => readFileSync(resolve(__dirname, '../../proposals', name + '.sql'), 'utf8');
const COACH = '00000000-0000-0000-0000-000000000001';
const COACH2 = '00000000-0000-0000-0000-000000000002';
const ATHLETE = '00000000-0000-0000-0000-000000000003';
const ORG = '00000000-0000-0000-0000-000000000004';
const OTHER_ORG = '00000000-0000-0000-0000-000000000005';
const UNASSIGNED = '00000000-0000-0000-0000-000000000006';

/** Closed summary field set: the projection ships exactly these keys, nothing else. */
const SUMMARY_KEYS = [
  'adherenceCompleted', 'adherenceTotal', 'archived', 'avatarId', 'currentWeek', 'email', 'id',
  'dashboard', 'isTestClient', 'invitedAt', 'lastAssessmentDate', 'lastMissedDate', 'lastPainDate', 'lastSessionDate',
  'name', 'nextAssessmentDays', 'nextDueDate', 'phaseName', 'phaseNumber', 'photoUrl', 'updatedAt'
].sort();
const HISTORY_KEYS = ['client_id', 'data', 'date', 'id', 'updatedAt'].sort();

const DAY = '2026-12-16';
const iso = offset => new Date(Date.UTC(2026, 11, 16 + offset)).toISOString().slice(0, 10);
const summaryQuery = "SELECT public.pf_roster_summaries(DATE '" + DAY + "') AS rows";

/** A realistic workout document: several hundred bytes with blocks and logged sets. */
const workoutData = (status, withPain) => JSON.stringify({
  id: 'w', date: '', title: 'Strength Block B', focus: 'Lower posterior chain', status,
  completedAt: status === 'completed' ? '2026-12-01T09:30:00.000Z' : undefined,
  sessionRpe: 7, coachNotes: 'Keep ribs stacked; exhale on the drive.',
  blocks: [{
    id: 'blk-1', exerciseId: 'ex-hinge-4', name: 'Trap Bar Deadlift', sets: 4, reps: '6',
    loadKg: 82.5, restSec: 150, notes: '', pain: !!withPain, rpe: 8,
    loggedSets: [
      { setNumber: 1, kg: 80, reps: 6, completed: true },
      { setNumber: 2, kg: 82.5, reps: 6, completed: true },
      { setNumber: 3, kg: 82.5, reps: 5, completed: true, durationSec: 42 },
      { setNumber: 4, kg: 82.5, reps: null, completed: false }
    ]
  }]
});

const clientData = (index) => JSON.stringify({
  name: `Athlete ${String(index).padStart(3, '0')}`, email: `athlete${index}@example.invalid`,
  avatarId: 'a', phaseNumber: 2, phaseName: 'Foundations', currentWeek: 3 + (index % 8),
  adherenceCompleted: 14 + (index % 5), adherenceTotal: 18, nextAssessmentDays: (index % 21) + 1,
  emailReminders: true, inBody: { weight: 74.2, bodyFatPercent: 17.4 }, assessments: [
    { date: '2026-09-02' }, { date: '2026-10-30' }
  ], rom: [], priTests: [], gaitPosture: [], strengthTests: [], videos: [],
  progressHistory: [], monthlyReports: {}
});

async function connect() {
  const connectionString = process.env.PF_ROSTER_BENCHMARK_DB;
  if (!connectionString) {
    const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');
    return { db: new PGlite(), pool: null };
  }
  const url = new URL(connectionString);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/pf_roster_benchmark');
  assert.equal(url.search, '');
  const { Pool } = require(process.env.PF_TEST_PG_MODULE || 'pg');
  const pool = new Pool({ connectionString, max: 26, statement_timeout: 15_000 });
  const client = await pool.connect();
  const db = {
    query: (sql, params) => client.query(sql, params),
    exec: sql => client.query(sql),
    close: async () => { client.release(); await pool.end(); }
  };
  try {
    const guard = await db.query("SELECT to_regclass('public.clients') AS clients, to_regnamespace('auth') AS auth");
    assert.deepEqual(guard.rows, [{ clients: null, auth: null }], 'benchmark requires an untouched disposable database');
  } catch (error) {
    await db.close();
    throw error;
  }
  return { db, pool };
}

async function measure25Streams(memberExpected, coachExpected) {
  const binary = process.env.PF_ROSTER_POSTGREST;
  assert.ok(binary, 'the real 25-stream benchmark requires a local PostgREST executable');
  const port = 55438;
  const api = 'http://127.0.0.1:' + port;
  const secret = randomBytes(36).toString('base64url');
  const jsonBase64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const makeClient = (uid, role = 'authenticated') => {
    const claims = jsonBase64({ alg: 'HS256', typ: 'JWT' }) + '.' + jsonBase64({ role, sub: uid });
    const jwt = claims + '.' + createHmac('sha256', secret).update(claims).digest('base64url');
    return createClient(api, jwt, {
      global: {
        headers: { Authorization: 'Bearer ' + jwt },
        fetch: (input, options) => {
          const url = new URL(input);
          assert.equal(url.origin, api);
          assert.ok(url.pathname.startsWith('/rest/v1/'));
          url.pathname = url.pathname.slice('/rest/v1'.length);
          return fetch(url, options);
        }
      },
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
    });
  };
  const rest = spawn(binary, { stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: process.env.PATH,
    PGRST_DB_URI: process.env.PF_ROSTER_BENCHMARK_DB,
    PGRST_DB_SCHEMAS: 'public',
    PGRST_DB_ANON_ROLE: 'anon',
    PGRST_DB_POOL: '25',
    PGRST_DB_MAX_ROWS: '1000',
    PGRST_JWT_SECRET: secret,
    PGRST_SERVER_HOST: '127.0.0.1',
    PGRST_SERVER_PORT: String(port),
    PGRST_LOG_LEVEL: 'error'
  } });
  const stopped = new Promise(resolve => {
    rest.once('error', error => resolve(error));
    rest.once('close', () => resolve(null));
  });
  let log = '';
  rest.stderr.on('data', chunk => { log = (log + chunk).slice(-2000); });
  const coachClient = makeClient(COACH);
  const athleteClient = makeClient(ATHLETE);
  const otherClient = makeClient(UNASSIGNED);
  const actors = Array.from({ length: 25 }, (_, i) => i === 24 ? otherClient : i % 5 === 0 ? coachClient : athleteClient);
  const percentile = (values, q) => Number([...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1].toFixed(1));
  const legacy = (client, table, columns, clientId) => readCloudRows((after, size, count) => {
    const base = client.from(table).select(columns, count ? { count: 'exact' } : {})
      .order('id').limit(size).abortSignal(AbortSignal.timeout(15_000));
    const scoped = clientId ? base.eq('client_id', clientId) : base;
    return after === null ? scoped : scoped.gt('id', after);
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50 && !ready; attempt += 1) {
      ready = await fetch(api + '/', { signal: AbortSignal.timeout(500) }).then(result => result.ok).catch(() => false);
      if (!ready) await wait(100);
    }
    assert.ok(ready, 'isolated PostgREST did not become ready: ' + log);
    const anon = await makeClient(UNASSIGNED, 'anon').rpc('pf_roster_summaries', { p_today: DAY }, { get: true });
    assert.ok(anon.error && [401, 403, 404].includes(anon.status), 'anonymous REST RPC cannot expose any summaries');
    assert.equal(anon.data, null);
    const profileColumns = 'id,email,data,updated_at';
    const workoutColumns = 'id,client_id,date,data,updated_at';
    for (const scoped of [false, true]) {
      const coach = [], member = [], denied = [];
      const load = async actor => {
        const start = performance.now();
        if (actor === coachClient) {
          if (scoped) {
            const rows = await fetchRosterSummaries(actor, DAY);
            assert.deepEqual(rows.map(row => row.id), coachExpected.ids);
          } else {
            const [profiles, workouts] = await Promise.all([
              legacy(actor, 'clients', profileColumns), legacy(actor, 'workouts', workoutColumns)
            ]);
            assert.deepEqual(profiles.map(row => row.id), coachExpected.ids);
            assert.equal(workouts.length, coachExpected.workouts);
          }
          coach.push(performance.now() - start);
        } else {
          const rows = scoped
            ? await fetchClientWorkoutsPage(actor, 'client-0', null, 60)
            : (await legacy(actor, 'workouts', workoutColumns, 'client-0'))
              .map(({ updated_at, ...row }) => ({ ...row, updatedAt: updated_at }))
              .sort((a, b) => b.date.localeCompare(a.date));
          assert.deepEqual(rows, actor === athleteClient ? memberExpected : []);
          (actor === athleteClient ? member : denied).push(performance.now() - start);
        }
      };
      for (let round = 0; round < 3; round += 1) await Promise.all(actors.map(load));
      const stats = samples => ({ samples: samples.length, p50_ms: percentile(samples, 0.5), p95_ms: percentile(samples, 0.95) });
      console.log('POSTGREST_ROSTER_PERF ' + JSON.stringify({
        path: scoped ? 'scoped' : 'legacy', streams: 25, rounds: 3, coach: stats(coach), member: stats(member), denied: stats(denied)
      }));
    }
  } finally {
    rest.kill();
    await stopped;
  }
}

async function run() {
  const { db, pool } = await connect();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA auth, private TO authenticated;
      GRANT USAGE ON SCHEMA public TO anon;
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, is_anonymous boolean);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
          nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
      CREATE TABLE public.clients(
        id text PRIMARY KEY, email text NOT NULL DEFAULT '', data jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(), coach_id uuid, organization_id uuid);
      CREATE TABLE public.workouts(
        id text PRIMARY KEY, client_id text NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
        date date NOT NULL, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (client_id, date));
      CREATE INDEX workouts_client_date_idx ON public.workouts (client_id, date);
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, client_id text, role text, display_name text);
      CREATE TABLE public.org_members(organization_id uuid, user_id uuid, deactivated_at timestamptz);
      CREATE TABLE public.coach_client_assignments(coach_id uuid, client_id text, revoked_at timestamptz);
      ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.workouts ENABLE ROW LEVEL SECURITY;
      CREATE FUNCTION private.pf_can_read_client(client text) RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.clients c WHERE c.id = client AND (
             c.coach_id = auth.uid()
             OR EXISTS (SELECT FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'coach'
                 AND EXISTS (SELECT FROM public.org_members m WHERE m.organization_id = c.organization_id
                   AND m.user_id = p.id AND m.deactivated_at IS NULL))
             OR EXISTS (SELECT FROM public.coach_client_assignments a
                 WHERE a.client_id = c.id AND a.coach_id = auth.uid() AND a.revoked_at IS NULL)
             OR EXISTS (SELECT FROM public.profiles p WHERE p.id = auth.uid()
                 AND p.client_id = c.id AND p.role = 'client'))) $$;
      CREATE POLICY "clients read" ON public.clients FOR SELECT TO authenticated
        USING ((SELECT private.pf_can_read_client(id)));
      CREATE POLICY "workouts read" ON public.workouts FOR SELECT TO authenticated
        USING ((SELECT private.pf_can_read_client(client_id)));
      GRANT SELECT ON public.clients, public.workouts TO authenticated;
      GRANT EXECUTE ON FUNCTION private.pf_can_read_client(text) TO authenticated;
      INSERT INTO auth.users VALUES
        ('${COACH}', 'head@example.invalid', now(), false),
        ('${COACH2}', 'contributor@example.invalid', now(), false),
        ('${ATHLETE}', 'athlete0@example.invalid', now(), false);
      INSERT INTO public.profiles VALUES
        ('${COACH}', NULL, 'coach', 'Head Coach'),
        ('${COACH2}', NULL, 'coach', 'Contributor'),
        ('${ATHLETE}', 'client-0', 'client', 'Athlete 000');
      -- Only the head coach belongs to the organization; the contributor reaches
      -- client-99 solely as its owning coach plus the explicit assignment.
      INSERT INTO public.org_members VALUES ('${ORG}', '${COACH}', NULL);
      INSERT INTO public.coach_client_assignments VALUES ('${COACH2}', 'client-98', NULL);
    `);

    // 100 clients in the head coach's organization plus one in another
    // organization. Every client has 50 past sessions (iso(-50)..iso(-1)); day 0
    // is an old missed session so the recent-attention window stays deliberate,
    // not accidental.
    const clients = [];
    for (let index = 0; index < 100; index += 1) {
      clients.push({ id: `client-${index}`, email: `athlete${index}@example.invalid`, data: clientData(index), coach_id: COACH, organization_id: ORG });
    }
    clients.push({ id: 'client-100', email: 'remote@example.invalid', data: clientData(99), coach_id: COACH2, organization_id: OTHER_ORG });
    const workouts = [];
    for (const [index, client] of clients.entries()) {
      for (let day = 0; day < 50; day += 1) {
        const date = iso(day - 50);
        const status = day === 0 ? 'missed' : day % 3 === 0 ? 'completed' : 'planned';
        workouts.push({ id: `w-${index}-${day}`, client_id: client.id, date, data: workoutData(status, false) });
      }
    }
    // Deliberate aggregate fixtures. Dates never collide: each client's
    // generated range is strictly iso(-50)..iso(-1), so today and future dates
    // are free, and client-1's recent miss sits at iso(-5).
    workouts.push({ id: 'w-next-0', client_id: 'client-0', date: iso(2), data: workoutData('planned', false) });
    workouts.push({ id: 'w-next-1', client_id: 'client-0', date: iso(5), data: workoutData('planned', false) });
    workouts.push({ id: 'w-pain-0', client_id: 'client-0', date: iso(0), data: workoutData('completed', true) });
    workouts.find(w => w.client_id === "client-1" && w.date === iso(-5)).data = workoutData("missed", false);
    for (const [offset, kg] of [[-3, 100], [-2, 90], [0, 80]]) {
      const row = workouts.find(w => w.client_id === 'client-0' && w.date === iso(offset));
      const data = JSON.parse(row.data);
      data.status = 'completed';
      data.blocks[0].loggedSets = [
        { kg, reps: 1, completed: true },
        { kg: 1000, reps: 12, completed: true },
        { kg: 1000, reps: 1, completed: false }
      ];
      row.data = JSON.stringify(data);
    }
    const insert = async (table, rows, columns) => {
      const names = columns.split(',');
      const placeholders = names.map((_, i) => `$${i + 1}`).join(',');
      for (const row of rows) {
        await db.query(`INSERT INTO public.${table} (${columns}) VALUES (${placeholders})`, names.map(name => row[name]));
      }
    };
    await insert('clients', clients, 'id,email,data,coach_id,organization_id');
    await insert('workouts', workouts, 'id,client_id,date,data');

    const as = async (role, uid, execute) => {
      await db.exec('SET ROLE ' + role);
      try {
        await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
        return await execute();
      } finally { await db.exec('RESET ROLE'); }
    };

    /* ---------- application, and preflight refusal of a second application ---------- */
    await db.exec(sql('roster_read_model'));
    await assert.rejects(db.exec(sql('roster_read_model')), { code: '55000' });
    await db.exec('ROLLBACK');

    /* ---------- visibility parity: the RPC sees exactly what RLS shows ---------- */
    const coachSummaries = await as('authenticated', COACH, () =>
      db.query(summaryQuery).then(r => r.rows[0].rows));
    assert.equal(coachSummaries.length, clients.length - 1, 'coach summaries cover the whole visible roster');
    const coachDirect = await as('authenticated', COACH, () =>
      db.query('SELECT id FROM public.clients ORDER BY id').then(r => r.rows.map(row => row.id)));
    assert.deepEqual(coachSummaries.map(row => row.id).sort(), coachDirect, 'summaries are exactly the RLS-visible clients');

    const athleteSummaries = await as('authenticated', ATHLETE, () =>
      db.query(summaryQuery).then(r => r.rows[0].rows));
    assert.deepEqual(athleteSummaries.map(row => row.id), ['client-0'], 'an athlete sees only their own summary');
    const athleteDirect = await as('authenticated', ATHLETE, () =>
      db.query('SELECT id FROM public.clients ORDER BY id').then(r => r.rows.map(row => row.id)));
    assert.deepEqual(athleteSummaries.map(row => row.id), athleteDirect, 'athlete summary visibility equals direct RLS visibility');

    const contributorSummaries = await as('authenticated', COACH2, () =>
      db.query(summaryQuery).then(r => r.rows[0].rows));
    assert.deepEqual(contributorSummaries.map(row => row.id), ['client-100', 'client-98'],
      'a coach outside the organization sees only their own and explicitly assigned clients');
    await assert.rejects(as('anon', null, () => db.query(summaryQuery)), { code: '42501' },
      'anon cannot execute the read model');

    /* ---------- closed field set and aggregate correctness ---------- */
    const summary = coachSummaries.find(row => row.id === 'client-0');
    assert.deepEqual(Object.keys(summary).sort(), SUMMARY_KEYS, 'the summary ships exactly the closed field set');
    assert.equal(summary.lastSessionDate, iso(5), 'lastSessionDate is the most recent session');
    assert.equal(summary.nextDueDate, iso(2), 'nextDueDate is the nearest future planned session');
    assert.equal(summary.lastPainDate, iso(0), 'lastPainDate is the session inside the 28-day attention window');
    assert.equal(summary.lastMissedDate, null, 'a missed session older than 28 days is out of the attention window');
    assert.equal(summary.lastAssessmentDate, '2026-10-30', 'lastAssessmentDate is the newest assessment');
    for (const row of coachSummaries) {
      const data = JSON.parse(clients.find(client => client.id === row.id).data);
      const mine = workouts.filter(w => w.client_id === row.id)
        .map(w => ({ ...JSON.parse(w.data), date: w.date, id: w.id }));
      assert.deepEqual(row.dashboard, projectCoachDashboard({ ...data, workouts: mine }, DAY), row.id);
    }
    assert.equal(summary.dashboard.strengthDrop, 20);
    assert.equal(summary.dashboard.painName, 'Trap Bar Deadlift');
    assert.equal(summary.phaseNumber, 2, 'phase fields come from the profile document');
    assert.equal(coachSummaries.find(row => row.id === 'client-1').lastMissedDate, iso(-5),
      'a recent missed session is reported for attention');
    assert.equal(coachSummaries.find(row => row.id === 'client-1').lastPainDate, null,
      'a client without pain feedback reports none');

    /* ---------- per-client history: keyset pagination ---------- */
    const page1 = await as('authenticated', COACH, () =>
      db.query("SELECT public.pf_client_workouts('client-0', NULL, 25) AS rows").then(r => r.rows[0].rows));
    assert.equal(page1.length, 25, 'the first history page honours the limit');
    for (const row of page1) assert.deepEqual(Object.keys(row).sort(), HISTORY_KEYS, 'history rows carry version and payload only');
    assert.equal(page1[0].date, iso(5), 'history is newest first');
    const page2 = await as('authenticated', COACH, () =>
      db.query("SELECT public.pf_client_workouts('client-0', $1, 25) AS rows", [page1[page1.length - 1].date]).then(r => r.rows[0].rows));
    const page3 = await as('authenticated', COACH, () =>
      db.query("SELECT public.pf_client_workouts('client-0', $1, 25) AS rows", [page2[page2.length - 1].date]).then(r => r.rows[0].rows));
    const walked = [...page1, ...page2, ...page3];
    assert.equal(walked.length, new Set(walked.map(row => row.id)).size, 'the walk never repeats a workout');
    assert.equal(walked.length, 53, 'the walk covers the client exactly (50 past + 3 deliberate fixtures)');
    const dates = walked.map(row => row.date);
    assert.deepEqual(dates, [...dates].sort().reverse(), 'the walk is strictly date-descending');
    assert.equal(walked.every(row => row.client_id === 'client-0'), true, 'history never crosses clients');

    /* ---------- isolation: another client is invisible, not an oracle ---------- */
    const other = await as('authenticated', ATHLETE, () =>
      db.query("SELECT public.pf_client_workouts('client-1', NULL, 25) AS rows").then(r => r.rows[0].rows));
    assert.deepEqual(other, [], 'an athlete asking for another client gets an empty page, not an error');

    /* ---------- concurrency: parallel reads and an insert behind the cursor ---------- */
    const parallel = await as('authenticated', COACH, () => Promise.all([
      db.query(summaryQuery),
      db.query(summaryQuery),
      db.query("SELECT public.pf_client_workouts('client-0', NULL, 10) AS rows")
    ]));
    assert.equal(parallel[0].rows[0].rows.length, clients.length - 1, 'parallel summary reads stay complete');
    await db.query("INSERT INTO public.workouts (id, client_id, date, data) VALUES ('w-mid-0', 'client-0', $1, $2)", [iso(1), workoutData('planned', false)]);
    const afterInsert = await as('authenticated', COACH, () =>
      db.query("SELECT public.pf_client_workouts('client-0', $1, 25) AS rows", [iso(5)]).then(r => r.rows[0].rows));
    assert.equal(afterInsert.some(row => row.id === 'w-mid-0'), true,
      'a workout inserted behind the walk cursor is visible to the next page without breaking it');

    if (pool) {
      const expected = [...afterInsert, ...walked.filter(row => !afterInsert.some(next => next.id === row.id))]
        .sort((a, b) => b.date.localeCompare(a.date));
      await measure25Streams(expected, {
        ids: coachSummaries.map(row => row.id),
        workouts: workouts.filter(row => row.client_id !== 'client-100').length + 1
      });
    }

    /* ---------- measured scalability: payload bytes and latency ---------- */
    const fullBytes = await as('authenticated', COACH, () => db.query(
      "SELECT (SELECT coalesce(sum(octet_length(data::text)),0) FROM public.clients)" +
      " + (SELECT coalesce(sum(octet_length(data::text)),0) FROM public.workouts) AS bytes"));
    const summaryStart = process.hrtime.bigint();
    await as('authenticated', COACH, () => db.query(summaryQuery));
    const summaryMs = Number(process.hrtime.bigint() - summaryStart) / 1e6;
    const fullStart = process.hrtime.bigint();
    await as('authenticated', COACH, () => db.query(
      "SELECT (SELECT jsonb_agg(jsonb_build_object('id',id,'email',email,'data',data)) FROM public.clients) AS clients," +
      " (SELECT jsonb_agg(jsonb_build_object('id',id,'client_id',client_id,'date',date,'data',data,'updated_at',updated_at)) FROM public.workouts) AS workouts"));
    const fullMs = Number(process.hrtime.bigint() - fullStart) / 1e6;
    const summaryPayload = Buffer.byteLength(JSON.stringify(coachSummaries));
    const totalFull = Number(fullBytes.rows[0].bytes);
    const ratio = summaryPayload / totalFull;
    console.log(`MEASURED (100 clients x 50 workouts, ${pool ? 'native PostgreSQL over loopback' : 'in-process PGlite, no network'}): summaries ${summaryPayload} bytes vs complete-load documents ${totalFull} bytes (ratio ${ratio.toFixed(4)}); summaries ${summaryMs.toFixed(1)} ms vs full ${fullMs.toFixed(1)} ms`);
    assert.ok(ratio < 0.1, `summaries must be a small fraction of the complete load (measured ${ratio.toFixed(4)})`);

    const counts = () => db.query('SELECT (SELECT count(*) FROM clients) AS clients, (SELECT count(*) FROM workouts) AS workouts');
    const beforeRollback = (await counts()).rows;
    await db.exec(sql('roster_read_model_rollback'));
    assert.deepEqual((await counts()).rows, beforeRollback);
    await assert.rejects(db.query(summaryQuery), { code: '42883' });
    console.log('PASS: RLS scope, SQL/JS dashboard parity, closed payload, keyset walk, and data-preserving SQL rollback');
  } finally { await db.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
