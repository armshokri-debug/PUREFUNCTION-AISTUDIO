const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { PGlite } = require(process.env.PF_TEST_PGLITE_MODULE || '@electric-sql/pglite');

const sql = name => readFileSync(resolve(__dirname, '../../proposals', name + '.sql'), 'utf8');
const COACH = '00000000-0000-0000-0000-000000000001';
const COACH2 = '00000000-0000-0000-0000-000000000002';
const ATHLETE = '00000000-0000-0000-0000-000000000003';
const ORG = '00000000-0000-0000-0000-000000000004';
const OTHER_ORG = '00000000-0000-0000-0000-000000000005';

/** Closed summary field set: the projection ships exactly these keys, nothing else. */
const SUMMARY_KEYS = [
  'adherenceCompleted', 'adherenceTotal', 'archived', 'avatarId', 'currentWeek', 'email', 'id',
  'invitedAt', 'lastAssessmentDate', 'lastMissedDate', 'lastPainDate', 'lastSessionDate',
  'name', 'nextAssessmentDays', 'nextDueDate', 'phaseName', 'phaseNumber', 'photoUrl', 'updatedAt'
].sort();
const HISTORY_KEYS = ['client_id', 'data', 'date', 'id', 'updatedAt'].sort();

/** Dates are relative to the real today so the 28-day attention windows in the
 * SQL always see what the test intends, whatever day CI runs. */
const iso = (offset) => {
  const now = new Date();
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(base + offset * 86_400_000).toISOString().slice(0, 10);
};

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

async function run() {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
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
      INSERT INTO public.coach_client_assignments VALUES ('${COACH2}', 'client-99', NULL);
    `);

    // 100 clients in the head coach's organization plus one in another
    // organization. Every client has 50 past sessions (iso(-50)..iso(-1)); day 0
    // is an old missed session so the recent-attention window stays deliberate,
    // not accidental.
    const clients = [];
    for (let index = 0; index < 100; index += 1) {
      clients.push({ id: `client-${index}`, email: `athlete${index}@example.invalid`, data: clientData(index), coach_id: COACH, organization_id: ORG });
    }
    clients.push({ id: 'client-99', email: 'remote@example.invalid', data: clientData(99), coach_id: COACH2, organization_id: OTHER_ORG });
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
    workouts.push({ id: 'w-miss-1', client_id: 'client-1', date: iso(-5), data: workoutData('missed', false) });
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

    /* ---------- visibility parity: the RPC sees exactly what RLS shows ---------- */
    const coachSummaries = await as('authenticated', COACH, () =>
      db.query('SELECT public.pf_roster_summaries() AS rows').then(r => r.rows[0].rows));
    assert.equal(coachSummaries.length, clients.length, 'coach summaries cover the whole visible roster');
    const coachDirect = await as('authenticated', COACH, () =>
      db.query('SELECT id FROM public.clients ORDER BY id').then(r => r.rows.map(row => row.id)));
    assert.deepEqual(coachSummaries.map(row => row.id).sort(), coachDirect, 'summaries are exactly the RLS-visible clients');

    const athleteSummaries = await as('authenticated', ATHLETE, () =>
      db.query('SELECT public.pf_roster_summaries() AS rows').then(r => r.rows[0].rows));
    assert.deepEqual(athleteSummaries.map(row => row.id), ['client-0'], 'an athlete sees only their own summary');
    const athleteDirect = await as('authenticated', ATHLETE, () =>
      db.query('SELECT id FROM public.clients ORDER BY id').then(r => r.rows.map(row => row.id)));
    assert.deepEqual(athleteSummaries.map(row => row.id), athleteDirect, 'athlete summary visibility equals direct RLS visibility');

    const contributorSummaries = await as('authenticated', COACH2, () =>
      db.query('SELECT public.pf_roster_summaries() AS rows').then(r => r.rows[0].rows));
    assert.deepEqual(contributorSummaries.map(row => row.id), ['client-99'],
      'a coach outside the organization sees only their own and explicitly assigned clients');
    await assert.rejects(as('anon', null, () => db.query('SELECT public.pf_roster_summaries()')), { code: '42501' },
      'anon cannot execute the read model');

    /* ---------- closed field set and aggregate correctness ---------- */
    const summary = coachSummaries.find(row => row.id === 'client-0');
    assert.deepEqual(Object.keys(summary).sort(), SUMMARY_KEYS, 'the summary ships exactly the closed field set');
    assert.equal(summary.lastSessionDate, iso(5), 'lastSessionDate is the most recent session');
    assert.equal(summary.nextDueDate, iso(2), 'nextDueDate is the nearest future planned session');
    assert.equal(summary.lastPainDate, iso(0), 'lastPainDate is the session inside the 28-day attention window');
    assert.equal(summary.lastMissedDate, null, 'a missed session older than 28 days is out of the attention window');
    assert.equal(summary.lastAssessmentDate, '2026-10-30', 'lastAssessmentDate is the newest assessment');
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
      db.query('SELECT public.pf_roster_summaries() AS rows'),
      db.query('SELECT public.pf_roster_summaries() AS rows'),
      db.query("SELECT public.pf_client_workouts('client-0', NULL, 10) AS rows")
    ]));
    assert.equal(parallel[0].rows[0].rows.length, clients.length, 'parallel summary reads stay complete');
    await db.query("INSERT INTO public.workouts (id, client_id, date, data) VALUES ('w-mid-0', 'client-0', $1, $2)", [iso(1), workoutData('planned', false)]);
    const afterInsert = await as('authenticated', COACH, () =>
      db.query("SELECT public.pf_client_workouts('client-0', $1, 25) AS rows", [iso(5)]).then(r => r.rows[0].rows));
    assert.equal(afterInsert.some(row => row.id === 'w-mid-0'), true,
      'a workout inserted behind the walk cursor is visible to the next page without breaking it');

    /* ---------- measured scalability: payload bytes and latency ---------- */
    const fullBytes = await as('authenticated', COACH, () => db.query(
      "SELECT (SELECT coalesce(sum(octet_length(data::text)),0) FROM public.clients)" +
      " + (SELECT coalesce(sum(octet_length(data::text)),0) FROM public.workouts) AS bytes"));
    const summaryStart = process.hrtime.bigint();
    await as('authenticated', COACH, () => db.query('SELECT public.pf_roster_summaries()'));
    const summaryMs = Number(process.hrtime.bigint() - summaryStart) / 1e6;
    const fullStart = process.hrtime.bigint();
    await as('authenticated', COACH, () => db.query(
      "SELECT (SELECT jsonb_agg(id,email,data) FROM public.clients) AS clients," +
      " (SELECT jsonb_agg(id,client_id,date,data,updated_at) FROM public.workouts) AS workouts"));
    const fullMs = Number(process.hrtime.bigint() - fullStart) / 1e6;
    const summaryPayload = Buffer.byteLength(JSON.stringify(coachSummaries));
    const totalFull = Number(fullBytes.rows[0].bytes);
    const ratio = summaryPayload / totalFull;
    console.log(`MEASURED (100 clients x 50 workouts, in-process PGlite, no network): summaries ${summaryPayload} bytes vs complete-load documents ${totalFull} bytes (ratio ${ratio.toFixed(4)}); summaries ${summaryMs.toFixed(1)} ms vs full ${fullMs.toFixed(1)} ms`);
    assert.ok(ratio < 0.1, `summaries must be a small fraction of the complete load (measured ${ratio.toFixed(4)})`);

    console.log('PASS: roster read model is RLS-parity scoped, closed-field, keyset-paginated and payload-bounded');
  } finally { await db.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
