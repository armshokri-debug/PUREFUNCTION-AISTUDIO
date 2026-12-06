import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { createClient } from '@supabase/supabase-js';
import { liveSignalProblem } from '../../src/cloud/liveSync.ts';
import { createClientProfile } from '../../src/lib/clients.ts';

const status = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const api = status.API_URL ?? status.api_url;
const database = status.DB_URL ?? status.db_url;
const mail = status.MAILPIT_URL ?? status.INBUCKET_URL ?? status.mailpit_url;
const anon = status.ANON_KEY ?? status.PUBLISHABLE_KEY;
const service = status.SERVICE_ROLE_KEY ?? status.SECRET_KEY;
const app = 'http://127.0.0.1:4179';

function loopback(value) {
  const url = new URL(value);
  assert(['localhost', '127.0.0.1'].includes(url.hostname), 'isolated loopback endpoint required');
  return url;
}
for (const value of [api, database, mail, app]) loopback(value);
assert(anon && service, 'local API credentials report missing');

const testClients = [];
const make = key => {
  const client = createClient(api, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  testClients.push(client);
  return client;
};
const admin = make(service);
const owner = make(anon);
const trainer = make(anon);
const run = randomUUID();
const headEmail = `phase1-head-${run}@example.test`;
const invitedEmail = `phase1-invite-${run}@example.test`;
const password = `Phase1-local-${randomUUID()}!`;
const cid = `phase1-client-${run}`;
const wid = `phase1-workout-${run}`;
const bucket = 'client-videos';
const name = `${cid}/synthetic.txt`;
const literal = s => "'" + s.replaceAll("'", "''") + "'";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const checked = async (label, request) => {
  const { data, error } = await request;
  if (error) {
    // A schema error must name its column here, without any address or payload.
    const detail = String(error.message ?? '').replace(/https?:\/\/\S+/g, '[URL]').slice(0, 200);
    throw Error(`${label}: ${error.code ?? error.statusCode ?? error.status ?? 'request failed'}${detail ? ' (' + detail + ')' : ''}`);
  }
  return data;
};
function sql(query) {
  try {
    return execFileSync('psql', [database, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-c', query], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
    }).trim();
  } catch (error) {
    const code = error.stderr?.match(/ERROR:\s+([0-9A-Z]{5}):/)?.[1];
    throw Error('local database setup or assertion failed' + (code ? ' (' + code + ')' : ''));
  }
}
const eventually = async (label, action, timeout = 12000) => {
  const end = Date.now() + timeout;
  do {
    const result = await action();
    if (result) return result;
    await sleep(250);
  } while (Date.now() < end);
  throw Error(label + ' timed out');
};

async function receiveInvite(address = invitedEmail) {
  const listUrl = new URL('/api/v1/messages', mail);
  return eventually('SMTP message to synthetic mailbox', async () => {
    const list = await fetch(listUrl, { redirect: 'error' });
    if (!list.ok) return;
    const body = await list.json();
    const found = body.messages?.find(item => item.To?.some(to => to.Address === address));
    if (!found) return;
    const response = await fetch(new URL('/api/v1/message/' + encodeURIComponent(found.ID), mail), { redirect: 'error' });
    assert(response.ok, 'read local invitation message');
    const message = await response.json();
    const match = (message.HTML || message.Text || '').match(/https?:\/\/[^\s"'<>]+\/auth\/v1\/verify\?[^\s"'<>]+/);
    assert(match, 'verification link in received email');
    const link = loopback(match[0].replaceAll('&amp;', '&'));
    assert.equal(link.origin, new URL(api).origin);
    return link;
  });
}

let browser;
let server;
let phase = 'Auth';
try {
  sql(`INSERT INTO private.settings(key,value) VALUES ('coach_email',${literal(headEmail)});
       INSERT INTO private.coach_allowlist(email) VALUES (${literal(headEmail)}),(${literal(invitedEmail)});`);
  const headId = (await checked('confirmed coach', admin.auth.admin.createUser({ email: headEmail, password, email_confirm: true }))).user.id;
  const inviteId = (await checked('send GoTrue invitation', admin.auth.admin.inviteUserByEmail(invitedEmail))).user.id;
  const invite = await receiveInvite();
  const response = await fetch(invite, { redirect: 'manual' });
  assert(response.status >= 300 && response.status < 400, 'local invite verification redirects');
  const redirect = loopback(new URL(response.headers.get('location'), api).toString());
  const token = new URLSearchParams(redirect.hash.slice(1));
  assert(token.has('access_token') && token.has('refresh_token'), 'invite unlocks a GoTrue session');
  await checked('activate invite', trainer.auth.setSession({ access_token: token.get('access_token'), refresh_token: token.get('refresh_token') }));
  await checked('set invited password', trainer.auth.updateUser({ password }));
  await checked('coach login', owner.auth.signInWithPassword({ email: headEmail, password }));
  await checked('invited password login', trainer.auth.signInWithPassword({ email: invitedEmail, password }));
  assert.equal((await checked('invited identity', trainer.auth.getUser())).user.id, inviteId);
  assert.equal(sql(`SELECT count(*) FROM public.profiles WHERE role='coach' AND id IN (${literal(headId)},${literal(inviteId)})`), '2');
  sql(`INSERT INTO public.org_members(user_id, organization_id, org_role)
       SELECT v.uid, o.id, v.role FROM public.organizations o CROSS JOIN
       (VALUES (${literal(headId)}::uuid,'owner'),(${literal(inviteId)}::uuid,'trainer')) v(uid,role);`);
  console.log('PASS real GoTrue email reached local SMTP inbox, activation, password login and real coach profiles');

  phase = 'shared coaching REST and browser';
  const displayName = 'Synthetic shared training client';
  const clientEmail = `client-${run}@example.test`;
  const { workouts, ...profile } = createClientProfile({ name: displayName, email: clientEmail, phaseNumber: 1, phaseName: 'Reposition' });
  await checked('coach creates client', owner.from('clients').insert({ id: cid, email: clientEmail, data: { ...profile, id: cid } }));
  const loadShared = () => checked('trainer roster', trainer.from('clients').select('id').eq('id', cid));
  assert.equal((await loadShared()).length, 0);
  await checked('owner grants a contributing trainer', owner.from('coach_client_assignments')
    .insert({ coach_id: inviteId, client_id: cid, assignment_role: 'contributing' }));
  assert.equal((await loadShared()).length, 1);
  await checked('trainer creates shared plan', trainer.from('workouts').insert({ id: wid, client_id: cid, date: '2034-01-03', data: { id: wid, status: 'planned', blocks: [] } }));
  phase = 'Storage';
  await checked('create private bucket', admin.storage.createBucket(bucket, { public: false }));
  const payload = new TextEncoder().encode('phase1 synthetic content');
  await checked('upload bytes', trainer.storage.from(bucket).upload(name, payload, { contentType: 'text/plain' }));
  assert.equal(await (await checked('download bytes', trainer.storage.from(bucket).download(name))).text(), 'phase1 synthetic content');
  const signedUrl = loopback((await checked('short signed URL', trainer.storage.from(bucket).createSignedUrl(name, 5))).signedUrl);
  const object = await fetch(signedUrl, { redirect: 'error' });
  assert.equal(await object.text(), 'phase1 synthetic content');

  const setInactive = inactive => sql(`UPDATE public.org_members SET deactivated_at=${inactive ? 'now()' : 'NULL'} WHERE user_id=${literal(inviteId)}`);
  setInactive(true);
  assert.equal((await loadShared()).length, 0);
  assert((await trainer.storage.from(bucket).download(name)).error);
  assert((await trainer.storage.from(bucket).createSignedUrl(name, 30)).error);
  await eventually('old signed URL expires', async () => !(await fetch(signedUrl, { redirect: 'error', cache: 'no-store' })).ok);
  console.log('PASS real Storage upload, download, signed URL expiry and revocation of authenticated object access');
  setInactive(false);
  assert.equal((await loadShared()).length, 1);
  assert.equal(await (await checked('restored Storage access', trainer.storage.from(bucket).download(name))).text(), 'phase1 synthetic content');
  console.log('PASS deactivation and reinstatement of the existing coach session');

  phase = 'shared coaching through the actual application';
  // One artifact, configuration per origin: the tenant document is written beside
  // index.html after the build, so nothing about this stack is compiled in.
  execFileSync('npm', ['run', 'build', '--', '--outDir', 'dist-phase1-service'], { stdio: 'pipe', timeout: 90000 });
  writeFileSync('dist-phase1-service/tenant.json', JSON.stringify({
    mode: 'cloud', supabaseUrl: new URL(api).origin, supabaseKey: anon, useBaselineMark: true,
  }), { mode: 0o600 });
  server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--outDir', 'dist-phase1-service', '--host', '127.0.0.1', '--port', '4179', '--strictPort'], { stdio: 'ignore' });
  await eventually('isolated application started', () => fetch(app).then(response => response.ok, () => false));
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return [new URL(api).origin, app].includes(url.origin) ? route.continue() : route.abort();
  });
  await page.goto(app);
  await page.getByRole('tab', { name: 'I’m the coach' }).click();
  await page.getByLabel('Email', { exact: true }).fill(invitedEmail);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.locator('form button[type=submit]').click();
  await page.getByRole('button', { name: /^Clients$/ }).first().click({ timeout: 12000 });
  await page.getByText(displayName, { exact: true }).first().waitFor({ timeout: 12000 });
  console.log('PASS actual application opens the shared roster over real PostgREST');
  // Keep this signed-in coach page: the second real account is opened beside it.
  const coachPage = page;

  phase = 'Realtime';
  // Section 8 keeps client-owned tables out of the table stream. Live delivery
  // is an identifier-only signal to each permitted member's own topic, and the
  // audience is resolved again for every change: a revoked subscriber with an
  // open connection receives nothing, and the app re-reads through RLS.
  const published = sql(`SELECT count(*) FROM pg_publication_tables
     WHERE pubname='supabase_realtime' AND schemaname='public'
       AND tablename IN ('clients','workouts','coach_messages','referrals')`);
  assert.equal(published, '0', 'a client-owned table is still published to Realtime');
  assert.equal(sql(`SELECT count(*) FROM pg_trigger WHERE tgname IN
     ('clients_live','workouts_live','coach_messages_live','referrals_live')`), '4', 'the live triggers are missing');
  assert.equal(sql(`SELECT count(*) FROM pg_policies WHERE policyname IN
     ('phase1 user topic read','phase1 user topic write')`), '2', 'the topic policies are missing');

  const join = async (client, id, sink) => {
    const { session } = await checked('live Realtime token', client.auth.getSession());
    if (!session) return null;
    await client.realtime.setAuth(session.access_token);
    const channel = client.channel('user:' + id, { config: { private: true } })
      .on('broadcast', { event: 'change' }, message => sink.push(message.payload ?? {}));
    const state = await Promise.race([
      new Promise((resolve, reject) => channel.subscribe(value => {
        if (value === 'SUBSCRIBED') resolve('joined');
        if (value === 'CHANNEL_ERROR' || value === 'TIMED_OUT') reject(Error('Realtime join ' + value));
      })),
      sleep(12000).then(() => 'refused')
    ]).catch(() => 'refused');
    if (state !== 'joined') {
      await client.removeChannel(channel);
      return null;
    }
    return channel;
  };
  const outside = [];
  const ownSignals = [];
  const trainerSignals = [];
  const ownerChannel = await join(owner, headId, ownSignals);
  assert(ownerChannel, 'the owner could not join their own topic');
  const trainerChannel = await join(trainer, inviteId, trainerSignals);
  assert(trainerChannel, 'an authorized trainer could not join their own topic');
  const signalled = sink => sink.some(message => message.client_id === cid);
  const change = async marker => {
    const ownerStart = ownSignals.length;
    const row = await checked('owner edits session marker', owner.from('workouts')
      .update({ data: { id: wid, status: 'planned', blocks: [], marker } }).eq('id', wid).select('id,data').single());
    assert.equal(row.data.marker, marker, 'the persisted update carries the live marker');
    await eventually('owner live signal', () => signalled(ownSignals.slice(ownerStart)));
  };
  await change('authorized');
  await eventually('authorized trainer signal', () => signalled(trainerSignals));
  assert.equal((await checked('trainer reads the shared plan', trainer.from('workouts').select('id').eq('id', wid))).length, 1);
  const leaks = [...ownSignals, ...trainerSignals]
    .filter(message => 'record' in message || 'old_record' in message || 'data' in message);
  assert.equal(leaks.length, 0, 'a live signal carried row content');

  // Two real accounts in two real browsers on the same stack: the client is in
  // the audience for their own row, so each side refreshes the other without a
  // reload, and neither can read what the database would refuse.
  phase = 'two real browsers: coach and client';
  const clientUser = await checked('send the client invitation', admin.auth.admin.inviteUserByEmail(clientEmail));
  const clientInvite = await receiveInvite(clientEmail);
  const clientRedirect = await fetch(clientInvite, { redirect: 'manual' });
  assert(clientRedirect.status >= 300 && clientRedirect.status < 400, 'the client invitation redirects');
  const clientToken = new URLSearchParams(
    loopback(new URL(clientRedirect.headers.get('location'), api).toString()).hash.slice(1));
  const guest = make(anon);
  await checked('activate the client invitation', guest.auth.setSession({
    access_token: clientToken.get('access_token'), refresh_token: clientToken.get('refresh_token') }));
  await checked('set the client password', guest.auth.updateUser({ password }));
  await checked('client login', guest.auth.signInWithPassword({ email: clientEmail, password }));
  assert.equal(sql(`SELECT coalesce(role,'') || ':' || coalesce(client_id,'') FROM public.profiles
     WHERE id = ${literal(clientUser.user.id)}`), 'client:' + cid, 'the invited client is not linked to this client');
  const clientContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const clientPage = await clientContext.newPage();
  const clientTopic = 'realtime:user:' + clientUser.user.id;
  let clientJoin = 'not sent';
  let clientSocketClosed = false;
  let browserWorkoutSignals = 0;
  const browserSignalProblems = new Set();
  const inspectBrowserSignal = message => {
    if (message?.event !== 'change') return;
    const problem = liveSignalProblem(message.payload);
    if (problem) browserSignalProblems.add(problem);
    else if (message.payload.table === 'workouts') browserWorkoutSignals += 1;
  };
  clientPage.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/realtime/v1/websocket') return;
    socket.on('close', () => { clientSocketClosed = true; });
    let joinRef;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const [, ref, topic, event] = JSON.parse(payload);
      if (topic === clientTopic && event === 'phx_join') {
        joinRef = ref;
        clientJoin = 'awaiting reply';
      }
    });
    socket.on('framereceived', ({ payload }) => {
      if (Buffer.isBuffer(payload) && payload[0] === 4 && payload[4] === 1) {
        const topicEnd = 5 + payload[1];
        const eventEnd = topicEnd + payload[2];
        if (payload.toString('utf8', 5, topicEnd) !== clientTopic) return;
        try {
          inspectBrowserSignal({ event: payload.toString('utf8', topicEnd, eventEnd),
            payload: JSON.parse(payload.toString('utf8', eventEnd + payload[3])) });
        } catch {
          browserSignalProblems.add('invalid broadcast JSON');
        }
        return;
      }
      if (typeof payload !== 'string') return;
      const [, ref, topic, event, reply] = JSON.parse(payload);
      if (topic === clientTopic && event === 'broadcast') inspectBrowserSignal(reply);
      if (topic === clientTopic && event === 'phx_reply' && ref === joinRef) {
        clientJoin = reply?.status === 'ok' ? 'joined' : 'refused';
      }
    });
  });
  await clientPage.route('**/*', route => {
    const url = new URL(route.request().url());
    return [new URL(api).origin, app].includes(url.origin) ? route.continue() : route.abort();
  });
  await clientPage.goto(app);
  await clientPage.getByRole('tab', { name: 'I’m a client' }).click();
  await clientPage.getByLabel('Email', { exact: true }).fill(clientEmail);
  await clientPage.getByLabel('Password', { exact: true }).fill(password);
  await clientPage.locator('form button[type=submit]').click();
  await clientPage.getByRole('tab', { name: 'I’m a client' }).waitFor({ state: 'detached', timeout: 20000 });
  // The client opens today by default. Display the seeded future workout before
  // editing it from the coach account so the browser assertion tests live refresh.
  await clientPage.getByRole('button', { name: /^Next:/ }).click({ timeout: 20000 });
  let clientNavigations = 0;
  clientPage.on('framenavigated', frame => {
    if (frame === clientPage.mainFrame()) clientNavigations += 1;
  });
  assert(await coachPage.getByText(displayName, { exact: true }).first().isVisible(),
    'the coach page lost the shared client');
  console.log('PASS two real browsers: the coach workspace and the client application are signed in');
  await eventually('client browser private channel reply', () => clientJoin === 'joined' || clientJoin === 'refused')
    .catch(() => { throw Error('client browser private channel: ' + clientJoin); });
  assert.equal(clientJoin, 'joined', 'client browser private channel refused');

  const clientSignals = [];
  const guestChannel = await join(guest, clientUser.user.id, clientSignals);
  assert(guestChannel, 'the client could not join their own topic');
  await checked('coach edits the plan', trainer.from('workouts')
    .update({ data: { id: wid, status: 'planned', blocks: [], marker: 'coach-to-client' } }).eq('id', wid));
  await eventually('client live signal', () => clientSignals.some(message => message.client_id === cid));
  assert.equal(liveSignalProblem(clientSignals.find(message => message.client_id === cid)), null,
    'the real service signal must pass the same validation as the browser');
  const clientRead = await checked('client reads the plan', guest.from('workouts').select('id,data').eq('id', wid));
  assert.equal(clientRead[0]?.data?.marker, 'coach-to-client', 'the client did not read the coach change');
  console.log('PASS coach to client: one authorized signal and one authorized re-read');
  // The client's own page must show that change in place, without a reload.
  const beforeBrowserUpdate = browserWorkoutSignals;
  const beforeGuestUpdate = clientSignals.length;
  const browserRead = clientPage.waitForResponse(response =>
    new URL(response.url()).pathname === '/rest/v1/workouts' && response.request().method() === 'GET',
  { timeout: 15000 }).catch(() => {
    throw Error('browser workout read missing; private join=' + clientJoin + ', socket closed=' + clientSocketClosed +
      ', new browser workout signals=' + (browserWorkoutSignals - beforeBrowserUpdate) +
      ', new SDK signals=' + (clientSignals.length - beforeGuestUpdate) +
      ', signal validation=' + ([...browserSignalProblems].join(' ') || 'no reported problems'));
  });
  const [workoutResponse] = await Promise.all([browserRead, checked('coach sets a visible exercise', trainer.from('workouts')
    .update({ data: { id: wid, status: 'planned', marker: 'visible', blocks: [{
      id: 'live-block', exerciseId: 'live', name: 'Synthetic live exercise', sets: 1, reps: '5',
      loadKg: 0, restSec: 60, notes: '', loggedSets: [] }] } }).eq('id', wid).select('id,data').single())]);
  assert(workoutResponse.ok(), 'client browser workout refresh failed');
  await clientPage.getByText('Synthetic live exercise', { exact: true }).first().waitFor({ timeout: 20000 });
  assert.equal(clientNavigations, 0, 'the client page navigated instead of refreshing in place');
  console.log('PASS coach to client in the application: the client page updated without a reload');

  phase = 'client to coach';
  // The SDK returns the existing channel for a topic. Inspect its new messages
  // rather than waiting for a second subscribe callback that will never run.
  const beforeMessage = ownSignals.length;
  await checked('client sends a message', guest.from('coach_messages')
    .insert({ client_id: cid, from_coach: false, body: 'synthetic client message' }));
  await eventually('coach live signal', () => ownSignals.slice(beforeMessage).some(message =>
    message.client_id === cid && message.table === 'coach_messages' && message.operation === 'INSERT'));
  assert.equal((await checked('coach reads the thread',
    owner.from('coach_messages').select('id').eq('client_id', cid))).length, 1, 'the coach did not read the client message');
  console.log('PASS client to coach: one authorized signal and one authorized re-read');
  await clientContext.close();


  setInactive(true);
  const beforeRevoke = trainerSignals.length;
  await change('revoked');
  await sleep(1500);
  assert.equal(trainerSignals.length, beforeRevoke, 'a revoked subscriber received a live signal');
  assert.equal((await checked('revoked trainer read', trainer.from('workouts').select('id').eq('id', wid))).length, 0,
    'a revoked trainer still read the plan');

  // Reinstatement: the next change reaches the same open connection again.
  setInactive(false);
  await trainer.removeChannel(trainerChannel);
  const reconnected = await join(trainer, inviteId, trainerSignals);
  assert(reconnected, 'a reinstated trainer could not rejoin');
  const beforeReinstated = trainerSignals.length;
  await change('reinstated');
  await eventually('reinstated trainer signal', () => signalled(trainerSignals.slice(beforeReinstated)));
  assert.equal((await checked('reinstated trainer read', trainer.from('workouts').select('id').eq('id', wid))).length, 1);

  // A coach outside the organization is never in the audience and cannot join.
  const outsiderEmail = `phase1-outsider-${run}@example.test`;
  sql(`INSERT INTO private.coach_allowlist(email) VALUES (${literal(outsiderEmail)});`);
  const outsiderId = (await checked('confirmed outsider coach',
    admin.auth.admin.createUser({ email: outsiderEmail, password, email_confirm: true }))).user.id;
  const outsider = make(anon);
  await checked('outsider login', outsider.auth.signInWithPassword({ email: outsiderEmail, password }));
  const outsiderChannel = await join(outsider, outsiderId, outside);
  assert.equal(outsiderChannel, null, 'a coach outside the organization joined a topic');
  await change('outside');
  await sleep(1200);
  assert.equal(outside.length, 0, 'a coach outside the organization received a live signal');
  assert.equal((await checked('outsider roster', outsider.from('clients').select('id').eq('id', cid))).length, 0,
    'a coach outside the organization read the client');

  setInactive(true);
  const beforeOwnerDelete = ownSignals.length;
  const beforeTrainerDelete = trainerSignals.length;
  await checked('owner deletes workout', owner.from('workouts').delete().eq('id', wid).select('id').single());
  await eventually('owner delete signal', () => ownSignals.slice(beforeOwnerDelete).some(message =>
    message.client_id === cid && message.table === 'workouts' && message.operation === 'DELETE'));
  await sleep(1200);
  assert.equal(trainerSignals.length, beforeTrainerDelete, 'a revoked subscriber received a delete signal');
  assert.equal([...trainerSignals].filter(message => 'record' in message || 'old_record' in message).length, 0,
    'a live signal carried row content');
  assert.equal(sql(`SELECT count(*) FROM public.workouts WHERE id=${literal(wid)}`), '0');
  console.log('PASS live delivery, immediate revocation, deletion isolation, reconnection and cross-organization isolation');
} catch (error) {
  const detail = error.message.split('\n')[0].replace(/https?:\/\/[^\s]+/g, '[URL]');
  console.error(`FAIL ${phase}: ${detail}`);
  process.exitCode = 1;
} finally {
  if (server) server.kill();
  await Promise.all([
    browser?.close(),
    ...testClients.map(client => client.removeAllChannels()),
  ]);
}
