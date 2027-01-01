import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const script = fileURLToPath(new URL('./stage-ios.mjs', import.meta.url));
const testId = 'com.purefunctionfitness.training';
function fixture(t, mode='ios-demo') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ios-test-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const dist = path.join(root,'dist');
  fs.mkdirSync(path.join(dist,'assets'), {recursive:true});
  fs.writeFileSync(path.join(dist,'index.html'), '<html><head><meta name="pf-native-build" content="' + mode + '"></head><body></body></html>');
  fs.writeFileSync(path.join(dist,'assets/app.js'),'/* synthetic fixture */');
  fs.writeFileSync(path.join(dist,'assets/app.js.map'),'{}');
  fs.writeFileSync(path.join(dist,'sw.js'),'/* excluded */');
  fs.writeFileSync(path.join(dist,'manifest.webmanifest'),'{}');
  fs.mkdirSync(path.join(dist,'backup-tool'));
  fs.writeFileSync(path.join(dist,'backup-tool/index.html'),'not part of native app');
  const target = path.join(root,'stage');
  const run = (...args) => spawnSync(process.execPath,[script,dist,target,testId,...args],{encoding:'utf8'});
  return {root,dist,target,run};
}
test('local bundle, exact versions, marker, icon, no remote server config', t=>{
  const {target,run}=fixture(t);
  const r=run(); assert.equal(r.status,0,r.stderr);
  const config=JSON.parse(fs.readFileSync(path.join(target,'capacitor.config.json')));
  assert.deepEqual(config,{appId:testId,appName:'Pure Function Training',webDir:'www'});
  const pkg=JSON.parse(fs.readFileSync(path.join(target,'package.json')));
  assert.equal(pkg.dependencies['@capacitor/core'],'8.7.2');
  assert.equal(pkg.dependencies['@capacitor/ios'],'8.7.2');
  assert.equal(pkg.devDependencies['@capacitor/cli'],'8.7.2');
  for(const file of ['www/index.html','www/assets/app.js','branding/AppIcon-1024.png','PROTOTYPE-ONLY.txt']) assert.ok(fs.existsSync(path.join(target,file)));
  for(const file of ['www/sw.js','www/manifest.webmanifest','www/backup-tool','www/assets/app.js.map']) assert.ok(!fs.existsSync(path.join(target,file)));
});
test('does not overwrite an existing stage', t=>{
  const {target,run}=fixture(t);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target,'keep'),'original');
  assert.notEqual(run().status,0);
  assert.equal(fs.readFileSync(path.join(target,'keep'),'utf8'),'original');
});
test('rejects a regular website build or non-accessible markup', t=>{
  const {dist,run}=fixture(t);
  fs.writeFileSync(path.join(dist,'index.html'),'<html><head></head></html>');
  assert.notEqual(run().status,0);
  fs.writeFileSync(path.join(dist,'index.html'),'<html><head><meta name="pf-native-build" content="ios-demo"><meta content="user-scalable=no"></head></html>');
  assert.notEqual(run().status,0);
});
test('rejects credential files and symlinks', t=>{
  const {dist,run,root}=fixture(t);
  fs.writeFileSync(path.join(dist,'.env'),'synthetic');
  assert.notEqual(run().status,0);
  fs.rmSync(path.join(dist,'.env'));
  fs.writeFileSync(path.join(root,'private'),'synthetic');
  fs.symlinkSync(path.join(root,'private'),path.join(dist,'link'));
  assert.notEqual(run().status,0);
});
test('cloud mode requires an explicit stage-only gate', t=>{
  const {run}=fixture(t,'ios-cloud');
  assert.notEqual(run().status,0);
  assert.equal(run('8.7.2','--allow-isolated-cloud').status,0);
});
test('reject non-reviewed dependency version', t=>{
  const {run}=fixture(t);
  assert.notEqual(run('8.0.0').status,0);
});
test('icon installer preserves the Xcode single universal catalog format', t=>{
  const {target,run}=fixture(t);
  assert.equal(run().status,0);
  const catalog=path.join(target,'ios/App/App/Assets.xcassets/AppIcon.appiconset');
  fs.mkdirSync(catalog,{recursive:true});
  fs.writeFileSync(path.join(catalog,'Contents.json'),JSON.stringify({images:[{idiom:'universal',platform:'ios',size:'1024x1024',filename:'AppIcon.png'}],info:{version:1}}));
  const r=spawnSync(process.execPath,[path.join(target,'install-icon.mjs')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(catalog,'AppIcon.png')),fs.readFileSync(path.join(target,'branding/AppIcon-1024.png')));
});
