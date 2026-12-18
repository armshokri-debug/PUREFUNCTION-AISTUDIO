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

/**
 * PGlite's multi-statement exec cannot reconcile repeated named input
 * parameters across statements ("cannot change name of input parameter"), so
 * every statement is executed separately, splitting only outside dollar-quoted
 * bodies.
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
      CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, is_anonymous boolean);
    `);
    await apply(db, `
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
      CREATE TABLE public.coach_client_assignments(coach_id uuid, client_id text, assignment_role text, revoked_at timestamptz);
      CREATE TABLE public.coach_notes_secure(
        id text PRIMARY KEY, client_id text NOT NULL, date date NOT NULL,
        author_id uuid, text text NOT NULL, shared boolean NOT NULL DEFAULT false,
        pinned boolean NOT NULL DEFAULT false);
      ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.workouts ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.coach_notes_secure ENABLE ROW LEVEL SECURITY;
    `);
    // The deployed authorization predicates, verbatim from
    // coaching_intelligence_phase1.sql, one statement per exec so PGlite never
    // reconciles repeated named input parameters across statements.
    await apply(db, `
      CREATE FUNCTION private.basic_is_coach() RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.profiles WHERE id = auth.uid() AND role = 'coach') $$;
      CREATE FUNCTION private.my_client_id() RETURNS text
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT client_id FROM public.profiles WHERE id = auth.uid() AND role = 'client' $$;
      CREATE FUNCTION private.can_manage_client(p_client text) RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
        $$ SELECT EXISTS (SELECT FROM public.clients WHERE id = p_client AND coach_id = auth.uid()) $$;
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
      GRANT USAGE ON SCHEMA public TO anon;
      GRANT SELECT ON public.clients, public.workouts, public.coach_notes_secure TO authenticated;
      GRANT EXECUTE ON FUNCTION private.pf_can_read_client(text), private.basic_is_coach(),
        private.my_client_id(), private.can_manage_client(text),
        private.pf_can_deliver_for_client(text) TO authenticated;
      INSERT INTO auth.users VALUES
        ('${COACH}', 'head@example.invalid', now(), false),
        ('${COACH2}', 'contributor@example.invalid', now(), false),
        ('${ATHLETE}', 'athlete0@example.invalid', now(), false);
      INSERT INTO public.profiles VALUES
        ('${COACH}', NULL, 'coach', 'Head'),
        ('${COACH2}', NULL, 'coach', 'Contributor'),
        ('${ATHLETE}', 'client-0', 'client', 'Athlete 000');
      -- Only the head coach belongs to the organization; the contributor reaches
      -- client-99 solely as its owning coach plus the explicit assignment.
      INSERT INTO public.org_members VALUES ('${ORG}', '${COACH}', NULL);
      -- The incident state: the administrator already granted TRAINER_B a
      -- contributing assignment through the existing Shared Access RPC flow.
      INSERT INTO public.coach_client_assignments VALUES ('${COACH2}', 'client-a', 'contributing', NULL);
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

    const as = async (uid, execute) => {
      await db.exec('SET ROLE authenticated');
      try {
        await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
        return await execute();
      } finally { await db.exec('RESET ROLE'); }
    };

    /* ---------- application, and preflight refusal of a second application ---------- */
    await apply(db, sql('shared_client_access'));
    await apply(db, sql('roster_read_model'));
    const preflight = sql('shared_client_access').slice(
      sql('shared_client_access').indexOf('DO $preflight$'),
      sql('shared_client_access').indexOf('END $preflight$;') + 'END $preflight$;'.length);
    await assert.rejects(apply(db, 'BEGIN;\n' + preflight), { code: '55000' });

    /* ---------- visibility parity: the RPC sees exactly what RLS shows ---------- */
    const coachSummaries = await as(COACH, () =>
      db.query('SELECT public.pf_roster_summaries() AS rows').then(r => r.rows[0].rows));
    assert.equal(coachSummaries.length, clients.length, 'coach summaries cover the whole visible roster');
    const coachDirect = await as(COACH, () =>
      db.query('SELECT id FROM public.clients ORDER BY id').then(r => r.rows.map(row => row.id)));
    assert.deepEqual(coachSummaries.map(row => row.id).sort(), coachDirect, 'summaries are exactly the RLS-visible clients');

    const athleteSummaries = await as(ATHLETE, () =>
      db.query('SELECT public.pf_roster_summaries() AS rows').then(r => r.rows[0].rows));
    assert.deepEqual(athleteSummaries.map(row => row.id), ['client-0'], 'an athlete sees only their own summary');

    const contributorSummaries = await as(COACH2, () =>
      db.query('SELECT public.pf_roster_summaries() AS rows').then(r => r.rows[0].rows));
    assert.ok(contributorSummaries.some(row => row.id === 'client-0'),
      'the contributing assignment makes the shared client visible to the granted trainer');
    assert.ok(contributorSummaries.some(row => row.id === 'client-99'),
      'the owning coach still sees their own client');

    /* ---------- closed field set and shared-note isolation ---------- */
    const summary = coachSummaries.find(row => row.id === 'client-0');
    assert.deepEqual(Object.keys(summary).sort(), SUMMARY_KEYS, 'the summary ships exactly the closed field set');
    assert.equal(summary.lastSessionDate, iso(5), 'lastSessionDate is the most recent session');
    assert.equal(summary.nextDueDate, iso(2), 'nextDueDate is the nearest future planned session');
    assert.equal(summary.lastPainDate, iso(0), 'lastPainDate is the session inside the 28-day attention window');
    assert.equal(summary.lastMissedDate, null, 'a missed session older than 28 days is out of the attention window');
    const sharedNotes = await as(COACH2, () =>
      db.query('SELECT id FROM public.coach_notes_secure ORDER BY id').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(sharedNotes, [], 'before any note exists the read stays clean');
    await db.query("INSERT INTO public.coach_notes_secure (id, client_id, date, author_id, text, shared, pinned) VALUES ('note-shared', 'client-a', CURRENT_DATE, $1, 'Shared cue', true, false), ('note-private', 'client-a', CURRENT_DATE, $1, 'Private cue', false, false)", [COACH]);
    const contributorNotes = await as(COACH2, () =>
      db.query('SELECT id FROM public.coach_notes_secure ORDER BY id').then(r => r.rows.map(x => x.id)));
    assert.deepEqual(contributorNotes, ['note-shared'], 'contributing trainer sees shared notes only, never private ones');

    /* ---------- revocation removes access immediately ---------- */
    await db.query("UPDATE public.coach_client_assignments SET revoked_at = now() WHERE coach_id = $1", [COACH2]);
    assert.ok(!(await as(COACH2, () => db.query('SELECT id FROM public.clients').then(r => r.rows))).some(row => row.id === 'client-0'),
      'revoking the assignment removes shared access immediately');

    /* ---------- concurrency: parallel summary reads stay complete ---------- */
    const parallel = await as(COACH, () => Promise.all([
      db.query('SELECT public.pf_roster_summaries() AS rows'),
      db.query('SELECT public.pf_roster_summaries() AS rows')
    ]));
    assert.equal(parallel[0].rows[0].rows.length, clients.length, 'parallel summary reads stay complete');

    console.log('PASS: shared-client access reproduces the incident, widens reads only, isolates private notes and honors revocation');
  } finally { await db.close(); }
}
run().catch(error => {
  console.error('shared-client-access-acceptance failed:', error?.message ?? error);
  process.exitCode = 1;
});
