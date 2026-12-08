// Two-tenant acceptance on TWO real, isolated Supabase stacks with ONE build.
//
// Proves that a single built artifact serves two organisations by reading
// tenant.json per origin, that each stack's brand is its own, that a session or
// token from one tenant is refused by the other, that a wrong tenant fails
// closed, and that the offline shell works per origin.
//
// Usage: node scripts/acceptance/two-tenant-stacks.mjs <statusA.json> <statusB.json> <dist dir>
// Everything it touches is a disposable loopback stack with synthetic accounts.
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createClient } from '@supabase/supabase-js';
import { createClientProfile } from '../../src/lib/clients.ts';
import { blankWorkout } from '../../src/lib/workouts.ts';
import { workoutResults } from '../../src/cloud/workoutResults.ts';
import { readLiveChange } from '../../src/cloud/liveSync.ts';
import { chromium } from 'playwright';

const [statusPathA, statusPathB, dist] = process.argv.slice(2);
if (!statusPathA || !statusPathB || !dist) {
  throw new Error('Usage: node scripts/acceptance/two-tenant-stacks.mjs <statusA.json> <statusB.json> <dist dir>');
}

const TENANT_A = '20000000-0000-4000-8000-00000000000a';
const TENANT_B = '20000000-0000-4000-8000-00000000000b';
const ORG_A = { name: 'Alpha Strength Club', accent: '#229966' };
const ORG_B = { name: 'Beta Barbell Club', accent: '#5522dd' };
const UNKNOWN = '20000000-0000-4000-8000-0000000000ff';
const run = randomUUID().slice(0, 8);
const password = `Tenant-local-${run}!`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readStatus(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const pick = (...keys) => keys.map((key) => raw[key]).find(Boolean);
  const api = pick('API_URL', 'api_url');
  const db = pick('DB_URL', 'db_url');
  const anon = pick('ANON_KEY', 'PUBLISHABLE_KEY', 'anon_key');
  const service = pick('SERVICE_ROLE_KEY', 'SECRET_KEY', 'service_role_key');
  for (const value of [api, db]) {
    const url = new URL(value);
    assert(['127.0.0.1', 'localhost'].includes(url.hostname), 'an isolated loopback endpoint is required');
  }
  assert(anon && service, 'the isolated stack reported no API credentials');
  return { api: new URL(api).origin, db, anon, service };
}

const A = readStatus(statusPathA);
const B = readStatus(statusPathB);
assert.notEqual(A.api, B.api, 'the two stacks must be separate services');
assert.notEqual(A.db, B.db, 'the two database endpoints must differ');
assert.notEqual(A.anon, B.anon, 'the two stacks must have independent API keys');
assert.notEqual(A.service, B.service, 'the two stacks must have independent admin keys');

// Check signing algorithm and identity before provisioning. Never print keys.
function jwtHeader(token) {
  return JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
}
function jwtRole(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).role;
}
for (const [label, stack] of [['A', A], ['B', B]]) {
  const anonHeader = jwtHeader(stack.anon), adminHeader = jwtHeader(stack.service);
  assert(anonHeader.alg === 'ES256' && adminHeader.alg === 'ES256' &&
    anonHeader.kid && anonHeader.kid === adminHeader.kid, 'stack ' + label + ': API keys must use its configured ES256 signer');
  assert(jwtRole(stack.anon) === 'anon' && jwtRole(stack.service) === 'service_role', 'stack ' + label + ': API key role mismatch');
}
assert(jwtHeader(A.anon).kid !== jwtHeader(B.anon).kid, 'API signing identities must differ');
console.log('PASS independent ES256 API signing identities and expected roles');


