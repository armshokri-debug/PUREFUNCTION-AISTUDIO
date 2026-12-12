// Render the coach-collaboration release offline from the reviewed checkout.
// This script never connects to a database and never writes to one.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const load = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

/** The only forward SQL this release applies, in order, with its boundaries removed. */
export const COLLABORATION_RELEASE_INPUTS = [
  'supabase/proposals/contabo_collaboration_release_preflight.sql',
  'supabase/proposals/coach_collaboration.sql',
  'supabase/proposals/contabo_collaboration_release_postflight.sql'
];

function proposal(name) {
  const path = 'supabase/proposals/' + name + '.sql';
  const sql = load(path);
  const boundaries = sql.match(/^(?:BEGIN;|COMMIT;)$/gm);
  if (boundaries?.join(' ') !== 'BEGIN; COMMIT;') throw Error('Unexpected transaction boundaries: ' + path);
  return '\n-- ' + path + '\n' + sql.replace(/^(?:BEGIN;|COMMIT;)$/gm, '');
}

/** Preflight, migration body and postflight each carry their source path. */
function source(path) {
  return '\n-- ' + path + '\n' + load(path);
}

/**
 * One executable statement for the approved database operator. The preflight
 * verifies the deployed secure coach release, refuses a second application and
 * captures the preservation baseline; the postflight verifies the new contract,
 * the closed direct-write bypass and unchanged data before COMMIT can succeed.
 */
export function collaborationReleaseSql() {
  return [
    '-- Pure Function coach collaboration release (single application).',
    '-- Baseline: secure coach release on Contabo (source 1caac7b). Do not replay.',
    'BEGIN ISOLATION LEVEL REPEATABLE READ;',
    "SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';",
    source(COLLABORATION_RELEASE_INPUTS[0]),
    proposal('coach_collaboration'),
    source(COLLABORATION_RELEASE_INPUTS[2]),
    'COMMIT;',
    ''
  ].join('\n');
}

/** Emergency database revert. The frontend is rolled back first; rows are kept. */
export function collaborationRollbackSql() {
  return load('supabase/proposals/coach_collaboration_rollback.sql');
}

/** Render an entry point that stops on the first error. */
export function withStopOnError(sql) {
  return '\\set ON_ERROR_STOP on\n' + sql;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.stdout.write(withStopOnError(collaborationReleaseSql()));
}