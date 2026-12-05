// Temporary audit helper for the TypeScript strict-mode migration.
// Runs tsc with --strict and prints a bounded, readable summary of every error,
// so the migration can be verified from CI logs on a device with no local shell.
// Exits non-zero whenever tsc reports an error, which is what makes the log readable.
import { spawnSync } from 'node:child_process';

const onlyCode = process.env.AUDIT_CODE ?? '';
const detailCap = Number(process.env.AUDIT_LIMIT ?? 120);

const run = spawnSync('npx', ['tsc', '--noEmit', '--strict', '--pretty', 'false'], {
  encoding: 'utf8',
  shell: false
});
const version = spawnSync('npx', ['tsc', '--version'], { encoding: 'utf8' });
const resolved = spawnSync('npx', ['tsc', '--showConfig'], { encoding: 'utf8' });
let strictFlags = 'resolved options unavailable';
try {
  const options = JSON.parse(resolved.stdout).compilerOptions;
  strictFlags = ['strict', 'strictNullChecks', 'noImplicitAny', 'strictFunctionTypes', 'strictPropertyInitialization']
    .map((key) => `${key}=${options[key]}`)
    .join(' ');
} catch {
  /* --showConfig did not return JSON; the default line above says so */
}
console.log(`tsc: ${(version.stdout ?? '').trim()} | ${strictFlags}`);

// Prove that the compiler really checks the application files, not just the probe.
try {
  const config = JSON.parse(resolved.stdout);
  const files = config.files ?? [];
  const named = (needle) => files.filter((file) => file.includes(needle));
  const sample = [...named('WorkspaceApp'), ...named('BodyFigure'), ...named('workouts')];
  console.log(`files checked: ${files.length}`);
  console.log(`spot-check: ${sample.length ? sample.slice(0, 4).join(' ') : 'none of the expected files'}`);
  console.log(`first files: ${files.slice(0, 2).join(' ')}`);
} catch {
  console.log('files checked: unavailable');
}

// Files the repository's lint scope has always excluded (node/Deno harnesses).
// Reported for the audit only; this pass never decides whether the gate passes.
const outOfScope = spawnSync(
  'npx',
  [
    'tsc', '--noEmit', '--strict', '--pretty', 'false',
    '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
    '--allowImportingTsExtensions', '--types', 'node', '--ignoreConfig',
    'scripts/migration/invite-flow-integration.ts'
  ],
  { encoding: 'utf8' }
);
const outOfScopeErrors = `${outOfScope.stdout ?? ''}\n${outOfScope.stderr ?? ''}`
  .split('\n')
  .filter((line) => /^(.+?)\(\d+,\d+\): error TS\d+:/.test(line));
console.log(`scripts/migration/invite-flow-integration.ts (outside app lint scope): exit ${outOfScope.status}, ${outOfScopeErrors.length} error(s)`);
for (const line of outOfScopeErrors.slice(0, 20)) console.log(`  ${line}`);
const rawOutOfScope = `${outOfScope.stdout ?? ''}${outOfScope.stderr ?? ''}`.split('\n').filter((line) => line.trim());
if (!outOfScopeErrors.length) {
  for (const line of rawOutOfScope.slice(0, 5)) console.log(`  raw: ${line}`);
}
const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
const errors = [];
for (const line of output.split('\n')) {
  const match = line.match(/^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/);
  if (match) {
    errors.push({ file: match[1], line: Number(match[2]), code: match[4], message: match[5] });
  }
}

const tally = (key) => {
  const map = new Map();
  for (const e of errors) map.set(e[key], (map.get(e[key]) ?? 0) + 1);
  return [...map.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
};

console.log(`STRICT AUDIT: ${errors.length} error(s), tsc exit ${run.status ?? 'unknown'}`);
if (!errors.length) {
  console.log('No strict-mode errors.');
  process.exit(0);
}

if (!onlyCode) {
  console.log('\nBy code:');
  for (const [code, count] of tally('code')) console.log(`  ${code} x${count}`);
  console.log('\nBy file:');
  for (const [file, count] of tally('file')) console.log(`  ${file} x${count}`);
  const unparsed = output.split('\n').filter((l) => l.includes('error') && !/^(.+?)\(\d+,\d+\): error TS\d+:/.test(l));
  if (unparsed.length) {
    console.log('\nUnparsed output:');
    for (const line of unparsed.slice(0, 10)) console.log(`  ${line}`);
  }
} else {
  const selected = errors.filter((e) => e.code === onlyCode);
  console.log(`\n${onlyCode}: ${selected.length} error(s)`);
  for (const e of selected.slice(0, detailCap)) {
    console.log(`  ${e.file}:${e.line} ${e.message}`);
  }
  if (selected.length > detailCap) console.log(`  ... ${selected.length - detailCap} more`);
}

process.exit(1);