const admin = (stack) => createClient(stack.api, stack.service, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

/** Provision via the real tenant RPC and exercise native GoTrue Auth. */
async function provisionCoach(stack, tenant, org) {
  const email = `tenant-${tenant.slice(-2)}-${run}@example.test`;
  const client = admin(stack);
  const termEnd = new Date(Date.now() + 365 * 86400000).toISOString();
  const applied = await client.rpc('pf_tenant_apply', {
    p_tenant: tenant, p_revision: 1, p_name: org.name, p_accent: org.accent,
    p_owner_email: email, p_subscription: 'active', p_term_end: termEnd,
    p_max_clients: 1, p_max_coaches: 1,
  });
  // Log only a safe code/status, never credentials, tokens, SQL or row data.
  if (applied.error) {
    const code = String(applied.error.code ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    throw new Error('tenant provisioning RPC failed: HTTP ' + applied.status + ', code ' + code);
  }
  assert.equal(applied.data?.id, tenant, 'tenant provisioning returned an unexpected tenant identity');
  const role = await client.rpc('signup_role', { p_email: email });
  assert(!role.error && role.data === 'coach', 'provisioned owner not admitted by signup role');
  const refused = await client.rpc('signup_role', { p_email: 'unknown@example.test' });
  assert(!refused.error && refused.data === null, 'unlisted email passed signup role');
  const session = createClient(stack.api, stack.anon, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  // Real GoTrue invitation and OTP verification, no direct profile writes.
  // Synthetic core hook only; this does not qualify Production email delivery.
  const invite = await client.auth.admin.generateLink({ type: 'invite', email });
  assert(!invite.error && invite.data.properties?.hashed_token, 'GoTrue invitation generation failed');
  const verified = await session.auth.verifyOtp({ type: 'invite', token_hash: invite.data.properties.hashed_token });
  assert(!verified.error && verified.data.session && verified.data.user, 'GoTrue invitation verification failed');
  const id = verified.data.user.id;
  const setPassword = await session.auth.updateUser({ password });
  assert(!setPassword.error, 'invite password update failed');
  await session.auth.signOut();
  const recovery = await client.auth.admin.generateLink({ type: 'recovery', email });
  assert(!recovery.error && recovery.data.properties?.hashed_token, 'GoTrue recovery generation failed');
  const recovered = await session.auth.verifyOtp({ type: 'recovery', token_hash: recovery.data.properties.hashed_token });
  assert(!recovered.error && recovered.data.session, 'GoTrue recovery verification failed');
  const changed = await session.auth.updateUser({ password: password + 'R' });
  assert(!changed.error, 'recovery password update failed');
  await session.auth.signOut();
  const old = await session.auth.signInWithPassword({ email, password });
  assert(old.error, 'old password was accepted after recovery');
  const signed = await session.auth.signInWithPassword({ email, password: password + 'R' });
  assert(!signed.error && signed.data.session, 'recovered coach could not sign in');
  const profile = await session.from('profiles').select('id,role').eq('id',id).single();
  assert(!profile.error && profile.data?.role === 'coach', 'native auth hook did not provision coach');
  const membership = await session.from('org_members').select('org_role').eq('user_id',id).single();
  assert(!membership.error && membership.data?.org_role === 'owner', 'tenant trigger did not create owner membership');
  console.log('PASS provisioning, signup admission, native invite, recovery, coach and owner membership');
  return { email, id, session, token: signed.data.session.access_token, termEnd };
}


async function provisionClient(stack, coach, tenant) {
  const suffix = tenant.slice(-2);
  const email = 'client-' + suffix + '-' + run + '@example.test';
  const id = 'pf-client-' + suffix + '-' + run;
  const profile = { ...createClientProfile({ name: 'Synthetic athlete ' + suffix, email, phaseNumber: 1, phaseName: 'Reposition' }), id };
  const { workouts: _workouts, ...data } = profile;
  const authState = await coach.session.auth.getSession();
  assert(authState.data.session?.user?.id === coach.id, 'coach API client lost its authenticated identity');
  const authContext = await coach.session.rpc('pf_test_auth_context');
  assert(!authContext.error && authContext.data.uid === coach.id && authContext.data.role === 'coach' &&
    authContext.data.basic_is_coach === true && authContext.data.email_confirmed === true,
    'JWT authorization context mismatch: ' + JSON.stringify(authContext.data ?? authContext.error));
  const coachProfile = await coach.session.from('profiles').select('role').eq('id', coach.id).single();
  assert(!coachProfile.error && coachProfile.data.role === 'coach', 'coach profile is not visible as a coach');
  const membership = await coach.session.from('org_members').select('organization_id,org_role').eq('user_id', coach.id).single();
  assert(!membership.error && membership.data.org_role === 'owner', 'coach owner membership is missing');
  const inserted = await coach.session.from('clients').insert({ id, email, data });
  assert(!inserted.error, 'coach INSERT was denied: ' +
    (inserted.error?.code ?? 'unknown') + ': ' + String(inserted.error?.message ?? '').slice(0, 180));
  const serviceRow = await admin(stack).from('clients').select('id,organization_id,coach_id').eq('id', id).single();
  assert(!serviceRow.error && serviceRow.data, 'service role cannot verify the inserted synthetic client');
  const access = await coach.session.rpc('pf_test_client_access', { p_client_id: id });
  assert(!access.error, 'client access probe failed: ' + (access.error?.code ?? 'unknown'));
  assert(access.data.can_manage === true && access.data.can_read === true,
    'coach client visibility predicate failed: ' + JSON.stringify(access.data));
  assert(serviceRow.data.organization_id === membership.data.organization_id && serviceRow.data.coach_id === coach.id,
    'database owner triggers did not assign the client to the authenticated coach organization');
  const coachRead = await coach.session.from('clients').select('id,organization_id,coach_id').eq('id', id).single();
  assert(!coachRead.error && coachRead.data, 'coach SELECT is denied after successful client INSERT: ' + JSON.stringify(access.data));
  const service = admin(stack);
  const invitation = await service.auth.admin.generateLink({ type: 'invite', email });
  assert(!invitation.error && invitation.data.properties?.hashed_token, 'client GoTrue invitation generation failed');
  const actor = createClient(stack.api, stack.anon, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
  const verified = await actor.auth.verifyOtp({ type: 'invite', token_hash: invitation.data.properties.hashed_token });
  assert(!verified.error && verified.data.session && verified.data.user, 'client GoTrue invitation verification failed');
  const changed = await actor.auth.updateUser({ password: password + 'C' });
  assert(!changed.error, 'client invitation password setup failed');
  const clientProfile = await actor.from('profiles').select('id,role,client_id').eq('id', verified.data.user.id).single();
  assert(!clientProfile.error && clientProfile.data.role === 'client' && clientProfile.data.client_id === id,
    'native Auth hook did not create the scoped client profile');
  const own = await actor.from('clients').select('id,organization_id').eq('id', id).single();
  assert(!own.error && own.data.organization_id === serviceRow.data.organization_id, 'client cannot read its own organization record');
  console.log('PASS ' + suffix + ': real coach-created client, organization assignment and native client invite');
  return { id, email, actor, organizationId: serviceRow.data.organization_id };
}

async function insertSyntheticClient(coach, tenant, suffix) {
  const email = 'capacity-' + tenant.slice(-2) + '-' + suffix + '-' + run + '@example.test';
  const id = 'pf-cap-' + tenant.slice(-2) + '-' + suffix + '-' + run;
  const profile = { ...createClientProfile({ name: 'Capacity ' + suffix, email, phaseNumber: 1, phaseName: 'Reposition' }), id };
  const { workouts: _workouts, ...data } = profile;
  const result = await coach.session.from('clients').insert({ id, email, data });
  return { ...result, data: result.error ? null : { id } };
}

async function verifyTenantCapacity(stack, coach, tenant, org) {
  const service = admin(stack);
  const blockedClient = await insertSyntheticClient(coach, tenant, 'active-limit');
  assert.equal(blockedClient.error?.code, 'PT402', 'active client quota was not enforced');
  const extraEmail = 'coach-cap-' + tenant.slice(-2) + '-' + run + '@example.test';
  const extraUser = await service.auth.admin.createUser({ email: extraEmail, password: password + 'Q', email_confirm: true });
  assert(!extraUser.error && extraUser.data.user, 'synthetic capacity identity could not be created');
  const blockedCoach = await service.from('profiles').insert({ id: extraUser.data.user.id, role: 'coach', display_name: 'Over capacity' });
  assert.equal(blockedCoach.error?.code, 'PT402', 'active coach quota was not enforced');
  await service.auth.admin.deleteUser(extraUser.data.user.id);

  const update = async (revision, subscription, maxClients, maxCoaches) => {
    const result = await service.rpc('pf_tenant_apply', {
      p_tenant: tenant, p_revision: revision, p_name: org.name, p_accent: org.accent,
      p_owner_email: coach.email, p_subscription: subscription, p_term_end: coach.termEnd,
      p_max_clients: maxClients, p_max_coaches: maxCoaches
    });
    assert(!result.error, 'tenant revision ' + revision + ' failed: ' + (result.error?.code ?? 'unknown'));
    return result.data;
  };
  const pastDue = await update(2, 'past_due', 2, 2);
  assert.equal(pastDue.clients_used, 1, 'past-due update corrupted existing client usage');
  const blockedPastDue = await insertSyntheticClient(coach, tenant, 'past-due');
  assert.equal(blockedPastDue.error?.code, 'PT402', 'past-due subscription allowed new capacity');
  const active = await update(3, 'active', 2, 2);
  assert.equal(active.clients_used, 1, 'reactivation changed existing client usage');
  const added = await insertSyntheticClient(coach, tenant, 'reactivated');
  assert(!added.error, 'reactivated subscription did not permit available capacity');
  const deleted = await coach.session.from('clients').delete().eq('id', added.data.id).select('id').single();
  assert(!deleted.error && deleted.data.id === added.data.id, 'synthetic capacity cleanup failed');
  const receipt = await update(3, 'active', 2, 2);
  assert.equal(receipt.clients_used, 1, 'client usage counter did not decrement after deletion');
  assert.equal(receipt.coaches_used, 1, 'coach usage counter changed after rejected provisioning');
  console.log('PASS ' + tenant.slice(-2) + ': client/coach quota, past-due denial, reactivation and usage accounting');
}

// These probes are limited to the disposable loopback databases validated by
// readStatus. Report counts and payload shape only, never connection strings,
// tokens, identifiers or actual row contents.
function localRealtimeSql(stack, sql) {
  return execFileSync('psql', [stack.db, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const sqlLiteral = value => "'" + String(value).replaceAll("'", "''") + "'";
function broadcastDiagnostics(stack, userId, clientId) {
  try {
    const topic = sqlLiteral('user:' + userId);
    const cid = sqlLiteral(clientId);
    const result = localRealtimeSql(stack, `SELECT jsonb_build_object(
      'wal_level', current_setting('wal_level'),
      'broadcast_publication_tables', (SELECT count(*) FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime_messages_publication' AND schemaname = 'realtime'),
      'active_broadcast_slots', (SELECT count(*) FROM pg_replication_slots
        WHERE slot_type = 'logical' AND active AND slot_name LIKE 'supabase_realtime_messages_replication_slot%'),
      'workout_trigger_enabled', (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.workouts'::regclass
        AND tgname = 'workouts_live' AND tgenabled IN ('O','A')),
      'matching_private_updates', (SELECT count(*) FROM realtime.messages
        WHERE topic = ${topic} AND event = 'change' AND private
          AND payload->>'table' = 'workouts' AND payload->>'operation' = 'UPDATE'
          AND payload->>'client_id' = ${cid})
    )`);
    console.error('Private Realtime database diagnostics:', result);
  } catch {
    console.error('Private Realtime database diagnostics unavailable');
  }
}

async function verifyTenantWorkout(stack, coach, client, tenant) {
  const suffix = tenant.slice(-2);
  const id = 'pf-workout-' + suffix + '-' + run;
  const date = '2026-12-28';
  const workout = {
    ...blankWorkout(date), id, title: 'Tenant acceptance workout',
    blocks: [{
      id: 'pf-block-' + suffix + '-' + run, exerciseId: 'synthetic-hold', name: 'Synthetic hold',
      sets: 1, reps: '8', loadKg: 0, restSec: 30, notes: '',
      loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false }]
    }]
  };
  const create = await coach.session.rpc('save_coach_workout_batch', {
    p_changes: [{ id, client_id: client.id, date, data: workout, expected_version: null }]
  });
  assert(!create.error, 'tenant coach could not save a workout: ' + (create.error?.code ?? 'unknown'));
  const initial = await client.actor.from('workouts').select('data,updated_at').eq('id', id).single();
  assert(!initial.error && initial.data.data.title === workout.title, 'tenant client cannot read the assigned workout');
  const session = await client.actor.auth.getSession();
  assert(session.data.session?.access_token, 'client session missing for Realtime');
  await client.actor.realtime.setAuth(session.data.session.access_token);
  const userId = session.data.session.user.id;
  let received = null;
  let unexpectedPayload = false;
  let broadcastCount = 0;
  let invalidPayloadCount = 0;
  // Commercial authorization deliberately removes client-owned tables from
  // the public change stream. Match the application's private, identifier-only
  // broadcast contract and re-read the workout through the client's RLS.
  const channel = client.actor.channel('user:' + userId, { config: { private: true } })
    .on('broadcast', { event: 'change' }, message => {
      broadcastCount++;
      const change = readLiveChange(message?.payload);
      if (!change) { unexpectedPayload = true; invalidPayloadCount++; return; }
      if (change.table === 'workouts' && change.operation === 'UPDATE' && change.clientId === client.id) {
        received = change;
      }
    });
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('tenant Realtime subscription timed out')), 10000);
      channel.subscribe(state => {
        if (state === 'SUBSCRIBED') { clearTimeout(timeout); resolve(); }
        else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(state)) {
          clearTimeout(timeout); reject(Error('tenant Realtime subscription ' + state));
        }
      });
    });
    // A channel join acknowledges authorization, not necessarily the readiness
    // of the database-to-WebSocket logical replication consumer. Establish
    // that readiness before the one real workout update; never replay a write
    // to hide a dropped event.
    let replicationReady = false;
    try {
      for (let i = 0; i < 40; i++) {
        replicationReady = localRealtimeSql(stack, "SELECT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_type='logical' AND active AND slot_name LIKE 'supabase_realtime_messages_replication_slot%')") === 't';
        if (replicationReady) break;
        await sleep(250);
      }
    } catch {
      throw Error('Could not inspect the isolated broadcast replication consumer');
    }
    assert(replicationReady, 'private broadcast replication consumer did not become active');
    const revised = { ...initial.data.data, title: 'Coach update over tenant Realtime' };
    const update = await coach.session.rpc('save_coach_workout_batch', {
      p_changes: [{ id, client_id: client.id, date, data: revised, expected_version: initial.data.updated_at }]
    });
    assert(!update.error, 'tenant coach update failed: ' + (update.error?.code ?? 'unknown'));
    for (let i = 0; i < 100 && !received; i++) await sleep(100);
    assert(received, 'assigned client did not receive its private workout change signal');
    assert(!unexpectedPayload, 'private broadcast carried an invalid payload or row content');
    const latest = await client.actor.from('workouts').select('data,updated_at').eq('id', id).single();
    assert(!latest.error && latest.data?.data?.title === revised.title &&
      latest.data.updated_at !== initial.data.updated_at,
      'client could not re-read the exact persisted coach revision through RLS');
    const completed = {
      ...latest.data.data, status: 'completed', completedAt: new Date().toISOString(),
      blocks: latest.data.data.blocks.map(block => ({
        ...block, rpe: 7,
        loggedSets: block.loggedSets.map(set => ({ ...set, kg: 10, reps: 8, completed: true, durationSec: 45 }))
      }))
    };
    const result = await client.actor.rpc('save_workout_results_secure', {
      p_workout_id: id, p_client_id: client.id, p_expected_version: latest.data.updated_at,
      p_results: workoutResults(completed)
    });
    assert(!result.error, 'tenant client result logging failed: ' + (result.error?.code ?? 'unknown'));
    const saved = await coach.session.from('workouts').select('data').eq('id', id).single();
    assert(!saved.error && saved.data.data.status === 'completed' &&
      saved.data.data.blocks[0].loggedSets[0].durationSec === 45,
      'coach could not read the client completed timed result');
    console.log('PASS ' + suffix + ': tenant-scoped coach workout, private Realtime and client result logging');
  } catch (error) {
    console.error('Private Realtime WebSocket diagnostics:', JSON.stringify({ broadcastCount, invalidPayloadCount }));
    broadcastDiagnostics(stack, userId, client.id);
    throw error;
  } finally {
    await client.actor.removeChannel(channel);
  }
}

