// Synthetic encrypted archive and PostgreSQL restore. Never supplies real backup credentials.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import backup from '../backup/backup-lib.cjs';

const status = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const urls = [status.DB_URL ?? status.db_url, status.API_URL ?? status.api_url].map(x => new URL(x));
assert(process.env.PF_DISPOSABLE_STACK === 'yes' &&
  urls.every(u => ['127.0.0.1','localhost'].includes(u.hostname)), 'disposable loopback stack required');
const [db, api] = urls;
assert.equal(db.protocol, 'postgresql:');
assert.equal(api.protocol, 'http:');
const token = status.SERVICE_ROLE_KEY ?? status.SECRET_KEY;
assert(token, 'local service key required');
const admin = createClient(api.href, token, { auth: { persistSession: false, autoRefreshToken: false } });
const temp = mkdtempSync(join(tmpdir(), 'pf-synthetic-'));
const name = 'pf_restore_' + randomBytes(6).toString('hex');
const cmd = (name, args, options = {}) => execFileSync(name, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, ...options });
const query = (url, sql) => cmd('psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', url.href, '-c', sql], { encoding: 'utf8' }).trim();
const container = 'supabase_db_pf-coach-stack';
function localAdmin(database, args, options) {
  return cmd('docker', ['exec', '-i', container, 'psql', '-XAtq', '-w', '-U', 'supabase_admin', '-d', database,
    '-v', 'ON_ERROR_STOP=1', ...args], options);
}
const checksum = x => createHash('sha256').update(x).digest('hex');
const check = async request => {
  const { data, error } = await request;
  if (error) throw Error(error.code ?? error.statusCode ?? 'local Storage request failed');
  return data;
};
let created = false;
try {
  // Match the existing isolated restore procedure for provider-owned objects.
  // The host database role is not privileged to restore Auth and Storage DDL.
  const published = cmd('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n');
  assert(published.some(line => line.endsWith(':' + db.port)), 'database port does not match the disposable CI container');
  assert.equal(localAdmin('postgres', ['-c', "SELECT current_user || ':' || current_database()"], { encoding: 'utf8' }).trim(),
    'supabase_admin:postgres');
  assert(query(db, "SELECT count(*) FROM auth.users WHERE email LIKE 'phase1-%@example.test'") >= 4, 'expected synthetic accounts');
  assert.equal(query(db, "SELECT count(*) FROM auth.users WHERE email NOT LIKE 'phase1-%@example.test'"), '0');
  await check(admin.storage.createBucket(name, { public: false }));
  const payload = randomBytes(48);
  await check(admin.storage.from(name).upload('synthetic.bin', payload, { contentType: 'application/octet-stream' }));
  const bytes = Buffer.from(await (await check(admin.storage.from(name).download('synthetic.bin'))).arrayBuffer());
  writeFileSync(join(temp, 'storage.bin'), bytes, { mode: 0o600 });
  const expected = {};
  for (const table of ['auth.users','public.profiles','public.clients','public.workouts','storage.objects']) {
    expected[table] = query(db, `SELECT count(*) FROM ${table}`);
  }
  writeFileSync(join(temp, 'config.json'), JSON.stringify({ database: 'synthetic', callback: 'http://127.0.0.1:3000/', privateStorage: true,
    expected, objectSha256: checksum(bytes) }), { mode: 0o600 });
  cmd('pg_dump', ['--format=custom','--no-owner','--no-acl','--file',join(temp,'local.dump'),db.href]);
  cmd('tar', ['-cf',join(temp,'raw.tar'),'-C',temp,'local.dump','storage.bin','config.json']);
  const passphrase = randomBytes(32).toString('hex');
  await backup.encryptFile(join(temp,'raw.tar'), join(temp,'encrypted.tar'), passphrase);
  const tampered = readFileSync(join(temp,'encrypted.tar'));
  tampered[tampered.length - 1] ^= 1;
  writeFileSync(join(temp,'tampered.tar'), tampered, { mode: 0o600 });
  await assert.rejects(backup.decryptFile(join(temp,'tampered.tar'), join(temp,'tampered-plain.tar'), passphrase));
  await backup.decryptFile(join(temp,'encrypted.tar'), join(temp,'verified.tar'), passphrase);
  assert.equal(checksum(readFileSync(join(temp,'raw.tar'))), checksum(readFileSync(join(temp,'verified.tar'))));
  const recoveredConfig = JSON.parse(cmd('tar', ['-xOf',join(temp,'verified.tar'),'config.json']));
  assert.deepEqual(recoveredConfig.expected, expected);
  const recoveredBytes = cmd('tar', ['-xOf',join(temp,'verified.tar'),'storage.bin']);
  assert.equal(checksum(recoveredBytes), recoveredConfig.objectSha256);
  writeFileSync(join(temp,'restored.dump'), cmd('tar', ['-xOf',join(temp,'verified.tar'),'local.dump'], { maxBuffer: 20 * 1024 * 1024 }), { mode: 0o600 });
  query(db,`CREATE DATABASE ${name} TEMPLATE template0`);
  created = true;
  const restoreSql = join(temp, 'restore.sql');
  cmd('pg_restore', ['--no-owner', '--no-acl', '--file', restoreSql, join(temp, 'restored.dump')]);
  localAdmin(name, ['--single-transaction', '-f', '-'], { input: readFileSync(restoreSql), stdio: ['pipe', 'pipe', 'pipe'] });
  for (const [table, count] of Object.entries(expected)) {
    assert.equal(localAdmin(name, ['-c', `SELECT count(*) FROM ${table}`], { encoding: 'utf8' }).trim(), count);
  }
  const restoreBucket = name + '-recovered';
  await check(admin.storage.createBucket(restoreBucket, { public: false }));
  await check(admin.storage.from(restoreBucket).upload('synthetic.bin', recoveredBytes, { contentType: 'application/octet-stream' }));
  assert.equal(checksum(Buffer.from(await (await check(admin.storage.from(restoreBucket).download('synthetic.bin'))).arrayBuffer())), recoveredConfig.objectSha256);
  console.log('PASS synthetic encrypted archive, tamper rejection, independent database restore, Auth/Storage inventory, configuration manifest and restored Storage bytes');
} catch (error) {
  const detail = error.stderr?.toString().split('\n').find(line => /(?:ERROR|error):/.test(line)) ?? error.message.split('\n')[0];
  console.error('FAIL synthetic encrypted backup or restore:', detail.replace(/postgresql:\/\/\S+/g, '[loopback]'));
  process.exitCode = 1;
} finally {
  if (created) query(db, `DROP DATABASE ${name}`);
  rmSync(temp, { recursive: true, force: true });
}
