// Render offline from the reviewed checkout. This script never connects to a database.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const load = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const proposal = name => {
  const path = 'supabase/proposals/' + name + '.sql';
  const sql = load(path);
  const boundaries = sql.match(/^(?:BEGIN;|COMMIT;)$/gm);
  if (boundaries?.join(' ') !== 'BEGIN; COMMIT;') throw Error('Unexpected transaction boundaries: ' + path);
  return '\n-- ' + path + '\n' + sql.replace(/^(?:BEGIN;|COMMIT;)$/gm, '');
};

export function coachReleaseSql() {
  return [
    'BEGIN ISOLATION LEVEL REPEATABLE READ;',
    "SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';",
    load('supabase/proposals/contabo_coach_release_preflight.sql'),
    proposal('coaching_intelligence_phase1'),
    proposal('coaching_intelligence_phase1_realtime'),
    proposal('trainer_program_library'),
    load('supabase/proposals/contabo_coach_release_postflight.sql'),
    "NOTIFY pgrst, 'reload schema';",
    'COMMIT;',
    ''
  ].join('\n');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.stdout.write('\\set ON_ERROR_STOP on\n' + coachReleaseSql());
}