// Restore the reviewed Storage expressions already used by the private Phase 1
// archive acceptance. The app-only schema dump excludes storage.objects.
// Previous five-workflow green checkpoint: b75c01a0a43a35e4e1b330091d3a74da259b6862.
// These are synthetic policy fixtures, not evidence of actual Contabo policies.
async function verifyTenantStorage(stackA, stackB, coachA, coachB, clientA, clientB) {
  const policies = readFileSync('supabase/qa/phase1/baseline_fixture.sql', 'utf8')
    .split(/\r?\n/).filter(line => /^CREATE POLICY /.test(line) && line.includes(' ON storage.objects '));
  assert.equal(policies.length, 10, 'review the Storage fixture before changing its coverage');
  const buckets = ['client-videos', 'inbody-printouts', 'message-media'];
  const pairs = [
    [stackA, coachA, clientA, coachB, clientB, 'A'],
    [stackB, coachB, clientB, coachA, clientA, 'B']
  ];
  for (const [stack, coach, client, foreignCoach, foreignClient, label] of pairs) {
    localRealtimeSql(stack, policies.join('\n'));
    const foreignSession = await foreignClient.actor.auth.getSession();
    assert(foreignSession.data.session?.access_token, 'foreign client session missing');
    const actorWithToken = token => createClient(stack.api, stack.anon, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: 'Bearer ' + token } }
    });
    const outsiders = [actorWithToken(foreignCoach.token), actorWithToken(foreignSession.data.session.access_token),
      createClient(stack.api, stack.anon, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })];
    const positiveControl = actorWithToken(coach.token);
    for (const bucket of buckets) {
      const created = await admin(stack).storage.createBucket(bucket, { public: false });
      assert(!created.error, label + ': private bucket creation failed: ' + bucket);
      const name = client.id + '/acceptance.txt';
      const content = 'synthetic tenant ' + label + ' ' + bucket;
      const body = new TextEncoder().encode(content);
      const uploaded = await coach.session.storage.from(bucket).upload(name, body, { contentType: 'text/plain' });
      assert(!uploaded.error, label + ': assigned coach upload failed: ' + bucket);
      for (const actor of [coach.session, client.actor, positiveControl]) {
        const downloaded = await actor.storage.from(bucket).download(name);
        assert(!downloaded.error && await downloaded.data.text() === content, label + ': authorized download mismatch: ' + bucket);
        const signed = await actor.storage.from(bucket).createSignedUrl(name, 10);
        assert(!signed.error && signed.data?.signedUrl, label + ': authorized signing failed: ' + bucket);
        const url = new URL(signed.data.signedUrl);
        assert.equal(url.origin, stack.api, 'signed URL escaped isolated origin');
        const response = await fetch(url, { redirect: 'error', cache: 'no-store' });
        assert(response.ok && await response.text() === content, label + ': signed download mismatch: ' + bucket);
      }
      for (const [index, outsider] of outsiders.entries()) {
        const remote = outsider.storage.from(bucket);
        assert((await remote.download(name)).error, label + ': outsider could read known object: ' + bucket);
        assert((await remote.createSignedUrl(name, 10)).error, label + ': outsider could sign known object: ' + bucket);
        const denied = await remote.upload(client.id + '/denied-' + index + '.txt', body, { contentType: 'text/plain' });
        assert(denied.error, label + ': outsider could write to private folder: ' + bucket);
      }
      const wrongFolder = await coach.session.storage.from(bucket).upload(foreignClient.id + '/denied.txt', body, { contentType: 'text/plain' });
      assert(wrongFolder.error, label + ': local coach could write to a foreign client folder: ' + bucket);
      const direct = await fetch(stack.api + '/storage/v1/object/public/' + bucket + '/' + name, { redirect: 'error' });
      assert(!direct.ok, label + ': private object available via public URL: ' + bucket);
      console.log('PASS ' + label + ': ' + bucket + ' authorized bytes and signing; foreign and anonymous access denied');
    }
  }
}

