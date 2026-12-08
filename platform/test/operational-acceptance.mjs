import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyEmail, verifyMonitor, verifyReview, verifySecondTenant, verifyEncryptedBackup } from '../bin/operational-acceptance.mjs';
import { createMonitorReceiver } from '../../server/monitor/receiver.mjs';

const releaseSha = 'a'.repeat(40);
const hash = 'd'.repeat(64);
const upgrade = { releaseSha, priorSha: hash, candidateSha: hash, configSha: hash, backupSha: hash };

test('operator evidence must match the recovery point and both build artifacts', () => {
  const review = { ...upgrade, freshVolumeRestore: true, independentKeyRecovery: true, scheduledBackup: true,
    twoTenantPeakCapacity: true, monitorAlertDelivery: true, deploymentDependencies: true, rollbackDependencies: true,
    backupCalendar: '*-*-* 03:00:00 UTC' };
  verifyReview(review, upgrade);
  for (const bad of [{ backupSha: 'e'.repeat(64) }, { priorSha: 'f'.repeat(64) }, { rollbackDependencies: false }]) {
    assert.throws(() => verifyReview({ ...review, ...bad }, upgrade));
  }
});

test('email evidence refuses a sink, stale delivery and wrong link origin', () => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  const expected = { appOrigin: 'https://tenant.example.test', brand: 'Synthetic team',
    sender: 'coach@example.test', recipient: 'fixture@example.test', maxAgeHours: 12 };
  const messages = ['invite', 'recovery'].map(kind => ({ kind, delivered: true, sender: expected.sender,
    recipient: expected.recipient, subject: expected.brand, receivedAt: '2026-12-09T07:00:00Z',
    link: expected.appOrigin + '/?' + (kind === 'invite' ? 'invite' : 'reset') + '=' + 'x'.repeat(32) }));
  const receipt = { releaseSha, transport: 'verified-provider', messages };
  verifyEmail(receipt, expected, releaseSha, now);
  assert.throws(() => verifyEmail({ ...receipt, transport: 'sink' }, expected, releaseSha, now));
  assert.throws(() => verifyEmail(receipt, expected, releaseSha, now + 86400000));
  messages[0].link = messages[0].link.replace('tenant.', 'different.');
  assert.throws(() => verifyEmail(receipt, expected, releaseSha, now));
});

test('live loopback monitoring requires both working health and a private admin endpoint', async () => {
  const token = 'synthetic-admin-secret-00000000000';
  const receiver = createMonitorReceiver({ adminToken: token });
  try {
    const { url } = await receiver.listen(0, '127.0.0.1');
    await verifyMonitor(url, token);
    await assert.rejects(verifyMonitor(url, 'an-incorrect-token-00000000000'));
  } finally { await receiver.close(); }
});

