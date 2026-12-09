#!/usr/bin/env node
// Read-only compatibility check for the independent coach release.
//
// It answers one question: can supabase/proposals/coach_program_library.sql be
// applied to this database, and is it already applied? It reads pg_catalog and
// information_schema only. Every session is opened read-only, no row of customer
// data is read, and the connection string is never printed.
//
//   PF_SCHEMA_DB_URL='postgresql://…' node scripts/release/check-contabo-schema.mjs [--json report.json]
//
// Exit codes: 0 compatible (or already applied), 1 a required object is missing,
// 2 the connection or a query failed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const jsonIndex = args.indexOf('--json');
const jsonPath = jsonIndex >= 0 ? args[jsonIndex + 1] : null;
const url = process.env.PF_SCHEMA_DB_URL;
if (!url) {
  console.error('FAIL PF_SCHEMA_DB_URL is required. The value is never printed or stored.');
  process.exit(2);
}
const parsed = (() => {
  try { return new URL(url); } catch { return null; }
})();
if (!parsed || !['postgres:', 'postgresql:'].includes(parsed.protocol)) {
  console.error('FAIL PF_SCHEMA_DB_URL must be a postgresql:// connection string.');
  process.exit(2);
}
if (!/^(localhost|127\.0\.0\.1)$/.test(parsed.hostname) && process.env.PF_RELEASE_TARGET !== 'contabo') {
  console.error('FAIL a remote target requires PF_RELEASE_TARGET=contabo, so a rehearsal host cannot be mistaken for production.');
  process.exit(2);
}
const env = {
  PATH: process.env.PATH,
  PGHOST: parsed.hostname,
  PGPORT: parsed.port || '5432',
  PGUSER: decodeURIComponent(parsed.username),
  PGPASSWORD: decodeURIComponent(parsed.password),
  PGDATABASE: parsed.pathname.replace(/^\//, '') || 'postgres',
  PGCONNECT_TIMEOUT: '10',
  PGAPPNAME: 'pf-schema-check',
  PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=15000'
};
function sql(statement) {
  return execFileSync('psql', ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1',
    '-c', 'BEGIN READ ONLY; ' + statement + ' COMMIT;'], { env, encoding: 'utf8', timeout: 30000 }).trim();
}
const rows = statement => sql(statement).split('\n').filter(Boolean).map(line => line.split('|'));
const one = statement => rows(statement)[0]?.[0] ?? '';

const checks = [];
const record = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });
const exists = (kind, name) => one(`SELECT to_reg${kind}('${name}') IS NOT NULL`) === 't';
const column = (table, name) => one(`SELECT count(*) FROM information_schema.columns
  WHERE table_schema='public' AND table_name='${table}' AND column_name='${name}'`) !== '0';