/** One server per origin: the built app, plus that origin's own tenant.json. */
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2',
};
function serve(config) {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname === '/tenant.json') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return response.end(JSON.stringify(config));
      }
      let file = path.join(dist, decodeURIComponent(url.pathname));
      if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) {
        file = path.join(dist, 'index.html');
      }
      response.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      response.end(readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

const tenantDoc = (stack, tenant, org, useBaselineMark = false) => ({
  mode: 'cloud', supabaseUrl: stack.api, supabaseKey: stack.anon,
  tenantId: tenant, useBaselineMark, name: org.name, accent: org.accent,
});

let failures = 0;
const check = (condition, label) => {
  console.log((condition ? 'PASS ' : 'FAIL ') + label);
  if (!condition) failures += 1;
};

const servers = [];
let browser;
try {
  // ---- each stack carries its own identity -----------------------------------
  const coachA = await provisionCoach(A, TENANT_A, ORG_A);
  const coachB = await provisionCoach(B, TENANT_B, ORG_B);
  const clientA = await provisionClient(A, coachA, TENANT_A);
  const clientB = await provisionClient(B, coachB, TENANT_B);
  await verifyTenantCapacity(A, coachA, TENANT_A, ORG_A);
  await verifyTenantCapacity(B, coachB, TENANT_B, ORG_B);
  await verifyTenantWorkout(A, coachA, clientA, TENANT_A);
  await verifyTenantWorkout(B, coachB, clientB, TENANT_B);
  await verifyTenantStorage(A, B, coachA, coachB, clientA, clientB);
  const anonA = createClient(A.api, A.anon, { auth: { persistSession: false } });
  const anonB = createClient(B.api, B.anon, { auth: { persistSession: false } });

  const brandA = await anonA.rpc('pf_tenant_brand');
  const brandB = await anonB.rpc('pf_tenant_brand');
  check(brandA.data?.name === ORG_A.name && brandA.data?.id === TENANT_A, 'stack A serves its own brand');
  check(brandB.data?.name === ORG_B.name && brandB.data?.id === TENANT_B, 'stack B serves its own brand');

  // ---- cross-tenant credentials are refused ---------------------------------
  // Assert actual GoTrue access-token signing identity, not merely API-key inequality.
  const ha = jwtHeader(coachA.token), hb = jwtHeader(coachB.token);
  assert(ha.alg === "ES256" && hb.alg === "ES256" && ha.kid && hb.kid && ha.kid !== hb.kid, "independent GoTrue ES256 signing keys are required");
  assert(ha.kid === jwtHeader(A.anon).kid && hb.kid === jwtHeader(B.anon).kid, 'GoTrue and API credentials must agree on each stack signer');
  console.log("PASS independent GoTrue signing key identities");
  const crossRead = await fetch(`${B.api}/rest/v1/clients?select=id`, {
    headers: { apikey: B.anon, authorization: `Bearer ${coachA.token}` },
  });
  check([401, 403].includes(crossRead.status), "tenant A's token is rejected by tenant B, not merely filtered to zero rows");
  const clientSessionA = await clientA.actor.auth.getSession();
  const crossClientRead = await fetch(B.api + '/rest/v1/clients?select=id', {
    headers: { apikey: B.anon, authorization: 'Bearer ' + clientSessionA.data.session.access_token },
  });
  check([401, 403].includes(crossClientRead.status), "tenant B rejects tenant A's client token");

  const ownRead = await fetch(`${A.api}/rest/v1/clients?select=id`, {
    headers: { apikey: A.anon, authorization: `Bearer ${coachA.token}` },
  });
  check(ownRead.ok, "tenant A's token is accepted by tenant A");

  const crossBrand = await fetch(`${B.api}/rest/v1/rpc/pf_tenant_brand`, {
    method: 'POST', headers: { apikey: B.anon, authorization: `Bearer ${coachA.token}`, 'content-type': 'application/json' }, body: '{}',
  });
  check([401, 403].includes(crossBrand.status), "tenant B rejects tenant A's invalid bearer even on a public branding RPC");

  const reverseRead = await fetch(`${A.api}/rest/v1/clients?select=id`, {
    headers: { apikey: A.anon, authorization: `Bearer ${coachB.token}` },
  });
  check([401, 403].includes(reverseRead.status), "tenant B's token is rejected by tenant A");
  const ownB = await fetch(`${B.api}/rest/v1/clients?select=id`, {
    headers: { apikey: B.anon, authorization: `Bearer ${coachB.token}` },
  });
  check(ownB.ok, "tenant B's token is accepted by tenant B");

  // ---- one build, three origins --------------------------------------------
  const originA = await serve(tenantDoc(A, TENANT_A, ORG_A));
  const originB = await serve(tenantDoc(B, TENANT_B, ORG_B));
  const originWrong = await serve(tenantDoc(A, UNKNOWN, ORG_A));
  servers.push(originA, originB, originWrong);

  browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}
  );
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'allow' });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const allowed = [A.api, B.api].includes(url.origin) || url.origin.startsWith('http://127.0.0.1:');
      return allowed ? route.continue() : route.abort();
    });
    return context;
  };

  const sharedContext = await open();
  const pageA = await sharedContext.newPage();
  await pageA.goto(originA.origin);
  await pageA.getByRole('tab', { name: 'I’m the coach' }).waitFor({ timeout: 30000 });
  check((await pageA.title()) === ORG_A.name, 'origin A takes its title from its own configuration');
  check((await pageA.locator('body').innerText()).includes(ORG_A.name), 'origin A shows its own brand name');

  const pageB = await sharedContext.newPage();
  await pageB.goto(originB.origin);
  await pageB.getByRole('tab', { name: 'I’m the coach' }).waitFor({ timeout: 30000 });
  check((await pageB.title()) === ORG_B.name, 'origin B takes its title from its own configuration');
  check((await pageB.locator('body').innerText()).includes(ORG_B.name), 'origin B shows its own brand name');

  // ---- sessions do not cross origins ---------------------------------------
  await pageA.getByRole('tab', { name: 'I’m the coach' }).click();
  await pageA.getByLabel('Email', { exact: true }).fill(coachA.email);
  await pageA.getByLabel('Password', { exact: true }).fill(password + 'R');
  await pageA.locator('form button[type=submit]').click();
  await pageA.getByRole('button', { name: /^Clients$/ }).first().waitFor({ timeout: 30000 });
  await pageB.reload();
  await pageB.getByRole('tab', { name: 'I’m the coach' }).waitFor({ timeout: 30000 });
  check(true, "a session on origin A leaves origin B signed out");

  // ---- offline shell per origin --------------------------------------------
  // A network failure may reuse the last verified document, so the app must still
  // boot from its own cached configuration and its own cache storage.
  const contextA = pageA.context();
  await pageA.waitForFunction(() => Boolean(navigator.serviceWorker.controller), { timeout: 30000 });
  await pageA.reload();
  await pageA.getByRole('button', { name: /^Clients$/ }).first().waitFor({ timeout: 30000 });
  await contextA.setOffline(true);
  try {
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.waitForFunction(() => {
      const root = document.getElementById('root');
      return Boolean(root?.textContent?.trim()) &&
        !root.textContent.includes('This workspace is unavailable.') &&
        !root.textContent.includes('The workspace could not load');
    }, { timeout: 30000 });
    check((await pageA.title()) === ORG_A.name, 'origin A renders its own offline shell, not just a cached title');
  } finally { await contextA.setOffline(false); }

  // ---- a wrong tenant fails closed -----------------------------------------
  const pageWrong = await (await open()).newPage();
  await pageWrong.goto(originWrong.origin);
  const unavailable = await pageWrong
    .getByText('This workspace is unavailable.', { exact: true })
    .waitFor({ timeout: 25000 })
    .then(() => true, () => false);
  check(unavailable, 'a configuration whose tenant does not match the database fails closed');

  await sleep(200);
  console.log(failures === 0
    ? 'PASS two real isolated stacks, one artifact, per-origin configuration'
    : `${failures} two-tenant check(s) failed`);
} finally {
  if (browser) await browser.close();
  for (const entry of servers) await new Promise((resolve) => entry.server.close(resolve));
}
if (failures > 0) process.exitCode = 1;