test('package refuses CI and emits only the failing gate', () => {
  const target = fileURLToPath(new URL('../bin/operational-acceptance.mjs', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [target, releaseSha, '/missing/plan', hash],
    { env: { ...process.env, CI: 'true' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  error => error.status === 1 && !error.stdout && error.stderr.trim() === 'HOLD: checkout and isolation');
});

test('second tenant requires separate signers, applied revision, empty quotas and private registry', async () => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ role: 'authenticated' })).toString('base64url') + '.fixture';
  const firstId = '30000000-0000-4000-8000-000000000001';
  const secondId = '30000000-0000-4000-8000-000000000002';
  const state = { id: secondId, name: 'Second synthetic tenant', accent: '#aabbcc',
    revision: 2, applied_revision: 2, provisioning: 'applied', plan: 'standard', subscription: 'trial',
    max_clients: 20, max_coaches: 2, clients_used: 0, coaches_used: 0 };
  let shared = false, publicRegistry = false, wrongBrand = false;
  const servers = [];
  async function stack(label) {
    const server = createServer((req, res) => {
      const reply = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (req.headers.apikey !== 'sb_publishable_' + label) return reply(401, {});
      if (req.url === '/auth/v1/.well-known/jwks.json' && req.method === 'GET') {
        if (req.headers.authorization) return reply(403, {});
        return reply(200, { keys: [{ kty: 'EC', crv: 'P-256', x: shared && label === 'second' ? 'first' : label, y: 'fixture' }] });
      }
      if (label === 'second' && req.url === '/rest/v1/rpc/pf_tenant_brand' && req.method === 'POST' && !req.headers.authorization) {
        return reply(200, { id: wrongBrand ? firstId : secondId, name: state.name, accent: state.accent });
      }
      if (label === 'control' && req.url === '/rest/v1/rpc/pf_platform_snapshot' && req.method === 'POST') {
        if (publicRegistry || req.headers.authorization === 'Bearer ' + token) return reply(200, { tenants: [state] });
        return reply(401, {});
      }
      return reply(404, {});
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return 'http://127.0.0.1:' + server.address().port;
  }
  try {
    const first = { origin: await stack('first'), tenantId: firstId, publicKey: 'sb_publishable_first' };
    const spec = { origin: await stack('second'), controlOrigin: await stack('control'), tenantId: secondId,
      publicKey: 'sb_publishable_second', controlPublicKey: 'sb_publishable_control', revision: 2,
      name: state.name, accent: state.accent, plan: state.plan, subscription: state.subscription,
      maxClients: 20, maxCoaches: 2 };
    await verifySecondTenant(spec, first, token);
    await assert.rejects(verifySecondTenant({ ...spec, origin: 'https://external.example.test' }, first, token));
    await assert.rejects(verifySecondTenant({ ...spec, origin: first.origin }, first, token));
    await assert.rejects(verifySecondTenant({ ...spec, publicKey: 'sb_secret_fixture' }, first, token));
    shared = true;
    await assert.rejects(verifySecondTenant(spec, first, token), /shared signing identity/);
    shared = false;
    wrongBrand = true;
    await assert.rejects(verifySecondTenant(spec, first, token));
    wrongBrand = false;
    publicRegistry = true;
    await assert.rejects(verifySecondTenant(spec, first, token), /anonymous registry access/);
    publicRegistry = false;
    state.applied_revision = 1;
    await assert.rejects(verifySecondTenant(spec, first, token));
    state.applied_revision = 2;
    state.clients_used = 1;
    await assert.rejects(verifySecondTenant(spec, first, token));
    state.clients_used = 0;
    await verifySecondTenant(spec, first, token);
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
});

test('existing Contabo encrypted backup components are verified without repackaging', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pf-encrypted-fixture-')));
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const names = ['database.dump.age','globals.sql.age','storage.tar.age'];
  const manifest = join(dir, 'SHA256SUMS');
  const input = { format: 'contabo-age-bundle', manifest };
  try {
    for (const name of names) await writeFile(join(dir,name), 'synthetic ' + name);
    const valid = names.map(name => sha('synthetic ' + name) + '  ' + name).join('\n') + '\n';
    await writeFile(manifest, valid);
    await verifyEncryptedBackup(input, sha(valid));
    await verifyEncryptedBackup(join(dir,names[0]), sha('synthetic ' + names[0]));
    await assert.rejects(verifyEncryptedBackup(input, '0'.repeat(64)));
    await writeFile(join(dir,names[2]), 'altered');
    await assert.rejects(verifyEncryptedBackup(input, sha(valid)));
    await writeFile(join(dir,names[2]), 'synthetic ' + names[2]);
    for (const invalid of [valid.replace(names[2], names[0]), valid.replace(names[2], '../outside'), valid + '\n']) {
      await writeFile(manifest, invalid);
      await assert.rejects(verifyEncryptedBackup(input, sha(invalid)));
    }
    await writeFile(manifest, valid);
    await rm(join(dir,names[2]));
    await assert.rejects(verifyEncryptedBackup(input, sha(valid)));
    await symlink(join(dir,names[0]), join(dir,names[2]));
    await assert.rejects(verifyEncryptedBackup(input, sha(valid)));
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
});
