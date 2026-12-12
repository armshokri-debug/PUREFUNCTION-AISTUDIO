#!/usr/bin/env node
// Assemble the reproducible Contabo coach-collaboration release package.
// Offline only: reads this checkout, writes a directory, never connects to a
// database, host, API or mail service.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COLLABORATION_RELEASE_INPUTS,
  collaborationReleaseSql,
  collaborationRollbackSql,
  withStopOnError,
  transactionBoundaries
} from './render-contabo-collaboration-release.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const BASELINE_SOURCE = '1caac7bd1c1c729257be0e7d8140bae7856de2fb';
const PACKAGE_NAME = 'contabo-coach-collaboration-release';

/** Files copied into the package, in a stable order. */
const DOCUMENTS = ['docs/COACH_COLLABORATION.md', 'docs/CONTABO_COLLABORATION_RELEASE.md'];

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const read = path => readFileSync(join(ROOT, path));
const assert = (condition, message) => { if (!condition) throw Error(message); };

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/**
 * Renders the package into `outDir` and verifies it by re-reading and re-hashing
 * every emitted file. Returns the manifest; throws on any inconsistency.
 */
export function buildReleasePackage({ outDir, candidate = process.env.REVIEWED_HEAD || gitHead(), runId = process.env.GITHUB_RUN_ID || '' } = {}) {
  assert(outDir, 'output directory is required');
  assert(candidate && /^[0-9a-f]{40}$/.test(candidate), 'a 40-character reviewed commit is required (REVIEWED_HEAD)');
  const target = resolve(outDir);
  assert(!existsSync(target) || readdirSync(target).length === 0, 'output directory must be absent or empty');

  const releaseSql = collaborationReleaseSql();
  // Reproducibility: the same checkout must render byte-identical SQL twice.
  assert(collaborationReleaseSql() === releaseSql, 'release SQL rendering is not deterministic');
  const boundaries = transactionBoundaries(releaseSql);
  assert(boundaries.length === 2 && boundaries[0] === 'BEGIN ISOLATION LEVEL REPEATABLE READ;' && boundaries[1] === 'COMMIT;',
    'rendered release must contain exactly one transaction');
  for (const marker of ['contabo_collaboration_release_preflight.sql', 'contabo_collaboration_release_postflight.sql',
    'pf_write_coach_note', 'REVOKE INSERT, UPDATE, DELETE ON public.coach_notes_secure']) {
    assert(releaseSql.includes(marker), 'rendered release is missing ' + marker);
  }
  const rollbackSql = collaborationRollbackSql();
  assert(rollbackSql.includes('GRANT INSERT, UPDATE, DELETE ON public.coach_notes_secure'),
    'rollback must restore the prior frontend note grants');
  assert(!releaseSql.includes('coach_release_sql') && !releaseSql.includes('trainer_program_library.sql'),
    'the package must not replay previously applied migrations');

  const files = [
    ['sql/contabo-collaboration-release.sql', withStopOnError(releaseSql)],
    ['sql/coach_collaboration_rollback.sql', withStopOnError(rollbackSql)],
    ...DOCUMENTS.map(path => ['docs/' + path.split('/').pop(), read(path)]),
    ['docs/CONTABO_COACH_SCHEMA_COMPATIBILITY.md', read('docs/CONTABO_COACH_SCHEMA_COMPATIBILITY.md')]
  ];
  const inputs = [...new Set([...COLLABORATION_RELEASE_INPUTS,
    'supabase/proposals/coach_collaboration_rollback.sql',
    'scripts/migration/render-contabo-collaboration-release.mjs'])];

  const manifest = {
    package: PACKAGE_NAME,
    status: 'REVIEW ONLY / HOLD FOR OWNER APPROVAL — no deployment performed',
    baselineSource: BASELINE_SOURCE,
    candidateCommit: candidate,
    validationRun: runId,
    generatedBy: 'scripts/migration/package-contabo-release.mjs',
    migration: {
      singleApplication: true,
      replayPreviouslyAppliedMigrations: false,
      appliesOnly: 'supabase/proposals/coach_collaboration.sql',
      transaction: 'BEGIN ISOLATION LEVEL REPEATABLE READ … COMMIT',
      preflight: 'supabase/proposals/contabo_collaboration_release_preflight.sql',
      postflight: 'supabase/proposals/contabo_collaboration_release_postflight.sql',
      rollback: 'sql/coach_collaboration_rollback.sql'
    },
    inputs: Object.fromEntries(inputs.map(path => [path, sha256(read(path))])),
    files: {}
  };

  for (const [rel, content] of files) {
    const full = join(target, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  writeFileSync(join(target, 'RELEASE-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');

  const written = listFiles(target)
    .filter(file => !file.endsWith('SHA256SUMS') && !file.endsWith('RELEASE-MANIFEST.json'))
    .sort();
  const sums = written.map(file => {
    const rel = relative(target, file).split('\\').join('/');
    const digest = sha256(readFileSync(file));
    manifest.files[rel] = digest;
    return digest + '  ' + rel;
  });
  writeFileSync(join(target, 'RELEASE-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
  sums.push(sha256(readFileSync(join(target, 'RELEASE-MANIFEST.json'))) + '  RELEASE-MANIFEST.json');
  sums.sort();
  writeFileSync(join(target, 'SHA256SUMS'), sums.join('\n') + '\n');

  // Verify what was written, exactly as an operator would.
  for (const line of readFileSync(join(target, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const [digest, rel] = line.split(/\s+/);
    assert(rel && digest, 'malformed checksum line');
    assert(sha256(readFileSync(join(target, rel))) === digest, 'checksum mismatch after write: ' + rel);
  }
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const outIndex = process.argv.indexOf('--out');
  const outDir = outIndex > 0 ? process.argv[outIndex + 1] : process.env.PF_RELEASE_DIR;
  try {
    const manifest = buildReleasePackage({ outDir });
    process.stdout.write(`PASS ${manifest.package} for ${manifest.candidateCommit}\n`);
    for (const [rel, digest] of Object.entries(manifest.files)) process.stdout.write(`${digest}  ${rel}\n`);
  } catch (error) {
    console.error('PACKAGE FAILED: ' + error.message);
    process.exitCode = 1;
  }
}