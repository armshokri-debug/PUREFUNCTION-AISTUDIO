import {describe,it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {makeManifest,verifyPackage,renderNginx} from './package-site.mjs';
function fixture(fn){
 const dir=mkdtempSync(join(tmpdir(),'tenant-package-'));
 try{
   const root=join(dir,'site');mkdirSync(join(root,'assets'),{recursive:true});
   const t={tenantId:'demo-gym',appOrigin:'https://app.demo.example',backendOrigin:'https://api.demo.example'};
   writeFileSync(join(root,'index.html'),'<html>STAGING — SYNTHETIC DATA ONLY</html>');
   writeFileSync(join(root,'assets','app.js'),JSON.stringify([t.appOrigin,t.backendOrigin,'Staging build blocked: wrong application origin.']));
   const revision='a'.repeat(40);
   const m=makeManifest(root,t,revision);
   writeFileSync(join(dir,'manifest.json'),JSON.stringify(m));
   fn({dir,root,t,revision,m});
 }finally{rmSync(dir,{recursive:true,force:true});}
}
describe('portable static tenant package',()=>{
 it('verifies exact contents and generates a loopback-only host-bound nginx configuration',()=>fixture(({dir,m})=>{
   expect(verifyPackage(dir)).toEqual(m);
   const conf=renderNginx(dir,18443);
   expect(conf).toContain('listen 127.0.0.1:18443 default_server;');
   expect(conf).toContain('server_name app.demo.example;');
   expect(conf).toContain('return 421;');
   expect(conf).toContain('Referrer-Policy "no-referrer"');
   expect(()=>renderNginx(dir,80)).toThrow();
 }));
 it('rejects altered, unexpected or missing files',()=>fixture(({dir,root})=>{
   writeFileSync(join(root,'assets','app.js'),'tampered');expect(()=>verifyPackage(dir)).toThrow();
   writeFileSync(join(root,'.env'),'private');expect(()=>verifyPackage(dir)).toThrow();
 }));
 it('rejects legacy routes, symlinks, and extra package files',()=>fixture(({dir,root})=>{
   writeFileSync(join(root,'sw.js'),'legacy');expect(()=>verifyPackage(dir)).toThrow();rmSync(join(root,'sw.js'));
   symlinkSync(join(root,'index.html'),join(root,'assets','linked.js'));expect(()=>verifyPackage(dir)).toThrow();rmSync(join(root,'assets','linked.js'));
   writeFileSync(join(dir,'secret.txt'),'private');expect(()=>verifyPackage(dir)).toThrow();
 }));
 it('rejects secret-key or foreign backend content and reused original origins',()=>fixture(({root,t,revision})=>{
   const a=join(root,'assets','app.js');
   writeFileSync(a,JSON.stringify([t.appOrigin,t.backendOrigin,'Staging build blocked: wrong application origin.','sb_secret_synthetic']));
   expect(()=>makeManifest(root,t,revision)).toThrow();
   expect(()=>makeManifest(root,{...t,appOrigin:'https://armshokri-debug.github.io'},revision)).toThrow();
 }));
});
