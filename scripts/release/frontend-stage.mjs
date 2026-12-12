// Offline, review-only frontend artifact verification. Never connects to Contabo or SQL.
import { createHash } from 'node:crypto';
import { constants, lstatSync, openSync, fstatSync, closeSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const BASE = '16ebf116a37290a68889267c1a88f8b75de00cb6';
const REFERENCE = '1848f7f7a7aa282e31271111ad0429d0fb6935a1b2dcb3f838c8c12b1c82e1a8';
const digest = value => createHash('sha256').update(value).digest('hex');
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const requireThat = (ok, code) => { if (!ok) throw Error(code); };
const keys = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === names.split(',').sort().join(',');
const required = ['index.html', 'sw.js', 'manifest.webmanifest'];
function safeName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9_./-]+$/.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..') &&
    (required.includes(name) || /^(assets|icons)\/.+/.test(name));
}
function directory(path) {
  const full = resolve(path);
  requireThat(lstatSync(full).isDirectory() && realpathSync(full) === full, 'UNSAFE_DIRECTORY');
  return full;
}
function regular(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    requireThat(info.isFile() && info.nlink === 1 && info.size <= maxBytes, 'UNSAFE_FILE');
    const data = readFileSync(fd);
    requireThat(data.length === info.size && data.length <= maxBytes, 'FILE_CHANGED');
    return data;
  } finally { closeSync(fd); }
}
export function loadPlan(path, expectedCandidate, expectedDigest) {
  requireThat(/^[a-f0-9]{40}$/.test(expectedCandidate) && isSha(expectedDigest), 'EXPECTED_IDENTITY_REQUIRED');
  const bytes = regular(resolve(path), 2_000_000);
  requireThat(digest(bytes) === expectedDigest, 'PLAN_HASH_MISMATCH');
  const plan = JSON.parse(bytes.toString('utf8'));
  requireThat(keys(plan, 'version,baseline,candidate,artifact,database,rollback,verifiedOperatorReference') &&
    plan.version === 1 && plan.baseline === BASE && plan.candidate === expectedCandidate &&
    plan.candidate !== BASE, 'PLAN_IDENTITY');
  requireThat(keys(plan.database, 'mode,migrations') && plan.database.mode === 'retain' &&
    Array.isArray(plan.database.migrations) && plan.database.migrations.length === 0 &&
    keys(plan.rollback, 'frontendCheckpoint,databaseMode') &&
    plan.rollback.frontendCheckpoint === BASE && plan.rollback.databaseMode === 'retain', 'DATABASE_CHANGE_REFUSED');
  requireThat(keys(plan.verifiedOperatorReference, 'path,sha256') &&
    plan.verifiedOperatorReference.path === 'scripts/release/verified/contabo-collaboration-v5.sh' &&
    plan.verifiedOperatorReference.sha256 === REFERENCE, 'REFERENCE_MISMATCH');
  requireThat(keys(plan.artifact, 'algorithm,files') && plan.artifact.algorithm === 'sha256' &&
    plan.artifact.files && typeof plan.artifact.files === 'object' && !Array.isArray(plan.artifact.files), 'ARTIFACT_CONTRACT');
  const entries = Object.entries(plan.artifact.files);
  requireThat(entries.length <= 4096 && required.every(name => Object.hasOwn(plan.artifact.files, name)) &&
    entries.every(([name, hash]) => safeName(name) && isSha(hash)), 'ARTIFACT_INVENTORY');
  return plan;
}
function scan(root, plan, onFile, allowExcluded) {
  root = directory(root);
  const expected = new Map(Object.entries(plan.artifact.files));
  let total = 0;
  function walk(prefix = '') {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (allowExcluded && name === 'backup-tool' && entry.isDirectory()) continue;
      requireThat(!entry.isSymbolicLink(), 'ARTIFACT_SYMLINK');
      if (entry.isDirectory()) {
        requireThat(name === 'assets' || name === 'icons' ||
          (safeName(name) && /^(assets|icons)\//.test(name)), 'UNEXPECTED_DIRECTORY');
        requireThat([...expected.keys()].some(path => path.startsWith(name + '/')), 'UNEXPECTED_DIRECTORY');
        directory(join(root, name));
        walk(name + '/');
      } else {
        requireThat(entry.isFile() && expected.has(name), 'UNEXPECTED_FILE');
        const data = regular(join(root, name), 100 * 1024 * 1024);
        total += data.length;
        requireThat(total <= 512 * 1024 * 1024 && digest(data) === expected.get(name), 'ARTIFACT_HASH_OR_SIZE');
        onFile(name, data);
        expected.delete(name);
      }
    }
  }
  walk();
  requireThat(expected.size === 0, 'MISSING_ARTIFACT');
}
// The unique scratch directory is never a live document root. Failure removes only our own scratch.
export function stage(plan, source, parent) {
  source = directory(source);
  parent = directory(parent);
  const output = mkdtempSync(join(parent, 'pf-frontend-review-'));
  try {
    scan(source, plan, (name, data) => {
      const target = join(output, name);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
    }, true);
    scan(output, plan, () => {}, false);
    return output;
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}
function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'pf-release-test-'));
  try {
    const src = join(root, 'src'); mkdirSync(src);
    const files = Object.fromEntries(required.map(name => {
      writeFileSync(join(src, name), name); return [name, digest(name)];
    }));
    const candidate = 'a'.repeat(40);
    const plan = { version: 1, baseline: BASE, candidate, artifact: { algorithm: 'sha256', files },
      database: { mode: 'retain', migrations: [] }, rollback: { frontendCheckpoint: BASE, databaseMode: 'retain' },
      verifiedOperatorReference: { path: 'scripts/release/verified/contabo-collaboration-v5.sh', sha256: REFERENCE } };
    const planPath = join(root, 'plan.json');
    function read(p = plan) { const raw = JSON.stringify(p); writeFileSync(planPath, raw); return loadPlan(planPath, candidate, digest(raw)); }
    const verified = read();
    const staged = stage(verified, src, root);
    assert.deepEqual(readdirSync(staged).sort(), [...required].sort());
    assert.throws(() => loadPlan(planPath, candidate, 'b'.repeat(64)), /PLAN_HASH_MISMATCH/);
    assert.throws(() => read({ ...plan, database: { mode: 'retain', migrations: ['x.sql'] } }), /DATABASE_CHANGE_REFUSED/);
    assert.throws(() => read({ ...plan, artifact: { ...plan.artifact, files: { ...files, 'assets/../bad': digest('bad') } } }), /ARTIFACT_INVENTORY/);
    const before = readdirSync(root).sort();
    writeFileSync(join(src, 'index.html'), 'changed');
    assert.throws(() => stage(verified, src, root), /ARTIFACT_HASH_OR_SIZE/);
    assert.deepEqual(readdirSync(root).sort(), before);
    writeFileSync(join(src, 'index.html'), 'index.html');
    writeFileSync(join(src, 'extra.sql'), 'bad');
    assert.throws(() => stage(verified, src, root), /UNEXPECTED_FILE/);
    rmSync(join(src, 'extra.sql'));
    rmSync(join(src, 'sw.js'));
    assert.throws(() => stage(verified, src, root), /MISSING_ARTIFACT/);
    console.log('PASS: artifact identity, no-SQL contract, traversal, tamper, extra/missing files and cleanup');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--self-test' && process.argv.length === 3) selfTest();
  else {
    const [, , planPath, candidate, planDigest, source, parent] = process.argv;
    requireThat(process.argv.length === 7, 'Usage: frontend-stage.mjs PLAN CANDIDATE PLAN_SHA256 BUILD_DIR SCRATCH_PARENT');
    const output = stage(loadPlan(planPath, candidate, planDigest), source, parent);
    console.log('REVIEW_STAGE_ONLY ' + output);
  }
}
