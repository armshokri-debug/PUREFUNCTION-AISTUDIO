import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from '@supabase/supabase-js';
import { blankWorkout, copyWeek } from '../../src/lib/workouts.ts';
import { applyProgramTemplate } from '../../src/lib/programTemplates.ts';
import { createClientProfile } from '../../src/lib/clients.ts';
import { persistNewClient } from '../../src/cloud/clientCreation.ts';
import { saveWithIndependentRebase } from '../../src/cloud/independentRebase.ts';
import { coachReleaseSql } from '../migration/render-contabo-coach-release.mjs';
import { readLiveChange } from '../../src/cloud/liveSync.ts';
import { workoutResults } from '../../src/cloud/workoutResults.ts';

const status = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const get = (...names) => names.map(n => status[n]).find(Boolean);
function local(value, protocols) {
  const url = new URL(value);
  assert(['127.0.0.1', 'localhost'].includes(url.hostname) && protocols.includes(url.protocol), 'loopback fixture required');
  return url;
}
assert.equal(process.env.PF_DISPOSABLE_STACK, 'yes', 'explicit disposable stack marker required');
const api = local(get('API_URL', 'api_url'), ['http:']);
const mail = local(get('MAILPIT_URL', 'INBUCKET_URL', 'mailpit_url'), ['http:']);
const db = local(get('DB_URL', 'db_url'), ['postgresql:', 'postgres:']);
const key = get('ANON_KEY', 'PUBLISHABLE_KEY', 'anon_key', 'publishable_key');
const adminKey = get('SERVICE_ROLE_KEY', 'SECRET_KEY', 'service_role_key', 'secret_key');
assert(key && adminKey, 'disposable API credentials required');

