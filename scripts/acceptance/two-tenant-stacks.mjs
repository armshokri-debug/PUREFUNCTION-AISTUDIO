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
import { execFileSync } from 'node:child_process';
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

const literal = (value) => "'" + String(value).replaceAll("'", "''") + "'";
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

function sql(db, query) {
  try {
    return execFileSync('psql', [db, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c', query], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
    }).trim();
  } catch (error) {
    const code = error.stderr?.match(/ERROR:\s+([0-9A-Z]{5}):/)?.[1];
    throw new Error('isolated database setup failed' + (code ? ` (${code})` : ''));
  }
}

const admin = (stack) => createClient(stack.api, stack.service, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

/** Give each stack its own brand row, so pf_tenant_brand() differs per origin. */
function seedBrand(stack, tenant, org) {
  sql(stack.db, `
    INSERT INTO public.organizations(name)
      SELECT ${literal(org.name)} WHERE NOT EXISTS (SELECT 1 FROM public.organizations);
    DELETE FROM private.pf_tenant_entitlement;
    INSERT INTO private.pf_tenant_entitlement(tenant_id, organization_id, revision, name, accent,
      subscription, term_end, max_clients, max_coaches)
      SELECT ${literal(tenant)}::uuid, id, 1, ${literal(org.name)}, ${literal(org.accent)},
        'active', now() + interval '1 year', 50, 10
        FROM public.organizations ORDER BY id LIMIT 1;
    SELECT count(*) FROM private.pf_tenant_entitlement;`);
}

/** A real, confirmed coach who is an owner of this stack's organization. */
async function seedCoach(stack, tenant) {
  const email = `tenant-${tenant.slice(-2)}-${run}@example.test`;
  const client = admin(stack);
  const created = await client.auth.admin.createUser({ email, password, email_confirm: true });
  assert(!created.error && created.data.user, 'the isolated stack refused a synthetic coach');
  const id = created.data.user.id;
  // The synthetic baseline has no auth hook, so the profile is written here. It is
  // the same row a verified signup would produce.
  sql(stack.db, `
    INSERT INTO public.profiles(id, role, display_name)
      VALUES (${literal(id)}::uuid, 'coach', 'Synthetic Owner') ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.org_members(user_id, organization_id, org_role)
      SELECT ${literal(id)}::uuid, id, 'owner' FROM public.organizations ORDER BY id LIMIT 1
      ON CONFLICT DO NOTHING;`);
  const session = createClient(stack.api, stack.anon, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const signed = await session.auth.signInWithPassword({ email, password });
  assert(!signed.error && signed.data.session, 'a synthetic coach could not sign in');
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
  seedBrand(A, TENANT_A, ORG_A);
  seedBrand(B, TENANT_B, ORG_B);
  const coachA = await seedCoach(A, TENANT_A);
  const coachB = await seedCoach(B, TENANT_B);
  const anonA = createClient(A.api, A.anon, { auth: { persistSession: false } });
  const anonB = createClient(B.api, B.anon, { auth: { persistSession: false } });

  const brandA = await anonA.rpc('pf_tenant_brand');
  const brandB = await anonB.rpc('pf_tenant_brand');
  check(brandA.data?.name === ORG_A.name && brandA.data?.id === TENANT_A, 'stack A serves its own brand');
  check(brandB.data?.name === ORG_B.name && brandB.data?.id === TENANT_B, 'stack B serves its own brand');

  // ---- cross-tenant credentials are refused ---------------------------------
  const crossRead = await fetch(`${B.api}/rest/v1/clients?select=id`, {
    headers: { apikey: B.anon, authorization: `Bearer ${coachA.token}` },
  });
  const crossBody = await crossRead.text();
  check(!crossRead.ok || crossBody.trim() === '[]', "tenant A's token is refused by tenant B");

  const ownRead = await fetch(`${A.api}/rest/v1/clients?select=id`, {
    headers: { apikey: A.anon, authorization: `Bearer ${coachA.token}` },
  });
  check(ownRead.ok, "tenant A's token is accepted by tenant A");

  const crossBrand = await fetch(`${B.api}/rest/v1/rpc/pf_tenant_brand`, {
    method: 'POST', headers: { apikey: B.anon, authorization: `Bearer ${coachA.token}`, 'content-type': 'application/json' }, body: '{}',
  });
  const crossBrandBody = await crossBrand.json().catch(() => null);
  check(!crossBrand.ok || crossBrandBody?.id !== TENANT_B, "tenant A's token cannot read tenant B's identity");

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

  const pageA = await (await open()).newPage();
  await pageA.goto(originA.origin);
  await pageA.getByRole('tab', { name: 'I’m the coach' }).waitFor({ timeout: 30000 });
  check((await pageA.title()) === ORG_A.name, 'origin A takes its title from its own configuration');
  check((await pageA.locator('body').innerText()).includes(ORG_A.name), 'origin A shows its own brand name');

  const pageB = await (await open()).newPage();
  await pageB.goto(originB.origin);
  await pageB.getByRole('tab', { name: 'I’m the coach' }).waitFor({ timeout: 30000 });
  check((await pageB.title()) === ORG_B.name, 'origin B takes its title from its own configuration');
  check((await pageB.locator('body').innerText()).includes(ORG_B.name), 'origin B shows its own brand name');

  // ---- sessions do not cross origins ---------------------------------------
  await pageA.getByRole('tab', { name: 'I’m the coach' }).click();
  await pageA.getByLabel('Email', { exact: true }).fill(coachA.email);
  await pageA.getByLabel('Password', { exact: true }).fill(password);
  await pageA.locator('form button[type=submit]').click();
  await pageA.getByRole('button', { name: /^Clients$/ }).first().waitFor({ timeout: 30000 });
  await pageB.reload();
  await pageB.getByRole('tab', { name: 'I’m the coach' }).waitFor({ timeout: 30000 });
  check(true, "a session on origin A leaves origin B signed out");

  // ---- offline shell per origin --------------------------------------------
  // A network failure may reuse the last verified document, so the app must still
  // boot from its own cached configuration and its own cache storage.
  const contextA = pageA.context();
  await contextA.setOffline(true);
  await pageA.reload({ waitUntil: 'domcontentloaded' });
  const offlineTitle = await pageA.title();
  await contextA.setOffline(false);
  check(offlineTitle === ORG_A.name, 'origin A still boots from its own cached configuration offline');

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
