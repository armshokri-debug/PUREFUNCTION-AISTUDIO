// Offline, review-only frontend artifact verification. Never connects to Contabo or SQL.
import { createHash } from 'node:crypto';
import { constants, lstatSync, openSync, fstatSync, closeSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync, renameSync } from 'node:fs';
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
export function stage(plan, source, parent, allowExcluded = true) {
  source = directory(source);
  parent = directory(parent);
  const output = mkdtempSync(join(parent, 'pf-frontend-review-'));
  try {
    scan(source, plan, (name, data) => {
      const target = join(output, name);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
    }, allowExcluded);
    scan(output, plan, () => {}, false);
    return output;
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}
// The baseline manifest must be derived separately from protected Contabo
// activation evidence. A caller-supplied digest is not itself provenance.
export function loadBaselineManifest(path, expectedDigest) {
  requireThat(isSha(expectedDigest), 'BASELINE_DIGEST_REQUIRED');
  const bytes = regular(resolve(path), 2_000_000);
  requireThat(digest(bytes) === expectedDigest, 'BASELINE_MANIFEST_HASH_MISMATCH');
  const files = JSON.parse(bytes.toString('utf8'));
  requireThat(files && typeof files === 'object' && !Array.isArray(files) &&
    Object.keys(files).length <= 4096 && required.every(name => Object.hasOwn(files, name)) &&
    Object.entries(files).every(([name, hash]) => safeName(name) && isSha(hash)), 'BASELINE_INVENTORY');
  return files;
}
function sortedFiles(files) {
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
function retainedAssets(primary, other) {
  const combined = { ...primary };
  for (const [name, hash] of Object.entries(other)) {
    if (!name.startsWith('assets/')) continue;
    requireThat(!Object.hasOwn(combined, name) || combined[name] === hash, 'SHARED_ASSET_COLLISION');
    combined[name] = hash;
  }
  requireThat(Object.keys(combined).length <= 8192, 'TRANSITION_FILE_LIMIT');
  return sortedFiles(combined);
}
function addRetainedAssets(target, other, primary, combined) {
  for (const [name, hash] of Object.entries(combined)) {
    if (Object.hasOwn(primary, name)) continue;
    const bytes = regular(join(other, name), 100 * 1024 * 1024);
    requireThat(digest(bytes) === hash, 'RETAINED_ASSET_HASH');
    const destination = join(target, name);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
  }
  scan(target, { artifact: { files: combined } }, () => {}, false);
}
// Both roots are scratch copies. Neither the live baseline nor the original
// candidate is edited. Old entrypoints remain paired with their own assets on
// rollback; already-open candidate tabs can still fetch their hashed assets.
export function stageTransition(plan, baselineFiles, source, baselineSource, parent, evidence) {
  requireThat(isSha(evidence.planDigest) && isSha(evidence.baselineDigest), 'TRANSITION_EVIDENCE_REQUIRED');
  const candidateFiles = plan.artifact.files;
  const forward = retainedAssets(candidateFiles, baselineFiles);
  const reverse = retainedAssets(baselineFiles, candidateFiles);
  const output = mkdtempSync(join(directory(parent), 'pf-transition-review-'));
  try {
    const next = join(output, 'candidate');
    const previous = join(output, 'rollback');
    renameSync(stage(plan, source, output), next);
    renameSync(stage({ artifact: { files: baselineFiles } }, baselineSource, output, false), previous);
    addRetainedAssets(next, previous, candidateFiles, forward);
    addRetainedAssets(previous, next, baselineFiles, reverse);
    const receipt = {
      version: 1, status: 'REVIEW_ONLY_NOT_ACTIVATED', baseline: plan.baseline, candidate: plan.candidate,
      planSha256: evidence.planDigest, baselineManifestSha256: evidence.baselineDigest,
      database: { mode: 'retain', migrations: [] },
      roots: { candidate: forward, rollback: reverse }
    };
    writeFileSync(join(output, 'TRANSITION.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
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
    writeFileSync(join(src, 'sw.js'), 'sw.js');
    const prior = join(root, 'prior'); mkdirSync(prior);
    const oldFiles = Object.fromEntries(required.map(name => {
      const value = 'old-' + name; writeFileSync(join(prior, name), value); return [name, digest(value)];
    }));
    mkdirSync(join(prior, 'assets')); mkdirSync(join(src, 'assets'));
    writeFileSync(join(prior, 'assets/old-asset.js'), 'old');
    writeFileSync(join(src, 'assets/new-asset.js'), 'new');
    oldFiles['assets/old-asset.js'] = digest('old');
    const nextPlan = { ...plan, artifact: { algorithm: 'sha256', files: { ...files, 'assets/new-asset.js': digest('new') } } };
    const next = read(nextPlan);
    const baselinePath = join(root, 'baseline.json');
    const baselineBytes = JSON.stringify(oldFiles);
    writeFileSync(baselinePath, baselineBytes);
    const evidence = { planDigest: digest(readFileSync(planPath)), baselineDigest: digest(baselineBytes) };
    const old = loadBaselineManifest(baselinePath, evidence.baselineDigest);
    assert.throws(() => loadBaselineManifest(baselinePath, 'c'.repeat(64)), /BASELINE_MANIFEST_HASH_MISMATCH/);
    const transition = stageTransition(next, old, src, prior, root, evidence);
    const receipt = JSON.parse(readFileSync(join(transition, 'TRANSITION.json')));
    assert.equal(receipt.status, 'REVIEW_ONLY_NOT_ACTIVATED');
    assert.deepEqual(receipt.database, { mode: 'retain', migrations: [] });
    assert.equal(readFileSync(join(transition, 'candidate/index.html'), 'utf8'), 'index.html');
    assert.equal(readFileSync(join(transition, 'rollback/index.html'), 'utf8'), 'old-index.html');
    for (const tree of ['candidate', 'rollback']) {
      assert.equal(readFileSync(join(transition, tree, 'assets/old-asset.js'), 'utf8'), 'old');
      assert.equal(readFileSync(join(transition, tree, 'assets/new-asset.js'), 'utf8'), 'new');
    }
    assert.deepEqual(readdirSync(join(prior, 'assets')), ['old-asset.js']);
    assert.deepEqual(readdirSync(join(src, 'assets')), ['new-asset.js']);
    const beforeCollision = readdirSync(root).sort();
    assert.throws(() => stageTransition(next, { ...old, 'assets/new-asset.js': digest('different') }, src, prior, root, evidence), /SHARED_ASSET_COLLISION/);
    assert.deepEqual(readdirSync(root).sort(), beforeCollision);
    writeFileSync(join(prior, 'index.html'), 'tampered');
    assert.throws(() => stageTransition(next, old, src, prior, root, evidence), /ARTIFACT_HASH_OR_SIZE/);
    assert.deepEqual(readdirSync(root).sort(), beforeCollision);
    console.log('PASS: baseline identity, bidirectional retained assets, immutable source trees, collision refusal and transition cleanup');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--self-test' && process.argv.length === 3) selfTest();
  else if (process.argv[2] === '--transition') {
    const [, , , planPath, candidate, planDigest, source, baselinePath, baselineDigest, baselineSource, parent] = process.argv;
    requireThat(process.argv.length === 11, 'Usage: frontend-stage.mjs --transition PLAN CANDIDATE PLAN_SHA256 BUILD_DIR BASELINE_MANIFEST BASELINE_SHA256 BASELINE_DIR SCRATCH_PARENT');
    const plan = loadPlan(planPath, candidate, planDigest);
    const baselineFiles = loadBaselineManifest(baselinePath, baselineDigest);
    const output = stageTransition(plan, baselineFiles, source, baselineSource, parent, { planDigest, baselineDigest });
    console.log('REVIEW_TRANSITION_ONLY ' + output);
  }
  else {
    const [, , planPath, candidate, planDigest, source, parent] = process.argv;
    requireThat(process.argv.length === 7, 'Usage: frontend-stage.mjs PLAN CANDIDATE PLAN_SHA256 BUILD_DIR SCRATCH_PARENT');
    const output = stage(loadPlan(planPath, candidate, planDigest), source, parent);
    console.log('REVIEW_STAGE_ONLY ' + output);
  }
}