const sql = query => execFileSync('psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', db.href], {
  input: query, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000,
}).trim();
const make = token => createClient(api.href, token, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
const admin = make(adminKey);
const id = randomUUID();
const address = role => `phase1-${role}-${id}@example.test`;
const password = `Synthetic-9!${randomUUID()}`;
const nextPassword = `Synthetic-9!${randomUUID()}`;
const ok = async (label, request) => {
  const { data, error } = await request;
  if (error) throw Error(`${label}: ${error.code ?? error.status ?? 'request failed'}`);
  return data;
};

async function account(email, secret = password) {
  const actor = make(key);
  await ok('password sign-in', actor.auth.signInWithPassword({ email, password: secret }));
  return actor;
}

async function mailboxLink(email, type) {
  for (let i = 0; i < 50; i++) {
    const list = await fetch(new URL('/api/v1/messages', mail), { redirect: 'error' });
    assert(list.ok, 'local SMTP catcher available');
    const { messages } = await list.json();
    for (const msg of messages.filter(m => m.To?.some(to => to.Address === email))) {
      const body = await fetch(new URL('/api/v1/message/' + encodeURIComponent(msg.ID), mail), { redirect: 'error' });
      const { HTML, Text } = await body.json();
      const links = (HTML || Text || '').matchAll(/https?:\/\/[^\s"'<>]+\/auth\/v1\/verify\?[^\s"'<>]+/g);
      for (const [link] of links) {
        const url = local(link.replaceAll('&amp;', '&'), ['http:']);
        assert.equal(url.origin, api.origin);
        if (url.searchParams.get('type') === type) return url;
      }
    }
    await delay(250);
  }
  throw Error('expected invite or recovery mail missing from local catcher');
}

async function redeem(email, type, redirectTo, secret) {
  const link = await mailboxLink(email, type);
  const response = await fetch(link, { redirect: 'manual' });
  assert(response.status >= 300 && response.status < 400, 'GoTrue redirects after verification');
  const redirect = local(new URL(response.headers.get('location'), api).href, ['http:']);
  assert.equal(redirect.origin + redirect.pathname, redirectTo);
  const params = new URLSearchParams(redirect.hash.slice(1));
  assert(params.get('access_token') && params.get('refresh_token'), 'verification establishes a GoTrue session');
  const actor = make(key);
  await ok('verify session', actor.auth.setSession({ access_token: params.get('access_token'), refresh_token: params.get('refresh_token') }));
  await ok('set password', actor.auth.updateUser({ password: secret }));
  await ok('end verification session', actor.auth.signOut({ scope: 'local' }));
  return account(email, secret);
}

// The old browser used INSERT RETURNING, whereas the earlier native acceptance
// used INSERT without representation. Exercise both the actual old contract and
// the new verified creation path on each schema, using only synthetic accounts.
async function verifyClientCreation(label, actors) {
  const entries = await Promise.all(actors.map(async (actor, i) => {
    const user = (await ok('synthetic creation identity', actor.auth.getSession())).session.user;
    const profile = createClientProfile({name:'Synthetic create '+label+' '+i, email:address(label+'-creation-'+i), phaseNumber:1, phaseName:'Reposition'});
    const {workouts, weeklyWorkouts, coachNotes, ...data} = profile;
    const row = {id:profile.id, email:profile.email, data};
    const transport = {
      read: async () => ok('scoped create acknowledgement', actor.from('clients').select('id,email,data,coach_id,updated_at').eq('id',row.id)),
      insert: async () => actor.from('clients').insert(row),
    };
    return {actor, user, row, transport};
  }));
  const legacy = {...entries[0].row, id:'returning-'+label+'-'+id, email:address(label+'-returning')};
  legacy.data = {...legacy.data,id:legacy.id,email:legacy.email};
  const prior = await entries[0].actor.from('clients').insert(legacy).select('id,updated_at');
  const observed = await ok('inspect old create contract', admin.from('clients').select('id').eq('id',legacy.id));
  if (prior.error) {
    assert.equal(observed.length,0,'failed INSERT RETURNING must not leave a row');
    console.log('OBSERVED '+label+' old INSERT RETURNING rejected: '+prior.error.code);
  } else {
    assert.equal(prior.data.length,1);
    assert.equal(observed.length,1);
    console.log('OBSERVED '+label+' old INSERT RETURNING accepted');
  }
  const versions = await Promise.all(entries.flatMap(({row,user,transport}) => [
    persistNewClient(row,user.id,transport), persistNewClient(row,user.id,transport)
  ]));
  assert(versions.every(Boolean),'each independent client creation receives a version');
  for (const {actor,user,row,transport} of entries) {
    const persisted = await transport.read();
    assert.equal(persisted.length,1);
    assert.equal(persisted[0].coach_id,user.id);
    assert.deepEqual(persisted[0].data,row.data);
    await assert.rejects(persistNewClient({...row,data:{...row.data,name:'Conflicting edit'}},user.id,transport),
      e=>e.code==='40001');
    assert.equal((await ok('idempotent client row count', admin.from('clients').select('id').eq('id',row.id))).length,1);
  }
  console.log('PASS '+label+' simultaneous coach creates, same-intent retry, ownership and conflicting payload protection');
}

async function verifyProfileRebase(label, actor, clientId, email, password) {
  // A second independent session for the same coach models a second device.
  const second = await account(email,password);
  const transport = who => ({
    active: () => {},
    read: async () => {
      const rows = await ok('scoped profile rebase read', who.from('clients').select('id,email,data,updated_at').eq('id',clientId));
      if (rows.length!==1) return null;
      const {updated_at,...row}=rows[0]; return {row,version:updated_at};
    },
    write: async (row,expected) => {
      const rows = await ok('profile CAS', who.from('clients').update(row).eq('id',row.id).eq('updated_at',expected).select('id,updated_at'));
      return rows.length===1 ? rows[0].updated_at : null;
    }
  });
  const a=transport(actor), b=transport(second);
  const before=await a.read();
  assert(before?.version);
  const one={...before.row,data:{...before.row.data,inBody:{...before.row.data.inBody,weight:72}}};
  const two={...before.row,data:{...before.row.data,inBody:{...before.row.data.inBody,bmr:1111}}};
  await Promise.all([
    saveWithIndependentRebase(before.row,one,before.version,a),
    saveWithIndependentRebase(before.row,two,before.version,b)
  ]);
  const after=await a.read();
  assert.deepEqual(after.row.data,{...before.row.data,inBody:{...before.row.data.inBody,weight:72,bmr:1111}});
  const conflictA={...after.row,data:{...after.row.data,inBody:{...after.row.data.inBody,weight:73}}};
  const conflictB={...after.row,data:{...after.row.data,inBody:{...after.row.data.inBody,weight:74}}};
  const settled=await Promise.allSettled([
    saveWithIndependentRebase(after.row,conflictA,after.version,a),
    saveWithIndependentRebase(after.row,conflictB,after.version,b)
  ]);
  assert.equal(settled.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(settled.find(x=>x.status==='rejected').reason.code,'40001');
  const final=await a.read();
  assert([73,74].includes(final.row.data.inBody.weight));
  assert.equal(final.row.data.inBody.bmr,1111);
  assert.deepEqual(final.row.data.progressHistory,before.row.data.progressHistory);
  console.log('PASS '+label+' two independent coach sessions: non-overlapping assessment rebase and overlapping conflict protection');
}

let stage = 'freshness';
const signals = [];
const finish = setTimeout(() => {
  console.error(`FAIL isolated ${stage}: suite deadline exceeded`);
  process.exit(1);
}, 110000);
finish.unref();
try {
  assert.equal(sql('SELECT count(*) FROM auth.users;'), '0', 'fresh Auth required');
  assert.equal(sql('SELECT count(*) FROM public.clients;'), '0', 'fresh app data required');
  const head = address('head'), developer = address('developer'), athlete = address('athlete'), otherAthlete = address('other');
  const callback = local(process.env.PF_TEST_CALLBACK || 'http://127.0.0.1:3000/', ['http:']).href;
  sql(`INSERT INTO private.settings (key, value) VALUES ('coach_email','${head}'); INSERT INTO private.coach_allowlist(email) VALUES ('${head}'), ('${developer}');`);
  stage = 'auth-invitations';
  await ok('create synthetic head', admin.auth.admin.createUser({ email: head, password, email_confirm: true }));
  const coach = await account(head);
  await ok('invite synthetic developer', admin.auth.admin.inviteUserByEmail(developer, { redirectTo: callback }));
  const otherCoach = await redeem(developer, 'invite', callback, password);
  assert.equal(await ok('head authority', coach.rpc('pf_head_coach')), true);
  assert.equal(await ok('developer has no head privilege', otherCoach.rpc('pf_head_coach')), false);

  const profile = { ...createClientProfile({ name: 'Synthetic athlete', email: athlete, phaseNumber: 1, phaseName: 'Reposition' }), id: 'phase1-athlete' };
  const cid = profile.id;
  const { workouts: _, ...data } = profile;
  const cidOther = 'phase1-unrelated';
  await ok('head creates owned athlete', coach.from('clients').insert({ id: cid, email: athlete, data }));
  await ok('developer creates isolated athlete', otherCoach.from('clients').insert({ id: cidOther, email: otherAthlete, data: { ...data, id: cidOther, email: otherAthlete } }));
  await ok('invite synthetic athlete', admin.auth.admin.inviteUserByEmail(athlete, { redirectTo: callback }));
  let client = await redeem(athlete, 'invite', callback, password);
  await ok('create synthetic unassigned reader', admin.auth.admin.createUser({ email: otherAthlete, password, email_confirm: true }));
  const unrelated = await account(otherAthlete);
  assert.equal((await ok('athlete role', client.from('profiles').select('role').single())).role, 'client');
  for (const actor of [otherCoach, unrelated]) assert.equal((await ok('scope client read', actor.from('clients').select('id').eq('id', cid))).length, 0);
  assert.equal((await ok('client sees no developer', client.from('profiles').select('role').eq('role', 'coach'))).length, 0);
  await ok('request local recovery mail', client.auth.resetPasswordForEmail(athlete, { redirectTo: callback }));
  client = await redeem(athlete, 'recovery', callback, nextPassword);
  assert((await make(key).auth.signInWithPassword({ email: athlete, password })).error, 'superseded password rejected');
  console.log('PASS native GoTrue invite/recovery through SMTP catcher, verified callback, scoped roles and developer invisibility');

  stage = 'legacy client creation';
  await verifyClientCreation('legacy',[coach,otherCoach]);
  stage = 'backend workout writes';
  const date = '2026-12-28', destination = '2027-01-04';
  const block = { id: 'coach-set', exerciseId: 'ex', name: 'Synthetic hold', sets: 1, reps: '45 sec each side', loadKg: 0,
    restSec: 25, notes: 'Keep alignment', loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false }] };
  const source = { ...blankWorkout(date), id: 'phase1-source', blocks: [block] };
  const dest = { ...blankWorkout(destination), id: 'phase1-dest', status: 'completed',
    blocks: [{ ...block, id: 'existing', loggedSets: [{ setNumber: 1, kg: 5, reps: 6, completed: true }] }] };
  const batch = (actor, changes) => actor.rpc('save_coach_workout_batch', { p_changes: changes });
  const row = (workout, expected_version = null) => ({ id: workout.id, client_id: cid, date: workout.date, data: workout, expected_version });
  const read = workoutId => ok('read coach row', coach.from('workouts').select().eq('id', workoutId).single());
  await ok('save initial workouts', batch(coach, [row(source), row(dest)]));
  const before = await read(dest.id);
  const copy = copyWeek({ ...profile, workouts: [source, dest] }, date, destination);
  const saved = copy.client.workouts.find(w => w.id === dest.id);
  const write = row(saved, before.updated_at);

  stage = 'Realtime';
  const seen = new Map();
  const replicationMessages = new Map();
  assert.equal(sql("SELECT count(*) FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename='workouts'"), '1');
  for (const [actor, expected] of [[client, 1], [unrelated, 0], [otherCoach, 0]]) {
    assert.equal((await ok('workout SELECT with subscriber credentials', actor.from('workouts').select('id').eq('id', dest.id))).length, expected);
  }
  async function subscribe(actor, name) {
    const { session } = await ok('subscriber session', actor.auth.getSession());
    await actor.realtime.setAuth(session.access_token);
    const channel = actor.channel('pf-phase1-' + name).on('postgres_changes',
      { event: '*', schema: 'public', table: 'workouts' },
      update => { if (update.new?.id === dest.id) seen.set(name, update.new); });
    channel.on('system', {}, message => {
      if (message.extension === 'postgres_changes') replicationMessages.set(name, message.status);
    });
    signals.push([actor, channel]);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Realtime join timeout')), 10000);
      channel.subscribe(state => {
        if (state === 'SUBSCRIBED') { clearTimeout(timeout); resolve(); }
        else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(state)) { clearTimeout(timeout); reject(Error('Realtime join ' + state)); }
      });
    });
  }
  console.log('Checking native Realtime subscribers');
  await Promise.all([[client, 'athlete'], [unrelated, 'foreign-athlete'], [otherCoach, 'developer']].map(([actor, name]) => subscribe(actor, name)));
  for (let i = 0; i < 50 && replicationMessages.size < 3; i++) await delay(100);
  console.log('Postgres Changes connection statuses:', [...replicationMessages.values()].join(', ') || 'no system message');
  assert.equal([...replicationMessages.values()].filter(status => status === 'ok').length, 3, 'all native Postgres Changes subscriptions are ready');
  console.log('Checking concurrent PostgREST writes');
  const [a, b] = await Promise.all([
    batch(coach, [write]), batch(coach, [{ ...write, data: { ...saved, title: 'Concurrent candidate' } }]),
  ]);
  assert.equal([a,b].filter(result => !result.error).length, 1, 'one concurrent writer succeeds');
  assert.equal([a,b].find(result => result.error).error.code, '40001');
  for (let i = 0; i < 60 && !seen.has('athlete'); i++) await delay(200);
  await delay(1000);
  assert(!seen.has('foreign-athlete') && !seen.has('developer'), 'unauthorized actors receive no matching update');
  const receivedWorkout = seen.get('athlete');
  if (!receivedWorkout) {
    console.error('Realtime diagnostics:', sql("SELECT json_build_object('wal_level', current_setting('wal_level'), 'subscriptions', (SELECT count(*) FROM realtime.subscription), 'active_logical_slots', (SELECT count(*) FROM pg_replication_slots WHERE slot_type='logical' AND active))"));
  }
  const persisted = await read(dest.id);
  assert.deepEqual(persisted.data.blocks[0], dest.blocks[0]);
  assert.notEqual(persisted.data.blocks[1].id, source.blocks[0].id);
  assert.equal(copyWeek({ ...profile, workouts: [source, persisted.data] }, date, destination).copied, 0);
  const retry = await ok('acknowledge identical write', batch(coach, [row(persisted.data, before.updated_at)]));
  assert.equal(retry[0].updated_version, persisted.updated_at);
  assert.equal((await batch(client, [write])).error?.code, '42501');

  stage = 'template and result compatibility';
  const template = { id: 'acceptance-template', name: 'QA schedule', days: [{ offset: 2, workout: source }, { offset: 5, workout: source }], scope: 'week', createdAt: '2026-12-10' };
  const assigned = applyProgramTemplate([{ ...profile, workouts: [source, persisted.data] }], template, [cid], '2026-12-30');
  const newRows = assigned.clients[0].workouts.filter(w => ![source.id, dest.id].includes(w.id));
  assert.deepEqual(newRows.map(w => w.date), ['2026-12-30', '2027-01-02']);
  const failing = await batch(coach, [row(newRows[0]), row({ ...newRows[1], id: 'zz-unique-conflict', date: destination })]);
  assert.equal(failing.error?.code, '23505');
  assert.equal((await ok('verify atomic rollback', coach.from('workouts').select('id').eq('id', newRows[0].id))).length, 0);
  await ok('assign dated sessions', batch(coach, newRows.map(w => row(w))));
  const sourceBefore = await read(source.id);
  const coachResult = { ...sourceBefore.data, status: 'completed', blocks: [{ ...sourceBefore.data.blocks[0], rpe: 7,
    loggedSets: [{ setNumber: 1, kg: 5, reps: 6, durationSec: 90, completed: true }] }] };
  await ok('coach saves actual duration via versioned update', coach.from('workouts').update({ data: coachResult })
    .eq('id', source.id).eq('updated_at', sourceBefore.updated_at).select('id').single());
  const athleteRead = await ok('athlete reads coach result', client.from('workouts').select('data').eq('id', source.id).single());
  assert.equal(athleteRead.data.blocks[0].loggedSets[0].durationSec, 90);
  const measured = { ...persisted.data, blocks: persisted.data.blocks.map((entry, i) => i ? { ...entry, rpe: 8,
    loggedSets: [{ setNumber: 1, kg: 3, reps: 7, durationLeftSec: 45, durationRightSec: 50, completed: true }] } : entry) };
  const args = version => ({ p_workout_id: dest.id, p_client_id: cid, p_expected_version: version, p_results: workoutResults(measured) });
  const result = await ok('client saves timed result', client.rpc('save_workout_results_secure', args(persisted.updated_at)));
  const legacy = args(result[0].updated_version);
  for (const entry of legacy.p_results.blocks) for (const set of entry.loggedSets) {
    delete set.durationLeftSec;
    delete set.durationRightSec;
  }
  await ok('legacy client save', client.rpc('save_workout_results_secure', legacy));
  const timed = (await read(dest.id)).data.blocks[1];
  assert.equal(timed.loggedSets[0].durationLeftSec, 45);
  assert.equal(timed.loggedSets[0].durationRightSec, 50);
  assert.equal(timed.rpe, 8);
  assert((await unrelated.rpc('save_workout_results_secure', legacy)).error);
  await ok('write visceral value', coach.from('clients').update({ data: { ...data, inBody: { ...data.inBody, visceralFatLevel: 8 } } }).eq('id', cid));
  await ok('clear visceral value', coach.from('clients').update({ data: { ...data, inBody: { ...data.inBody, visceralFatLevel: null } } }).eq('id', cid));
  const refreshed = await ok('read persisted null as athlete', client.from('clients').select('data').eq('id', cid).single());
  assert.equal(refreshed.data.inBody.visceralFatLevel, null);
  console.log('PASS four coach fixes over native PostgREST, concurrent CAS, rollback, legacy timed payload');
  stage = 'Realtime';
  assert(receivedWorkout, 'authorized athlete receives workout update');
  assert.equal(receivedWorkout.updated_at, persisted.updated_at);
  assert(!seen.has('foreign-athlete') && !seen.has('developer'), 'unauthorized actors receive no matching update');
  console.log('PASS native Realtime workout update and subscriber isolation');

  stage = 'Contabo cutover on the populated isolated stack';
  const third = address('third-coach');
  sql(`INSERT INTO private.coach_allowlist(email) VALUES ('${third}');`);
  await ok('create third synthetic coach', admin.auth.admin.createUser({ email: third, password, email_confirm: true }));
  // Reconstruct the observed legacy publication shape. The unused messages
  // placeholder is created only in this throwaway test database.
  sql(`
    CREATE TABLE public.messages (id text PRIMARY KEY);
    ALTER PUBLICATION supabase_realtime ADD TABLE public.clients, public.coach_messages,
      public.exercises, public.messages, public.referrals;
    CREATE UNIQUE INDEX IF NOT EXISTS basic_one_coach_per_client ON public.coach_client_assignments(client_id);
  `);
  // The native CLI's postgres role cannot transfer objects to the provider
  // owner. Use the already verified local container path from backup acceptance.
  const container = 'supabase_db_pf-coach-stack';
  const ports = execFileSync('docker', ['port', container, '5432/tcp'], {
    encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 5000,
  }).trim().split('\n');
  assert(process.env.GITHUB_ACTIONS === 'true' && ports.some(line => line.endsWith(':' + db.port)),
    'native cutover administration requires the disposable CI container');
  const adminSql = input => execFileSync('docker', ['exec','-i',container,'psql','-XAtqw','-U','supabase_admin','-d','postgres','-v','ON_ERROR_STOP=1'], {
    input, encoding: 'utf8', stdio: ['pipe','pipe','pipe'], timeout: 30000,
  }).trim();
  adminSql('ALTER FUNCTION public.save_coach_workout_batch(jsonb) OWNER TO supabase_admin;');
  // The archived November catalog predates the guarded results body, secure
  // template edits and team transfer. Seed those already-applied baseline
  // objects only in the throwaway stack, from the independent SQL fixture.
  const liveBaselineFixture = readFileSync(new URL('../../supabase/qa/phase1/baseline_fixture.sql', import.meta.url), 'utf8');
  const fixtureRoutine = name => {
    const start = liveBaselineFixture.indexOf('CREATE OR REPLACE FUNCTION ' + name + '(');
    assert(start >= 0, 'missing observed baseline fixture routine: ' + name);
    const body = liveBaselineFixture.indexOf('AS $function$', start);
    const end = liveBaselineFixture.indexOf('\n$function$', body);
    assert(body > start && end > body, 'unexpected observed baseline fixture body');
    return liveBaselineFixture.slice(start, end + '\n$function$'.length) + ';';
  };
  const durationPatch = readFileSync(new URL('../../supabase/proposals/phase1_coach_acceptance.sql', import.meta.url), 'utf8')
    .match(/^DO \$duration\$[\s\S]*?^\$duration\$;/m)?.[0];
  assert(durationPatch, 'could not locate duration-only amendment');
  sql([
    fixtureRoutine('private.is_valid_program_template_data'),
    fixtureRoutine('public.pf_update_program_template'),
    fixtureRoutine('public.pf_transfer_team_client'),
    fixtureRoutine('public.save_workout_results_secure'),
    durationPatch,
  ].join('\n'));
  const snapshot = () => sql(`SELECT jsonb_build_array(
    (SELECT jsonb_agg(jsonb_build_array(id,role,client_id) ORDER BY id) FROM public.profiles),
    (SELECT jsonb_agg(jsonb_build_array(id,coach_id,data) ORDER BY id) FROM public.clients),
    (SELECT jsonb_agg(jsonb_build_array(id,client_id,date,data) ORDER BY id) FROM public.workouts),
    (SELECT jsonb_agg(jsonb_build_array(id,owner_id,data) ORDER BY id) FROM public.program_templates));`);
  const cutoverBaseline = snapshot();
  adminSql(coachReleaseSql());
  assert.equal(snapshot(), cutoverBaseline, 'existing accounts, owners, workouts and program data preserved');

  const received = new Map();
  for (const [name, actor] of [['athlete', client], ['developer', otherCoach]]) {
    const session = (await ok('local session', actor.auth.getSession())).session;
    assert(session?.user?.id);
    await actor.realtime.setAuth(session.access_token);
    const channel = actor.channel('user:' + session.user.id, { config: { private: true } })
      .on('broadcast', { event: 'change' }, msg => {
        const change = readLiveChange(msg.payload);
        if (change?.clientId === cid) received.set(name + ':' + change.table, change.operation);
      });
    signals.push([actor, channel]);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('private Realtime channel timed out')), 10000);
      channel.subscribe(state => {
        if (state === 'SUBSCRIBED') { clearTimeout(timeout); resolve(); }
        else if (['CHANNEL_ERROR','TIMED_OUT','CLOSED'].includes(state)) { clearTimeout(timeout); reject(Error(state)); }
      });
    });
  }
  const ready = () => sql("SELECT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_type='logical' AND active AND slot_name LIKE 'supabase_realtime_messages_replication_slot%')");
  for (let i=0; i<40 && ready()!=='t'; i++) await delay(250);
  assert.equal(ready(), 't', 'private broadcast replication consumer ready');
  await ok('legacy batch write after cutover', batch(coach, [row({ ...source, title: 'Private cutover update' }, (await read(source.id)).updated_at)]));
  sql("INSERT INTO public.coach_messages(id,client_id,from_coach,body) VALUES('5a1afe00-0000-4000-8000-000000000001','phase1-athlete',true,'Synthetic')");
  for (let i=0; i<80 && !(received.has('athlete:workouts') && received.has('athlete:coach_messages')); i++) await delay(100);
  assert.equal(received.get('athlete:workouts'), 'UPDATE');
  assert.equal(received.get('athlete:coach_messages'), 'INSERT');
  assert(!received.has('developer:workouts') && !received.has('developer:coach_messages'));
  assert.equal((await ok('legacy scoped message read', client.from('coach_messages').select('body').eq('id','5a1afe00-0000-4000-8000-000000000001').single())).body, 'Synthetic');
  assert.equal((await ok('legacy scoped workout read', client.from('workouts').select('data').eq('id',source.id).single())).data.title, 'Private cutover update');
  console.log('PASS exact Contabo package, legacy HTTP compatibility and real private workout/message delivery');
  stage = 'migrated client creation';
  await verifyClientCreation('migrated',[coach,otherCoach]);
  stage = 'migrated profile conflict resolution';
  await verifyProfileRebase('migrated',coach,cid,head,password);

  stage = 'coach collaboration on native Auth, PostgREST and private Realtime';
  // Apply the packaged release (preflight + migration + postflight), exactly as
  // the approved operator would, so its guards are exercised on a real stack.
  const { collaborationReleaseSql } = await import('../migration/render-contabo-collaboration-release.mjs');
  adminSql(collaborationReleaseSql());
  // A replay must be refused before any change, while the stack stays healthy.
  // The rendered statement opens and aborts its own transaction, so psql exits
  // on the raise and the next command only confirms the backend is usable.
  const collabReplay = collaborationReleaseSql().replace(/COMMIT;\s*$/, () => '');
  let replayRefused = false;
  try { adminSql(collabReplay); } catch (error) {
    // execFileSync failures carry the captured stderr, not stdout.
    replayRefused = /55000|already applied/i.test(
      [error?.stderr, error?.stdout, error?.message].map(v => String(v ?? '')).join(' '));
  }
  assert(replayRefused, 'packaged collaboration release must refuse a second application');
  // psql runs each docker exec in its own session, so the aborted transaction is
  // gone; confirm the release objects are still in place and writable.
  assert.equal(adminSql("SELECT count(*) FROM pg_proc WHERE proname='pf_write_coach_note' AND pronamespace='public'::regnamespace"), '1');
  const memberId = (await ok('assigned coach identity', otherCoach.auth.getUser())).user.id;
  const thirdCoach = await account(third);
  const thirdId = (await ok('unassigned coach identity', thirdCoach.auth.getUser())).user.id;
  const listAccess = async () => {
    for (let i=0;i<40;i++) {
      const result = await coach.rpc('pf_list_client_coach_access', { p_client: cid });
      if (!result.error) return result.data;
      if (result.error.code !== 'PGRST202') throw Error(result.error.code);
      await delay(250);
    }
    throw Error('Coach access RPC did not load');
  };
  const eligible = await listAccess();
  assert(eligible.some(row => row.id===thirdId && row.role===null), 'verified coach can be onboarded before creating a client');
  const grant = (actor, id, role, expected) => actor.rpc('pf_set_client_coach_access', {
    p_client: cid, p_coach: id, p_role: role, p_expected: expected,
  });
  const getContext = actor => actor.rpc('pf_get_training_context', { p_client: cid });
  const note = (actor,id,revision,text,shared=false) => actor.rpc('pf_write_coach_note', {
    p_client: cid, p_id: id, p_expected: revision, p_text: text, p_shared: shared, p_pinned: false,
  });
  const scope = actor => actor.from('clients').select('id,coach_id').eq('id',cid);
  const waitForSignal = async (key, operation) => {
    for(let i=0;i<70 && received.get(key)!==operation;i++) await delay(100);
    assert.equal(received.get(key), operation, key);
  };
  assert.equal((await grant(otherCoach,memberId,'contributing',null)).error?.code,'42501');
  await ok('head grants contributor access', grant(coach,memberId,'contributing',null));
  await waitForSignal('developer:coach_client_assignments','UPDATE');
  assert.deepEqual(await ok('canonical shared profile', scope(otherCoach)),await ok('original profile',scope(coach)));
  assert.equal((await ok('unassigned coach roster',scope(thirdCoach))).length,0);
  assert.equal((await getContext(thirdCoach)).error?.code,'42501');
  assert.deepEqual(await ok('editable blank context',getContext(otherCoach)),{data:null,version:0,canEdit:true});
  const contexts = ['Balance','Sprint'].map(label => ({
    goals:[{label,patterns:[],term:'short'},{label:'Return to training',patterns:[],term:'long'}],
    limitations:[{kind:'equipment',value:'Barbell'}],
  }));
  const writes=await Promise.all([coach,otherCoach].map((actor,i)=>actor.rpc('pf_save_training_context',{
    p_client:cid,p_version:0,p_data:contexts[i],
  })));
  assert.equal(writes.filter(result=>!result.error).length,1);
  assert.equal(writes.find(result=>result.error).error.code,'40001');
  await waitForSignal('developer:client_training_context','INSERT');
  assert.deepEqual((await ok('re-read saved context',getContext(otherCoach))).data,contexts[writes.findIndex(result=>!result.error)]);

  received.clear();
  await ok('create coach note',note(otherCoach,'native-collab-note',0,'Private stretch note'));
  await ok('retry same note',note(otherCoach,'native-collab-note',0,'Private stretch note'));
  await waitForSignal('developer:coach_notes_secure','INSERT');
  const visibleNote = actor => actor.from('coach_notes_secure').select('text,author_id,authored_at,revision')
    .eq('id','native-collab-note');
  const [stored] = await ok('head sees attributed note',visibleNote(coach));
  assert(stored.authored_at && stored.author_id===memberId && stored.revision===1);
  assert.deepEqual(await ok('client cannot see private note',visibleNote(client)),[]);
  assert(!received.has('athlete:coach_notes_secure'));
  const noteWrites = await Promise.all([coach,otherCoach].map((actor,i)=>note(actor,'native-collab-note',1,'Edited '+i,true)));
  assert.equal(noteWrites.filter(result=>!result.error).length,1);
  assert.equal(noteWrites.find(result=>result.error).error.code,'40001');
  await waitForSignal('athlete:coach_notes_secure','UPDATE');
  const [shared] = await ok('client sees explicitly shared note',visibleNote(client));
  assert(shared.author_id===memberId && shared.authored_at===stored.authored_at && shared.revision===2);

  await ok('grant limited access to a newly enrolled coach',grant(coach,thirdId,'delivering',null));
  assert.equal((await ok('read-only goals for delivering coach',getContext(thirdCoach))).canEdit,false);
  assert.equal((await note(thirdCoach,'unauthorized-note',0,'Rejected')).error?.code,'42501');
  const sessionBefore=await read(source.id);
  const resultOnly=workoutResults({...sessionBefore.data,status:'completed'});
  await ok('assigned session coach can log results',thirdCoach.rpc('save_workout_results_secure',{
    p_workout_id:source.id,p_client_id:cid,p_expected_version:sessionBefore.updated_at,p_results:resultOnly,
  }));
  const disallowed=await thirdCoach.from('workouts').update({ data: {...sessionBefore.data,title:'Unauthorized rewrite'} })
    .eq('id',source.id).select('id');
  assert(disallowed.error?.code==='42501' || Array.isArray(disallowed.data) && !disallowed.data.length);
  assert.equal((await read(source.id)).data.title,sessionBefore.data.title);

  received.clear();
  await ok('revoke contributor',grant(coach,memberId,null,'contributing'));
  await waitForSignal('developer:coach_client_assignments','UPDATE');
  assert.equal((await ok('revoked roster refresh',scope(otherCoach))).length,0);
  assert.equal((await getContext(otherCoach)).error?.code,'42501');
  assert.deepEqual(await ok('revoked note read',visibleNote(otherCoach)),[]);
  await ok('edit shared note after revoke',note(coach,'native-collab-note',2,'Still shared',true));
  await waitForSignal('athlete:coach_notes_secure','UPDATE');
  assert(!received.has('developer:coach_notes_secure'), 'revoked socket receives no subsequent profile signal');
  console.log('PASS canonical sharing, session-only results, concurrent edits, attribution, private synchronization and live revocation');

} catch (error) {
  console.error(`FAIL isolated ${stage}: ${error.message}`);
  process.exitCode = 1;
} finally {
  await Promise.race([
    Promise.allSettled(signals.map(([actor, channel]) => actor.removeChannel(channel))),
    delay(3000),
  ]);
  for (const [actor] of signals) actor.realtime.disconnect();
  clearTimeout(finish);
}

process.exit(process.exitCode ?? 0);
