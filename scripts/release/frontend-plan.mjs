// For an immutable, reviewed frontend candidate. This tool performs no writes to a host or database.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const baseline = '16ebf116a37290a68889267c1a88f8b75de00cb6';
const hash = data => createHash('sha256').update(data).digest('hex');
const root = fileURLToPath(new URL('../..', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

export function frontendPlan(candidate, directory) {
  if (!/^[a-f0-9]{40}$/.test(candidate) || git('rev-parse', candidate + '^{commit}') !== candidate) {
    throw Error('A full, available candidate commit is required.');
  }
  git('merge-base', '--is-ancestor', baseline, candidate);
  if (git('diff', '--name-only', baseline, candidate, '--', 'supabase/proposals', 'supabase/migrations')) {
    throw Error('Database changes require a separate reviewed migration plan.');
  }
  if (!lstatSync(directory).isDirectory()) throw Error('Expected an artifact directory.');
  const files = Object.create(null);
  function visit(path = '') {
    for (const entry of readdirSync(join(directory, path), { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
      const name = path + entry.name;
      if (!/^[A-Za-z0-9_./-]+$/.test(name) || entry.isSymbolicLink()) throw Error('Unsafe artifact path.');
      if (name === 'backup-tool' && entry.isDirectory()) continue;
      if (!/^(?:assets|icons)\/|^(?:index\.html|sw\.js|manifest\.webmanifest)$/.test(name + (entry.isDirectory() ? '/' : ''))) throw Error('Unexpected artifact path: ' + name);
      if (entry.isDirectory()) visit(name + '/');
      else if (entry.isFile()) files[name] = hash(readFileSync(join(directory, name)));
      else throw Error('Unsupported artifact file.');
    }
  }
  visit();
  for (const required of ['index.html','sw.js','manifest.webmanifest']) {
    if (!files[required]) throw Error('Missing required frontend artifact: ' + required);
  }
  const archive = 'scripts/release/verified/contabo-collaboration-v5.sh';
  const archiveHash = hash(readFileSync(join(root, archive)));
  if (archiveHash !== '1848f7f7a7aa282e31271111ad0429d0fb6935a1b2dcb3f838c8c12b1c82e1a8') throw Error('Verified V5 reference changed.');
  return {
    version: 1, baseline, candidate, artifact: { algorithm: 'sha256', files },
    database: { mode: 'retain', migrations: [] },
    rollback: { frontendCheckpoint: baseline, databaseMode: 'retain' },
    verifiedOperatorReference: { path: archive, sha256: archiveHash },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [, , candidate, directory] = process.argv;
  if (!directory) throw Error('Usage: frontend-plan.mjs <full-candidate-sha> <build-directory>');
  process.stdout.write(JSON.stringify(frontendPlan(candidate, directory), null, 2) + '\n');
}
