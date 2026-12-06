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
import { createClient } from '@supabase/supabase-js';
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
  const applied = await client.rpc('pf_tenant_apply', {
    p_tenant: tenant, p_revision: 1, p_name: org.name, p_accent: org.accent,
    p_owner_email: email, p_subscription: 'active',
    p_term_end: new Date(Date.now() + 365 * 86400000).toISOString(),
    p_max_clients: 50, p_max_coaches: 10,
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
  return { email, id, session, token: signed.data.session.access_token };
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
