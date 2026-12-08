#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { originOf } from './tenant-release.mjs';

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
    const archiveHash = createHash('sha256');
    for await (const bytes of createReadStream(localFile(plan.encryptedBackup))) archiveHash.update(bytes);
    assert.equal(archiveHash.digest('hex'), upgrade.backupSha);
    run('systemd-analyze', ['calendar', '--', review.backupCalendar]);
    console.log('PASS encrypted archive, pinned recovery evidence and backup calendar');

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
