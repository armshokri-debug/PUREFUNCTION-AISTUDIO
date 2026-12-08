#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [release, manifestFile, manifestSha] = process.argv.slice(2);
const sha = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const childEnv = { PATH: process.env.PATH, LC_ALL: 'C', PGOPTIONS: '-c statement_timeout=120000' };
const command = (file, args) => execFileSync(file, args, {
  cwd: root, env: childEnv, timeout: 135000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const identifier = value => '"' + value.replaceAll('"', '""') + '"';
const ordinaryPath = value => {
  assert(path.isAbsolute(value) && realpathSync(value) === value, 'canonical local path required');
  return value;
};

// Fingerprint all regular files and directory modes, including empty folders.
// The operator supplies the actual recovered Storage root and config paths.
async function treeDigest(top) {
  const h = createHash('sha256');
  async function visit(file, relative) {
    const stat = lstatSync(file);
    assert(stat.isFile() || stat.isDirectory(), 'only regular files and directories are supported');
    const mode = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      h.update(JSON.stringify([relative, 'dir', mode]) + '\n');
      for (const name of readdirSync(file).sort()) await visit(path.join(file, name), relative + '/' + name);
    } else {
      const content = createHash('sha256');
      for await (const chunk of createReadStream(file)) content.update(chunk);
      h.update(JSON.stringify([relative, 'file', mode, content.digest('hex')]) + '\n');
    }
  }
  await visit(ordinaryPath(top), '.');
  return h.digest('hex');
}

if (release === '--digest-tree' && process.argv.length === 4) {
  try { console.log(await treeDigest(manifestFile)); }
  catch { console.error('HOLD: invalid fingerprint source'); process.exitCode = 1; }
  process.exit(process.exitCode ?? 0);
}

function localApi(value) {
  const url = new URL(value);
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
    url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash);
  return url.origin;
}

