#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { originOf, signingIdentities } from './tenant-release.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sha = /^[a-f0-9]{64}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const run = (file, args, timeout = 15000) => execFileSync(file, args, {
  cwd: root, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

function localFile(file, privateInput = false) {
  assert(path.isAbsolute(file) && realpathSync(file) === file);
  const stat = lstatSync(file);
  assert(stat.isFile() && (!privateInput || (stat.mode & 0o077) === 0));
  return file;
}

function pinned(ref, privateInput = false) {
  assert(sha.test(ref.sha256));
  const bytes = readFileSync(localFile(ref.path, privateInput));
  assert.equal(digest(bytes), ref.sha256);
  return bytes;
}

async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(localFile(file))) hash.update(bytes);
  return hash.digest('hex');
}

// Existing Contabo offsite backups are three independently encrypted
// components. The trusted recovery receipt pins the SHA256SUMS bytes, not
// an invented consolidated archive. Preserve the single-archive format too.
export async function verifyEncryptedBackup(input, expectedSha) {
  assert(sha.test(expectedSha));
  if (typeof input === 'string') {
    assert.equal(await fileDigest(input), expectedSha);
    return;
  }
  assert(input && input.format === 'contabo-age-bundle');
  const manifest = localFile(input.manifest);
  assert.equal(path.basename(manifest), 'SHA256SUMS');
  assert(lstatSync(manifest).size > 0 && lstatSync(manifest).size <= 1024);
  const bytes = readFileSync(manifest);
  assert.equal(digest(bytes), expectedSha);
  const lines = bytes.toString('utf8').replace(/\n$/, '').split('\n');
  const expected = new Set(['database.dump.age', 'globals.sql.age', 'storage.tar.age']);
  assert.equal(lines.length, expected.size);
  for (const line of lines) {
    const match = /^([a-f0-9]{64})  ([a-z.]+)$/.exec(line);
    assert(match && expected.delete(match[2]), 'unexpected or duplicate component');
    const component = localFile(path.join(path.dirname(manifest), match[2]));
    assert(lstatSync(component).size > 0);
    assert.equal(await fileDigest(component), match[1]);
  }
  assert.equal(expected.size, 0);
}

export function verifyReview(review, upgrade) {
  for (const field of ['releaseSha', 'priorSha', 'candidateSha', 'configSha', 'backupSha']) {
    assert((field === 'releaseSha' ? /^[a-f0-9]{40}$/ : sha).test(upgrade[field]));
    assert.equal(review[field], upgrade[field]);
  }
  for (const field of ['freshVolumeRestore', 'independentKeyRecovery', 'scheduledBackup',
    'twoTenantPeakCapacity', 'monitorAlertDelivery', 'deploymentDependencies', 'rollbackDependencies']) {
    assert.equal(review[field], true);
  }
  assert(typeof review.backupCalendar === 'string' && review.backupCalendar.length > 0 &&
    /^[\w *,:./~+\-]+$/.test(review.backupCalendar) && !review.backupCalendar.startsWith('-'));
}

// Evidence is captured privately from the consented inbox. Never follow
// authentication links, send mail, or turn a local SMTP test into provider evidence.
export function verifyEmail(receipt, expected, release, now = Date.now()) {
  assert.equal(receipt.releaseSha, release);
  assert.equal(receipt.transport, 'verified-provider');
  const origin = originOf(expected.appOrigin);
  assert(typeof expected.brand === 'string' && expected.brand.trim().length > 0);
  for (const address of [expected.sender, expected.recipient]) {
    assert(typeof address === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address));
  }
  assert(Array.isArray(receipt.messages) && receipt.messages.length === 2);
  for (const kind of ['invite', 'recovery']) {
    const message = receipt.messages.find(entry => entry.kind === kind);
    assert(message?.delivered === true && message.sender === expected.sender && message.recipient === expected.recipient);
    assert(typeof message.subject === 'string' && message.subject.includes(expected.brand));
    const received = Date.parse(message.receivedAt);
    assert(Number.isFinite(received) && received <= now && now-received <= expected.maxAgeHours * 3600000);
    const link = new URL(message.link);
    assert(!link.username && !link.password && link.protocol === 'https:' && link.origin === origin);
    const tokens = link.searchParams.getAll(kind === 'invite' ? 'invite' : 'reset');
    assert(tokens.length === 1 && /^[\w-]{20,200}$/.test(tokens[0]));
  }
}

