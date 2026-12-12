// Render the coach-collaboration release offline from the reviewed checkout.
// This script never connects to a database and never writes to one.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const load = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

export function transactionBoundaries(sql) {
  // PostgreSQL dollar-quoted function bodies and quoted strings are opaque.
  // Only statement-leading commands outside quotes/comments are considered.
  const commands = [];
  let i = 0, start = -1;
  while (i < sql.length) {
    const rest = sql.slice(i);
    if (/^\s/.test(rest)) { i++; continue; }
    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (rest.startsWith('/*')) {
      let depth = 1; i += 2;
      while (depth && i < sql.length) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
      if (depth) throw Error('Unterminated SQL comment');
      continue;
    }
    if (start === -1 && rest[0] !== ';') start = i;
    const dollar = rest.match(/^\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/);
    if (dollar) {
      const end = sql.indexOf(dollar[0], i + dollar[0].length);
      if (end === -1) throw Error('Unterminated dollar-quoted SQL');
      i = end + dollar[0].length; continue;
    }
    const quoted = rest.match(/^(?:[Ee])?'/) || rest.match(/^"/);
    if (quoted) {
      const quote = quoted[0].slice(-1);
      const escaped = quoted[0].length === 2;
      i += quoted[0].length;
      let closed = false;
      while (i < sql.length) {
        if (escaped && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === quote) {
          if (sql[i+1] === quote) { i += 2; continue; }
          i++; closed = true; break;
        }
        i++;
      }
      if (!closed) throw Error('Unterminated quoted SQL');
      continue;
    }
    if (rest[0] === ';') {
      if (start !== -1) {
        const stmt = sql.slice(start, i + 1);
        if (/^(?:BEGIN|COMMIT|END|ROLLBACK|ABORT|START|SAVEPOINT|RELEASE)\b|^PREPARE\s+TRANSACTION\b/i.test(stmt)) commands.push(stmt.trim());
      }
      start = -1; i++; continue;
    }
    const word = rest.match(/^[A-Za-z_][A-Za-z_0-9$]*/);
    i += word ? word[0].length : 1;
  }
  if (start !== -1) throw Error('Unterminated top-level SQL statement');
  return commands;
}

/** The only forward SQL this release applies, in order, with its boundaries removed. */
export const COLLABORATION_RELEASE_INPUTS = [
  'supabase/proposals/contabo_collaboration_release_preflight.sql',
  'supabase/proposals/coach_collaboration.sql',
  'supabase/proposals/contabo_collaboration_release_postflight.sql'
];

function proposal(name) {
  const path = 'supabase/proposals/' + name + '.sql';
  const sql = load(path);
  const boundaries = transactionBoundaries(sql);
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
  const rendered = [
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
  const boundaries = transactionBoundaries(rendered);
  if (boundaries.length !== 2 || boundaries[0] !== 'BEGIN ISOLATION LEVEL REPEATABLE READ;' || boundaries[1] !== 'COMMIT;') {
    throw Error('rendered release must contain exactly one transaction');
  }
  return rendered;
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