import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { isIOSMode, validateIOSBuildEnv, transformIOSHtml } from './native-build-policy.mjs';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const key = 'sb_publishable_syntheticTest';
const valid = { VITE_SUPABASE_URL: 'https://qa.example.invalid', VITE_SUPABASE_ANON_KEY: key };
const jwt = role => 'header.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.signature';
test('normal web build is unchanged', () => {
  assert.equal(isIOSMode('production'), false);
  assert.equal(transformIOSHtml(html, 'production'), html);
  assert.doesNotThrow(() => validateIOSBuildEnv('production', valid));
});
test('demo must be completely offline from auth/data services', () => {
  assert.doesNotThrow(() => validateIOSBuildEnv('ios-demo', {}));
  for (const env of [valid, { VITE_SUPABASE_URL: valid.VITE_SUPABASE_URL }, { VITE_SUPABASE_ANON_KEY: key }]) {
    assert.throws(() => validateIOSBuildEnv('ios-demo', env), /must not have a backend/);
  }
});
test('cloud accepts explicit HTTPS and a publishable or legacy anon key', () => {
  assert.doesNotThrow(() => validateIOSBuildEnv('ios-cloud', valid));
  assert.doesNotThrow(() => validateIOSBuildEnv('ios-cloud', { ...valid, VITE_SUPABASE_ANON_KEY: jwt('anon') }));
});
test('reject missing, non-HTTPS, credential-bearing, retired and query-bearing URLs', () => {
  for (const url of ['', 'http://qa.example.invalid', 'https://u:p@qa.example.invalid',
    'https://rugwzvztweiffprkxfdc.supabase.co', 'https://qa.example.invalid?secret=bad',
    'https://qa.example.invalid#secret']) {
    assert.throws(() => validateIOSBuildEnv('ios-cloud', { ...valid, VITE_SUPABASE_URL: url }), /HTTPS API URL/);
  }
});
test('reject missing, unrecognized, secret and service-role keys without printing them', () => {
  for (const k of ['', 'anon', 'sb_secret_syntheticSecret', jwt('service_role')]) {
    assert.throws(() => validateIOSBuildEnv('ios-cloud', { ...valid, VITE_SUPABASE_ANON_KEY: k }), e => {
      assert.match(e.message, /publishable key/);
      if (k.length > 4) assert.ok(!e.message.includes(k));
      return true;
    });
  }
});
test('no unreviewed native telemetry endpoint', () => {
  assert.throws(() => validateIOSBuildEnv('ios-cloud', { ...valid, VITE_ERROR_ENDPOINT: 'https://qa.example.invalid' }), /privacy audit/);
  assert.throws(() => validateIOSBuildEnv('ios-demo', { VITE_ERROR_ENDPOINT: 'https://qa.example.invalid' }), /privacy audit/);
});
test('native viewport is zoomable, marked, and removes PWA-only and external font hints', () => {
  for (const mode of ['ios-demo','ios-cloud']) {
    const result = transformIOSHtml(html, mode);
    assert.ok(result.includes('name="pf-native-build" content="' + mode + '"'));
    assert.ok(result.includes('viewport-fit=cover'));
    assert.doesNotMatch(result, /user-scalable=no|maximum-scale=1.0|rel="manifest"|fonts\.googleapis|fonts\.gstatic|mobile-web-app-capable/);
  }
});
test('unexpected HTML change stops transformation instead of guessing', () => {
  assert.throws(() => transformIOSHtml('<head></head>', 'ios-demo'), /Unexpected HTML/);
});
