import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyEmail, verifyMonitor, verifyReview } from '../bin/operational-acceptance.mjs';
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