async function browserCheck(browser, dir, gateway, expectedBrand) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
  const server = http.createServer((req, res) => {
    try {
      const requested = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      const target = realpathSync(path.resolve(dir, '.' + (requested === '/' ? '/index.html' : requested)));
      if (!target.startsWith(dir + path.sep) || !lstatSync(target).isFile()) throw Error('invalid asset');
      res.setHeader('Content-Type', types[path.extname(target)] || 'application/octet-stream');
      createReadStream(target).on('error', () => res.destroy()).pipe(res);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    let offOrigin = false;
    let pageError = false;
    await context.route('**/*', route => {
      const target = new URL(route.request().url());
      const allowed = target.origin === origin || target.origin === gateway;
      // The existing shell includes an optional Google Fonts stylesheet.
      const font = (target.origin === 'https://fonts.googleapis.com' && route.request().resourceType() === 'stylesheet') ||
        (target.origin === 'https://fonts.gstatic.com' && route.request().resourceType() === 'font');
      if (!allowed && !font) offOrigin = true;
      return allowed ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', () => { pageError = true; });
    const response = await page.goto(origin, { timeout: 15000 });
    assert(response?.ok());
    await page.getByRole('tab', { name: /the coach/i }).waitFor({ timeout: 15000 });
    if (expectedBrand) assert.equal(await page.title(), expectedBrand);
    assert(!pageError && !offOrigin, 'frontend did not stay within the recovered environment');
  } finally {
    await context.close();
    await new Promise(resolve => server.close(resolve));
  }
}

let stage = 'isolation and release pin';
let browser;
let observer;
let committed = false;
try {
  assert(process.argv.length === 5 && /^[a-f0-9]{40}$/.test(release) && sha.test(manifestSha));
  assert(process.platform === 'linux' && process.env.CI !== 'true' && process.env.GITHUB_ACTIONS !== 'true' &&
    Object.values(networkInterfaces()).flat().every(address => address.internal),
  'dedicated Linux network namespace with loopback only required');
  assert.equal(command('git', ['rev-parse', 'HEAD']), release);
  assert.equal(command('git', ['status', '--porcelain', '--untracked-files=no']), '');
  const bytes = readFileSync(ordinaryPath(manifestFile));
  assert.equal(digest(bytes), manifestSha);
  const spec = JSON.parse(bytes);
  assert(spec.releaseSha === release && spec.source === 'contabo-recovery' && uuid.test(spec.cloneId));
  for (const key of ['backupSha', 'recoveryReceiptSha', 'schemaReceiptSha', 'priorSha', 'candidateSha', 'configSha']) {
    assert(sha.test(spec[key]), 'invalid private evidence digest');
  }
  const recoveryReceipt = readFileSync(ordinaryPath(spec.recoveryReceipt), 'utf8');
  assert.equal(digest(recoveryReceipt), spec.recoveryReceiptSha);
  assert(recoveryReceipt.includes(spec.backupSha), 'recovery receipt must bind the encrypted backup');
  assert.equal(digest(readFileSync(ordinaryPath(spec.schemaReceipt))), spec.schemaReceiptSha);
  assert.equal(await treeDigest(spec.prior), spec.priorSha);
  assert.equal(await treeDigest(spec.candidate), spec.candidateSha);
  assert.equal(await treeDigest(spec.config), spec.configSha);
  const gateway = localApi(spec.gateway);
  assert(/^[a-z_][a-z_0-9]*$/.test(spec.dbName) && /^[a-z_][a-z_0-9]*$/.test(spec.dbRole)
    && /^\d{1,5}$/.test(String(spec.dbPort)) && /^\d+$/.test(spec.systemId));
  const socket = ordinaryPath(spec.socket);
  assert(lstatSync(path.join(socket, '.s.PGSQL.' + spec.dbPort)).isSocket());
  const sqlArgs = ['-XqAtw', '-h', socket, '-p', String(spec.dbPort), '-U', spec.dbRole, '-d', spec.dbName,
    '-v', 'ON_ERROR_STOP=1'];
  const sql = query => command('psql', [...sqlArgs, '-c', query]);
  assert.equal(sql("SELECT (SELECT system_identifier FROM pg_control_system()) || ':' || current_setting('pf.rehearsal_id',true)"),
    spec.systemId + ':' + spec.cloneId);
  assert.equal(sql(`SELECT to_regclass('private.pf_tenant_entitlement') IS NULL
    AND to_regprocedure('private.pf_broadcast_client_change()') IS NOT NULL
    AND to_regprocedure('public.save_coach_workout_batch(jsonb)') IS NOT NULL
    AND NOT EXISTS (SELECT FROM pg_publication_tables WHERE pubname='supabase_realtime'
      AND schemaname='public' AND tablename IN ('clients','workouts','coach_messages','referrals'))`), 't');

  stage = 'baseline accounts, database, Storage and configuration';
  const relations = JSON.parse(sql(`SELECT json_agg(json_build_array(n.nspname,c.relname) ORDER BY n.nspname,c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p') AND NOT c.relispartition AND n.nspname IN ('auth','public','private','storage')`));
  for (const [schema, table] of [['auth','users'],['public','organizations'],['public','workouts'],['storage','objects']]) {
    assert(relations.some(([s,t]) => s === schema && t === table));
  }
  function tableDigests() {
    const selects = relations.map(([schema, table]) =>
      `SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS row_hash
      FROM ${identifier(schema)}.${identifier(table)} t ORDER BY row_hash`);
    // Stream fingerprints in one repeatable-read snapshot. No archived row,
    // configuration, session token or individual hash is emitted to the operator.
    const queries = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n' +
      selects.map((select, index) => `SELECT '${index}';\nCOPY (${select}) TO STDOUT;`).join('\n') + '\nCOMMIT;\n';
    return new Promise((resolve, reject) => {
      const p = spawn('psql', [...sqlArgs, '-f', '-'], { env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] });
      const h = createHash('sha256');
      const timer = setTimeout(() => p.kill('SIGKILL'), 300000);
      p.stdout.on('data', chunk => h.update(chunk));
      p.on('error', reject);
      p.stdin.on('error', reject);
      p.on('close', code => { clearTimeout(timer); code === 0 ? resolve(h.digest('hex')) : reject(Error('fingerprint failed')); });
      p.stdin.end(queries);
    });
  }
  const snapshot = async () => [await tableDigests(), await treeDigest(spec.storage), await treeDigest(spec.config)];
  const baseline = await snapshot();

  stage = 'baseline frontend and rollback rehearsal';
  const cfg = JSON.parse(readFileSync(path.join(spec.candidate, 'tenant.json'), 'utf8'));
  assert(localApi(cfg.supabaseUrl) === gateway && cfg.mode === 'cloud' && uuid.test(cfg.tenantId));
  const publicKey = cfg.supabaseKey;
  assert(typeof publicKey === 'string' && (publicKey.startsWith('sb_publishable_') ||
    (publicKey.split('.').length === 3 && JSON.parse(Buffer.from(publicKey.split('.')[1], 'base64url')).role === 'anon')));
  const a = spec.adoption;
  assert(cfg.tenantId === a.tenant_id && uuid.test(a.organization_id) && uuid.test(a.owner_id));
  const tokenPath = ordinaryPath(spec.observerTokenFile);
  assert(lstatSync(tokenPath).isFile() && (lstatSync(tokenPath).mode & 0o077) === 0);
  const token = readFileSync(tokenPath, 'utf8').trim();
  assert(/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token));
  // GET is read-only. Never sign in, refresh a token or change an account.
  const owner = await fetch(gateway + '/auth/v1/user', {
    headers: { apikey: publicKey, Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  assert(owner.ok && (await owner.json()).id === a.owner_id);
  const keys = ['tenant_id','organization_id','owner_id','revision','name','accent','owner_email','subscription',
    'term_end','max_clients','max_coaches'];
  const vars = keys.flatMap(key => {
    assert(['string','number'].includes(typeof a[key]) && !/[\r\n\0]/.test(String(a[key])));
    return ['-v', key + '=' + a[key]];
  });
  const migration = opts => command('psql', [...sqlArgs, ...vars, ...opts, '-f', 'platform/sql/adopt-existing-tenant.sql']);
  const { chromium } = await import('playwright');
  browser = await chromium.launch();
  await browserCheck(browser, spec.prior, gateway);
  assert.equal(migration(['-v', 'pf_rehearsal_rollback=1']), 'ROLLED_BACK');
  assert.equal(sql("SELECT to_regclass('private.pf_tenant_entitlement') IS NULL"), 't');
  assert.deepEqual(await snapshot(), baseline);
  console.log('PASS rollback-only adoption preserved accounts, rows, Storage and configuration');

  stage = 'upgrade and verified tenant receipt';
  const receipt = JSON.parse(migration([]));
  committed = true;
  assert(receipt.id === a.tenant_id && receipt.revision === a.revision);
  assert.equal(sql(`SELECT organization_id FROM private.pf_tenant_entitlement WHERE singleton`), a.organization_id);
  assert.deepEqual(JSON.parse(migration([])), receipt);
  assert.deepEqual(await snapshot(), baseline);
  sql("NOTIFY pgrst,'reload schema'");
  console.log('PASS populated adoption and replay preserved accounts, rows, Storage and configuration');

  stage = 'private Realtime and frontend compatibility';
  const { createClient } = await import('@supabase/supabase-js');
  observer = createClient(gateway, publicKey, {
    accessToken: async () => token,
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: (url, options) => fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) }) },
  });
  await observer.realtime.setAuth(token);
  const nonce = randomUUID();
  let received = false;
  const channel = observer.channel('user:' + a.owner_id, { config: { private: true } })
    .on('broadcast', { event: 'pf_rehearsal' }, message => { received ||= message.payload?.nonce === nonce; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(reject, 12000);
    channel.subscribe(state => {
      if (state === 'SUBSCRIBED') { clearTimeout(timer); resolve(); }
      else if (['CLOSED','CHANNEL_ERROR','TIMED_OUT'].includes(state)) { clearTimeout(timer); reject(Error(state)); }
    });
  });
  for (let i = 0; i < 40 && !received; i++) {
    if (sql("SELECT EXISTS (SELECT FROM pg_replication_slots WHERE slot_type='logical' AND active AND slot_name LIKE 'supabase_realtime_messages_replication_slot%')") === 't') {
      sql(`SELECT realtime.send(jsonb_build_object('nonce',${quote(nonce)}),'pf_rehearsal',${quote('user:' + a.owner_id)},true)`);
      break;
    }
    await delay(250);
  }
  for (let i = 0; i < 80 && !received; i++) await delay(100);
  assert(received, 'private signal missing');
  await browserCheck(browser, spec.candidate, gateway, a.name);
  await browserCheck(browser, spec.prior, gateway);
  assert.deepEqual(await snapshot(), baseline);
  console.log('PASS private Realtime, candidate sign-in screen and prior frontend on upgraded clone');
  console.log('PASS isolated Contabo rehearsal ' + release);
} catch {
  console.error('HOLD: ' + stage + (committed ? '; binding remains on the disposable clone' : ''));
  process.exitCode = 1;
} finally {
  observer?.realtime.disconnect();
  await browser?.close();
}
