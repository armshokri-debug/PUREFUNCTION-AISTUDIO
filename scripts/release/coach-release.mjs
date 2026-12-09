#!/usr/bin/env node
// SHA-pinned release package for the independent coach release.
//
//   node scripts/release/coach-release.mjs --sha <40-hex>                       # review: verify and print, no write
//   node scripts/release/coach-release.mjs --sha <40-hex> --pin                # write the manifest for review
//   node scripts/release/coach-release.mjs --sha <40-hex> --manifest release/coach-2026-12.manifest.json \
//     --apply --approve-sql=<40-hex> --approve-frontend=<40-hex> --backup-receipt backup.json
//
// Safety: --apply refuses without an exact SHA approval for both halves, a
// verified backup receipt for the same SHA, PF_RELEASE_TARGET=contabo and a
// passing read-only schema check. The database URL is read from
// PF_RELEASE_DB_URL and is never printed or written.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const flag = name => argv.includes('--' + name);
const value = name => {
  const prefix = '--' + name + '=';
  const inline = argv.find(arg => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = argv.indexOf('--' + name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const fail = message => { console.error('FAIL ' + message); process.exit(1); };
const sha = value('sha');
if (!/^[0-9a-f]{40}$/.test(sha ?? '')) fail('--sha must be the full 40-character commit SHA under review.');
const root = resolve(import.meta.dirname, '../..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const head = git('rev-parse', 'HEAD');
if (head !== sha) fail(`checkout is ${head}, not the reviewed ${sha}. Check out the exact release commit.`);

const SQL = [
  'supabase/proposals/phase1_coach_acceptance.sql',
  'supabase/proposals/coach_program_library.sql'
];
const WITHDRAW = 'supabase/proposals/coach_program_library_withdraw.sql';
const PROTECTED = [...SQL, WITHDRAW,
  'supabase/qa/coach/coach-program-library.sql',
  'supabase/qa/coach/coach-program-library-after-withdraw.sql',
  'supabase/qa/coach/coach-program-library-after-restore.sql',
  'scripts/release/check-contabo-schema.mjs'];
const digest = path => createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex');

for (const path of PROTECTED) if (!existsSync(resolve(root, path))) fail('missing release file ' + path);
const digests = Object.fromEntries(PROTECTED.map(path => [path, digest(path)]));

const manifestPath = value('manifest') ?? 'release/coach-2026-12.manifest.json';
if (flag('pin')) {
  writeFileSync(resolve(root, manifestPath), JSON.stringify({ releaseSha: sha, pinnedAt: new Date().toISOString(),
    frontend: 'build the reviewed commit with `npm ci --legacy-peer-deps && npm run build`; publish the emitted dist/ only',
    files: digests }, null, 2) + '\n');
  console.log('PINNED ' + manifestPath + ' for ' + sha);
  for (const [path, hash] of Object.entries(digests)) console.log('  ' + hash + '  ' + path);
  process.exit(0);
}
if (!existsSync(resolve(root, manifestPath))) fail(`no pinned manifest at ${manifestPath}. Run --pin on the reviewed commit and commit the result.`);
const manifest = JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8'));
if (manifest.releaseSha !== sha) fail(`manifest pins ${manifest.releaseSha}, not ${sha}.`);
for (const path of PROTECTED) {
  if (manifest.files?.[path] !== digests[path]) fail(`digest drift in ${path}. Re-pin only after review.`);
}
console.log('PASS checkout, release SHA and ' + PROTECTED.length + ' pinned file digests match ' + sha);

// The frontend is built from the same commit; its digest must be pinned too.
const dist = value('dist');
if (dist) {
  const index = resolve(dist, 'index.html');
  if (!existsSync(index)) fail('--dist does not contain index.html');
  const bundle = createHash('sha256').update(readFileSync(index)).digest('hex');
  if (manifest.frontendIndexSha256 && manifest.frontendIndexSha256 !== bundle) fail('frontend index.html digest drift');
  console.log('PASS frontend artifact ' + (manifest.frontendIndexSha256 ? 'matches the pin' : 'measured; add frontendIndexSha256 to the manifest after review') + ' ' + bundle);
}

// Backup receipt: proof that a restorable copy exists for this exact SHA.
const receiptPath = value('backup-receipt');
const maxAgeHours = Number(process.env.PF_BACKUP_MAX_AGE_HOURS ?? 24);
let backup = null;
if (receiptPath) {
  const receipt = JSON.parse(readFileSync(resolve(receiptPath), 'utf8'));
  const age = (Date.now() - Date.parse(receipt.createdAt)) / 3.6e6;
  if (receipt.releaseSha !== sha) fail('backup receipt is for another release');
  if (receipt.verified !== true || !/^[0-9a-f]{64}$/.test(receipt.archiveSha256 ?? '')) fail('backup receipt is not a verified archive');
  if (!Number.isFinite(age) || age < 0 || age > maxAgeHours) fail('backup receipt is older than ' + maxAgeHours + ' hours');
  if (receipt.restoreVerified !== true) fail('backup receipt has no verified restore');
  backup = receipt;
  console.log(`PASS backup receipt ${receipt.archiveSha256.slice(0, 12)}… verified ${age.toFixed(1)}h ago`);
}

const apply = flag('apply');
if (apply) {
  if (process.env.PF_RELEASE_TARGET !== 'contabo') fail('--apply requires PF_RELEASE_TARGET=contabo (the coach host).');
  if (value('approve-sql') !== sha) fail('--apply requires --approve-sql=' + sha);
  if (value('approve-frontend') !== sha) fail('--apply requires --approve-frontend=' + sha);
  if (!backup) fail('--apply requires --backup-receipt for this SHA');
  if (!process.env.PF_RELEASE_DB_URL) fail('--apply requires PF_RELEASE_DB_URL (operator connection, never printed)');
}
const psqlEnv = () => {
  const url = new URL(process.env.PF_RELEASE_DB_URL);
  return { PATH: process.env.PATH, PGHOST: url.hostname, PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.replace(/^\//, '') || 'postgres', PGCONNECT_TIMEOUT: '10',
    PGAPPNAME: 'pf-coach-release', PGOPTIONS: '-c statement_timeout=120000' };
};
const runSql = path => execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1',
  '-f', resolve(root, path)],
  { env: psqlEnv(), stdio: ['ignore', 'inherit', 'inherit'], timeout: 180000 });
const catalog = statement => execFileSync('psql', ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1',
  '-c', 'BEGIN READ ONLY; ' + statement + ' COMMIT;'], { env: psqlEnv(), encoding: 'utf8', timeout: 30000 }).trim();

console.log('\nRelease plan for ' + sha + ':');
console.log('  1. preflight  node scripts/release/check-contabo-schema.mjs   (read-only, must pass)');
console.log('  2. SQL order  phase1_coach_acceptance.sql (only if the batch RPC is absent)');
console.log('                coach_program_library.sql   (idempotent; applied twice in CI)');
console.log('  3. reload     NOTIFY pgrst, \'reload schema\'');
console.log('  4. frontend   publish the pinned dist/ through the existing release mechanism');
console.log('  5. validate   post-deployment probes below, then the owner smoke test');
console.log('  withdraw      ' + WITHDRAW + ' (removes the RPCs only; keeps every row)');

if (process.env.PF_SCHEMA_DB_URL || process.env.PF_RELEASE_DB_URL) {
  console.log('\nRead-only schema compatibility:');
  const target = process.env.PF_SCHEMA_DB_URL ? 'PF_SCHEMA_DB_URL' : 'PF_RELEASE_DB_URL';
  execFileSync('node', [resolve(root, 'scripts/release/check-contabo-schema.mjs')],
    { cwd: root, stdio: 'inherit', env: { ...process.env, PF_SCHEMA_DB_URL: process.env[target] } });
} else {
  console.log('\nSKIP schema check: set PF_SCHEMA_DB_URL to the reviewed target to run the read-only preflight.');
}

if (!apply) {
  console.log('\nDRY RUN. Nothing was written. Add --apply with both SHA approvals and a backup receipt to execute.');
  process.exit(0);
}

// Apply. The batch endpoint is skipped when it is already present, so a retry
// never re-runs an unrelated proposal.
const hasBatch = catalog("SELECT to_regprocedure('public.save_coach_workout_batch(jsonb)') IS NOT NULL") === 't';
if (!hasBatch) { console.log('APPLY ' + SQL[0]); runSql(SQL[0]); }
else console.log('SKIP ' + SQL[0] + ' (batch endpoint already present)');
for (const path of SQL.slice(1)) { console.log('APPLY ' + path); runSql(path); }
console.log('RELOAD PostgREST schema cache');
execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', "NOTIFY pgrst, 'reload schema'"],
  { env: psqlEnv(), stdio: ['ignore', 'inherit', 'inherit'], timeout: 30000 });

// Post-deployment validation: catalog and privileges only, no customer rows.
const probes = {
  'pf_list_trainer_programs': "SELECT to_regprocedure('public.pf_list_trainer_programs()') IS NOT NULL",
  'pf_assign_trainer_program': "SELECT to_regprocedure('public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint)') IS NOT NULL",
  'context table': "SELECT to_regclass('private.client_training_context') IS NOT NULL",
  'receipt table': "SELECT to_regclass('private.trainer_program_assignments') IS NOT NULL",
  'authenticated execute': "SELECT has_function_privilege('authenticated','public.pf_list_trainer_programs()','EXECUTE')",
  'anon denied': "SELECT NOT has_function_privilege('anon','public.pf_list_trainer_programs()','EXECUTE')",
  'revision column': "SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='program_templates' AND column_name='revision')",
  'writer trigger': "SELECT EXISTS (SELECT FROM pg_trigger WHERE tgname='program_identity' AND tgrelid='public.program_templates'::regclass AND tgenabled='O')",
  'note attribution trigger': "SELECT EXISTS (SELECT FROM pg_trigger WHERE tgname='trainer_note_author' AND tgrelid='public.coach_notes_secure'::regclass AND tgenabled='O')"
};
let failed = false;
for (const [name, statement] of Object.entries(probes)) {
  const ok = catalog(statement) === 't';
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'} post-deployment ${name}`);
}
console.log('\nFrontend step (not performed here): publish the pinned dist/ for ' + sha + ', then run the owner smoke test.');
process.exit(failed ? 1 : 0);
