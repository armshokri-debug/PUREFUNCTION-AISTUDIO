/**
 * CI acceptance for the actual Vite output. All cloud inputs are synthetic or
 * empty and output is a disposable directory outside the worktree. No npm
 * installation, Capacitor native generation, account operation or signing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const vite = path.join(root, 'node_modules/vite/bin/vite.js');
const stage = fileURLToPath(new URL('./stage-ios.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ios-build-'));
const baseEnv = {
  ...process.env,
  // Explicit process env overrides any inherited project .env inputs.
  VITE_SUPABASE_URL: '',
  VITE_SUPABASE_ANON_KEY: '',
  VITE_ERROR_ENDPOINT: '',
};
function run(script, args, env) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root, env, stdio: 'inherit', timeout: 180_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error('Isolated iOS build or staging check failed.');
}
try {
  for (const mode of ['ios-demo', 'ios-cloud']) {
    const dest = path.join(tmp, mode);
    const stageDest = path.join(tmp, mode + '-stage');
    const env = mode === 'ios-cloud'
      ? { ...baseEnv, VITE_SUPABASE_URL: 'https://mock.supabase.co', VITE_SUPABASE_ANON_KEY: 'sb_publishable_synthetic_build_only' }
      : baseEnv;
    run(vite, ['build', '--mode', mode, '--base=/', '--outDir', dest, '--emptyOutDir'], env);
    run(stage, [dest, stageDest, 'com.purefunctionfitness.training', '8.7.2',
      ...(mode === 'ios-cloud' ? ['--allow-isolated-cloud'] : [])], baseEnv);
    const config = JSON.parse(fs.readFileSync(path.join(stageDest, 'capacitor.config.json'), 'utf8'));
    assert.equal(config.webDir, 'www');
    assert.ok(!config.server, 'Do not embed a remote website URL or allowNavigation configuration.');
    assert.ok(!fs.existsSync(path.join(stageDest, 'www/sw.js')));
    assert.ok(!fs.existsSync(path.join(stageDest, 'www/backup-tool')));
    const index = fs.readFileSync(path.join(stageDest, 'www/index.html'), 'utf8');
    assert.match(index, new RegExp('name="pf-native-build" content="' + mode + '"'));
    assert.doesNotMatch(index, /user-scalable=no|maximum-scale=1\.0|fonts\.googleapis|fonts\.gstatic|rel="manifest"/);
    console.log('PASS: actual isolated ' + mode + ' Vite build and local Capacitor staging.');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