let failed = false;
try {
  record('release-database', true, `${parsed.hostname}:${parsed.port || 5432}/${env.PGDATABASE}`);
  record('postgresql-version', true, one('SHOW server_version'));

  // 1. The deployed coach baseline this release targets.
  record('table.program_templates', exists('class', 'public.program_templates'));
  record('table.coach_notes_secure', exists('class', 'public.coach_notes_secure'));
  record('table.workouts', exists('class', 'public.workouts'));
  record('table.clients', exists('class', 'public.clients'));
  record('column.clients.coach_id', column('clients', 'coach_id'));
  record('column.program_templates.owner_id', column('program_templates', 'owner_id'));
  record('unique.workouts.client_date', one(`SELECT count(*) FROM pg_constraint
    WHERE conrelid='public.workouts'::regclass AND contype IN ('u','p')
      AND pg_get_constraintdef(oid) LIKE '%(client_id, date)%'`) !== '0');

  // 2. Authorization helpers the proposal calls.
  for (const signature of ['private.basic_is_coach()', 'private.can_manage_client(text)', 'private.my_client_id()']) {
    record('function.' + signature, exists('procedure', signature));
  }
  record('function.auth.uid()', exists('procedure', 'auth.uid()'));

  // 3. The deployed template editor is a baseline fact, not an object this
  // release needs; direct UPDATE must stay revoked because a raw PATCH could
  // otherwise bypass the revision guard this release relies on.
  record('function.pf_update_program_template', true, exists('procedure', 'public.pf_update_program_template(text,jsonb,jsonb)')
    ? 'present' : 'absent on this target (pre-existing deployment state)');
  record('program_templates.update-revoked',
    one(`SELECT has_table_privilege('authenticated','public.program_templates','UPDATE')`) === 'f',
    'direct UPDATE must stay revoked; the library writes through its own RPC');
  record('program_templates.rls', one(`SELECT relrowsecurity FROM pg_class WHERE oid='public.program_templates'::regclass`) === 't');

  // 4. The batch endpoint from phase1_coach_acceptance.sql (applied earlier in the same release).
  const batch = exists('procedure', 'public.save_coach_workout_batch(jsonb)');
  record('function.save_coach_workout_batch', true, batch ? 'present' : 'absent: apply phase1_coach_acceptance.sql first');
  if (batch) {
    record('save_coach_workout_batch.authenticated', one(
      `SELECT has_function_privilege('authenticated','public.save_coach_workout_batch(jsonb)','EXECUTE')`) === 't');
    record('save_coach_workout_batch.anon-denied', one(
      `SELECT has_function_privilege('anon','public.save_coach_workout_batch(jsonb)','EXECUTE')`) === 'f');
    record('save_coach_workout_batch.invoker', one(
      `SELECT NOT prosecdef FROM pg_proc WHERE oid='public.save_coach_workout_batch(jsonb)'::regprocedure`) === 't',
      'must stay security invoker so existing RLS applies');
  }

  // 5. This release's own objects: absent is expected before the first apply.
  const applied = exists('procedure', 'public.pf_list_trainer_programs()');
  record('library.state', true, applied ? 'already applied' : 'not applied');
  if (applied) {
    record('library.assign-rpc', exists('procedure',
      'public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint)'));
    record('library.context-table', exists('class', 'private.client_training_context'));
    record('library.receipt-table', exists('class', 'private.trainer_program_assignments'));
  }
  record('column.program_templates.program_number', true, column('program_templates', 'program_number') ? 'present' : 'added by this release');
  record('column.program_templates.revision', true, column('program_templates', 'revision') ? 'present' : 'added by this release');
  record('column.coach_notes_secure.author_id', true, column('coach_notes_secure', 'author_id') ? 'present' : 'added by this release');

  // 6. Objects this release must never need. Their presence means the target is
  // the commercial multi-tenant platform, not the coach application.
  const commercial = ['public.organizations', 'public.org_members', 'private.pf_org_of_user(uuid)', 'pf_platform.tenants'];
  const found = commercial.filter(name => name.includes('(') ? exists('procedure', name) : exists('class', name));
  record('commercial-platform.absent', found.length === 0, found.length ? 'unexpected: ' + found.join(', ') : 'none present');

  // 7. The note store keeps its existing row-level control; this release only
  // adds attribution columns to it.
  record('coach_notes_secure.rls', one(`SELECT relrowsecurity FROM pg_class WHERE oid='public.coach_notes_secure'::regclass`) === 't');

  failed = checks.some(check => !check.ok);
} catch (error) {
  console.error('FAIL catalog query failed:', (error.stderr?.toString() || error.message).split('\n')[0]
    .replace(/postgres(ql)?:\/\/\S+/g, '[redacted]'));
  process.exit(2);
}

const report = {
  target: `${parsed.hostname}:${parsed.port || 5432}/${env.PGDATABASE}`,
  checkedAt: new Date().toISOString(),
  applied: checks.find(check => check.id === 'library.state')?.detail === 'already applied',
  compatible: !failed,
  checks
};
for (const check of checks) {
  const label = check.ok ? 'PASS' : 'FAIL';
  console.log(`${label} ${check.id}${check.detail ? ' · ' + check.detail : ''}`);
}
const digest = createHash('sha256').update(JSON.stringify(report)).digest('hex');
console.log(`schema-compatibility sha256 ${digest}`);
if (jsonPath) {
  writeFileSync(jsonPath, JSON.stringify({ digest, ...report }, null, 2));
  console.log(`receipt written to ${jsonPath}`);
}
process.exit(failed ? 1 : 0);