export async function verifyMonitor(value, token) {
  const url = new URL(originOf(value));
  assert(url.hostname === '127.0.0.1' && url.protocol === 'http:' && url.port);
  assert(token.length >= 24 && !/\s/.test(token));
  const get = (route, headers = {}) => fetch(new URL(route, url), { headers, redirect: 'error',
    signal: AbortSignal.timeout(5000) });
  const health = await get('/healthz');
  assert(health.ok && (await health.json()).ok === true);
  assert.equal((await get('/admin/events')).status, 401);
  const admin = await get('/admin/events', { Authorization: 'Bearer ' + token });
  assert(admin.ok && Array.isArray((await admin.json()).events));
}

// Read-only checks on the three separately prepared loopback stacks.
// Never transmit the operator credential to a tenant, or invoke apply/create/update.
function isolatedOrigin(value) {
  const url = new URL(originOf(value));
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port);
  return url.origin;
}

function publicHeaders(key) {
  if (typeof key === 'string' && /^sb_publishable_[\w-]+$/.test(key)) return { apikey: key };
  assert(typeof key === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(key));
  assert.equal(JSON.parse(Buffer.from(key.split('.')[1], 'base64url')).role, 'anon');
  return { apikey: key, Authorization: 'Bearer ' + key };
}

export async function verifySecondTenant(spec, existing, operatorToken) {
  const first = isolatedOrigin(existing.origin);
  const second = isolatedOrigin(spec.origin);
  const control = isolatedOrigin(spec.controlOrigin);
  assert.equal(new Set([first, second, control]).size, 3);
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  assert(uuid.test(existing.tenantId) && uuid.test(spec.tenantId) && existing.tenantId !== spec.tenantId);
  assert(Number.isSafeInteger(spec.revision) && spec.revision >= 1);
  assert(typeof spec.name === 'string' && spec.name.trim() && /^#[a-f0-9]{6}$/i.test(spec.accent));
  assert(typeof spec.plan === 'string' && spec.plan.length && ['trial','active'].includes(spec.subscription));
  assert(Number.isSafeInteger(spec.maxClients) && spec.maxClients > 0 &&
    Number.isSafeInteger(spec.maxCoaches) && spec.maxCoaches > 0);
  assert.equal(new Set([existing.publicKey, spec.publicKey, spec.controlPublicKey]).size, 3);
  const a = publicHeaders(existing.publicKey);
  const b = publicHeaders(spec.publicKey);
  const ctl = publicHeaders(spec.controlPublicKey);
  assert(typeof operatorToken === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(operatorToken));
  assert.equal(JSON.parse(Buffer.from(operatorToken.split('.')[1], 'base64url')).role, 'authenticated');
  const request = (origin, route, headers, rpc = false) => fetch(origin + route, {
    method: rpc ? 'POST' : 'GET', headers: { ...headers, ...(rpc ? { 'content-type': 'application/json' } : {}) },
    ...(rpc ? { body: '{}' } : {}), redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const signers = await Promise.all([[first,a],[second,b],[control,ctl]].map(async ([origin, headers]) => {
    const r = await request(origin, '/auth/v1/.well-known/jwks.json', headers);
    assert(r.ok);
    return signingIdentities(await r.json());
  }));
  for (let i = 0; i < signers.length; i++) {
    for (let j = i + 1; j < signers.length; j++) {
      assert(!signers[i].some(key => signers[j].includes(key)), 'shared signing identity');
    }
  }
  const brand = await request(second, '/rest/v1/rpc/pf_tenant_brand', b, true);
  assert(brand.ok);
  assert.deepEqual(await brand.json(), { id: spec.tenantId, name: spec.name, accent: spec.accent });
  const route = '/rest/v1/rpc/pf_platform_snapshot';
  const denied = await request(control, route, ctl, true);
  assert([401,403].includes(denied.status), 'anonymous registry access must be denied');
  const allowed = await request(control, route, { ...ctl, Authorization: 'Bearer ' + operatorToken }, true);
  assert(allowed.ok);
  const snapshot = await allowed.json();
  assert(Array.isArray(snapshot.tenants));
  const matches = snapshot.tenants.filter(t => t.id === spec.tenantId);
  assert.equal(matches.length, 1);
  const state = matches[0];
  assert.equal(state.name, spec.name);
  assert.equal(state.accent, spec.accent);
  assert.equal(state.revision, spec.revision);
  assert.equal(state.applied_revision, spec.revision);
  assert.equal(state.provisioning, 'applied');
  assert.equal(state.plan, spec.plan);
  assert.equal(state.subscription, spec.subscription);
  assert.equal(state.max_clients, spec.maxClients);
  assert.equal(state.max_coaches, spec.maxCoaches);
  assert.equal(state.clients_used, 0);
  assert.equal(state.coaches_used, 0);
}

async function main() {
  const [release, file, manifestSha] = process.argv.slice(2);
  let stage = 'checkout and isolation';
  try {
    assert(process.argv.length === 5 && /^[a-f0-9]{40}$/.test(release) && sha.test(manifestSha));
    assert(process.platform === 'linux' && process.env.CI !== 'true' && process.env.GITHUB_ACTIONS !== 'true'
      && Object.values(networkInterfaces()).flat().every(address => address.internal));
    assert.equal(run('git', ['rev-parse', 'HEAD']), release);
    assert.equal(run('git', ['status', '--porcelain', '--untracked-files=no']), '');
    const plan = JSON.parse(pinned({ path: file, sha256: manifestSha }, true));
    assert.equal(plan.releaseSha, release);

    stage = 'recovery evidence and deployment prerequisites';
    const upgrade = JSON.parse(pinned(plan.upgrade, true));
    assert.equal(upgrade.releaseSha, release);
    const review = JSON.parse(pinned(plan.review, true));
    verifyReview(review, upgrade);
    pinned({ path: upgrade.recoveryReceipt, sha256: upgrade.recoveryReceiptSha });
    pinned({ path: upgrade.schemaReceipt, sha256: upgrade.schemaReceiptSha });
    await verifyEncryptedBackup(plan.encryptedBackup, upgrade.backupSha);
    run('systemd-analyze', ['calendar', '--', review.backupCalendar]);
    console.log('PASS encrypted backup, pinned recovery evidence and backup calendar');

    stage = 'host capacity';
    assert(Array.isArray(plan.capacityBudgets) && plan.capacityBudgets.length > 0);
    for (const budget of plan.capacityBudgets) {
      pinned(budget, true);
      const result = JSON.parse(run(process.execPath, ['platform/bin/host-capacity.mjs', budget.path]));
      assert.equal(result.status, 'PASS');
    }
    console.log('PASS host capacity against reviewed budgets');

    stage = 'private monitoring';
    await verifyMonitor(plan.monitor.origin, readFileSync(localFile(plan.monitor.tokenFile, true), 'utf8').trim());
    console.log('PASS monitoring health and private administration');

    stage = 'consented email evidence';
    assert(Number.isSafeInteger(plan.email.maxAgeHours) && plan.email.maxAgeHours > 0 && plan.email.maxAgeHours <= 168);
    verifyEmail(JSON.parse(pinned(plan.email.receipt, true)), plan.email, release);
    console.log('PASS branded invite and recovery delivery evidence');

    stage = 'second tenant and control-plane acknowledgement';
    const config = JSON.parse(readFileSync(localFile(path.join(upgrade.candidate, 'tenant.json')), 'utf8'));
    assert.equal(isolatedOrigin(config.supabaseUrl), isolatedOrigin(upgrade.gateway));
    assert.equal(config.tenantId, upgrade.adoption.tenant_id);
    await verifySecondTenant(plan.secondTenant, {
      origin: upgrade.gateway, tenantId: upgrade.adoption.tenant_id, publicKey: config.supabaseKey,
    }, readFileSync(localFile(plan.secondTenant.operatorTokenFile, true), 'utf8').trim());
    console.log('PASS independent signing identities, second-tenant brand and private registry acknowledgement');

    // The clone is committed by this last step. No earlier gate can leave
    // an adopted clone. A failed post-commit smoke still means HOLD.
    stage = 'isolated upgrade and rollback rehearsal';
    const output = run(process.execPath,
      ['scripts/migration/rehearse-contabo-upgrade.mjs', release, plan.upgrade.path, plan.upgrade.sha256], 3600000);
    assert(output.split('\n').includes('PASS isolated Contabo rehearsal ' + release));
    console.log('PASS isolated populated upgrade, rollback, frontend and private Realtime');
    console.log('PASS Contabo operational acceptance ' + release);
  } catch {
    console.error('HOLD: ' + stage);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
