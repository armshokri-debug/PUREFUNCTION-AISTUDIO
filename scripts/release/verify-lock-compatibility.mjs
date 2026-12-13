import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [, , baselineFile, candidateFile] = process.argv;
assert(baselineFile && candidateFile, 'Usage: verify-lock-compatibility.mjs BASELINE_LOCK CANDIDATE_LOCK');
const load = (filename) => JSON.parse(readFileSync(filename, 'utf8'));
const { packages: baseline, ...baselineMetadata } = load(baselineFile);
const { packages: candidate, ...candidateMetadata } = load(candidateFile);

assert.deepEqual(candidateMetadata, baselineMetadata, 'Lockfile metadata changed');
assert.equal(candidateMetadata.lockfileVersion, 3);
assert.deepEqual(candidate[''], baseline[''], 'Direct dependencies changed');

for (const [path, original] of Object.entries(baseline)) {
  if (!path) continue;
  const updated = candidate[path];
  assert(updated, 'Existing lockfile package removed: ' + path);
  // Fill formerly absent registry metadata. The existing pins and dependency
  // declarations still govern the baseline's dependency graph.
  const { resolved, integrity, ...record } = updated;
  assert.deepEqual(record, Object.fromEntries(Object.entries(original)
    .filter(([field]) => field !== 'resolved' && field !== 'integrity')), 'Existing dependency changed: ' + path);
  if (original.resolved !== undefined) assert.equal(resolved, original.resolved, path);
  if (original.integrity !== undefined) assert.equal(integrity, original.integrity, path);
}

function resolve(owner, name) {
  let prefix = owner;
  while (prefix) {
    const nested = prefix + '/node_modules/' + name;
    if (Object.hasOwn(candidate, nested)) return nested;
    prefix = prefix.slice(0, prefix.lastIndexOf('node_modules/')).replace(/\/$/, '');
  }
  const path = 'node_modules/' + name;
  return Object.hasOwn(candidate, path) ? path : undefined;
}

const additions = new Set(Object.keys(candidate).filter((path) => !Object.hasOwn(baseline, path)));
const accountedFor = new Set();
function visitOptional(owner, edges) {
  for (const name of Object.keys(edges ?? {})) {
    const path = resolve(owner, name);
    assert(path, 'Missing optional lockfile entry: ' + owner + ' → ' + name);
    if (!additions.has(path) || accountedFor.has(path)) continue;
    accountedFor.add(path);
    const dependency = candidate[path];
    visitOptional(path, dependency.dependencies);
    visitOptional(path, dependency.optionalDependencies);
    visitOptional(path, dependency.peerDependencies);
  }
}
for (const [owner, record] of Object.entries(baseline)) visitOptional(owner, record.optionalDependencies);
assert.deepEqual(accountedFor, additions, 'New entries must be reachable through existing optional dependencies');

for (const [path, record] of Object.entries(candidate)) {
  if (!path) continue;
  const name = path.split('node_modules/').at(-1);
  assert.match(name, /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/);
  assert.match(record.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  const basename = name.split('/').at(-1);
  assert.equal(record.resolved, 'https://registry.npmjs.org/' + name + '/-/' + basename + '-' + record.version + '.tgz', path);
  assert.match(record.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, path);
  if (additions.has(path)) assert.equal(record.optional, true, 'New required package: ' + path);
}
console.log('PASS: existing dependency pins intact; ' + additions.size + ' optional entries; registry tarballs and SHA-512 locked');
