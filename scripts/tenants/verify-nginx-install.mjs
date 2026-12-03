// Real nginx process on disposable loopback ports; no business DNS or servers.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import http from 'node:http';
import {buildPackage,verifyPackage,renderNginx} from './package-site.mjs';
const tmp=mkdtempSync(join(tmpdir(),'pf-install-'));
const make=(id,name)=>{
 const config=join(tmp,id+'.json'),registry=join(tmp,'registry.json'),output=join(tmp,id);
 const t={tenantId:'gym-'+id,brandName:name+' Gym',appOrigin:'https://app.'+id+'.example',backendOrigin:'https://api.'+id+'.example',supportEmail:'support@'+id+'.example',ownerApprovalRef:'SYNTHETIC-CI-ONLY'};
 writeFileSync(config,JSON.stringify(t));writeFileSync(registry,'[]');
 buildPackage(output,{...process.env,PF_TENANT_STAGING_CONFIG:config,PF_TENANT_STAGING_REGISTRY:registry,PF_TENANT_PUBLIC_KEY:'sb_publishable_SYNTHETIC_'+id+'_123456789'});
 return {output,t,m:verifyPackage(output)};
};
const request=(port,host,path='/')=>new Promise((resolve,reject)=>{
 const req=http.request({hostname:'127.0.0.1',port,path,headers:{Host:host}},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));});
 req.setTimeout(5000,()=>req.destroy(Error('timeout')));req.on('error',reject);req.end();
});
let child;
try{
 const a=make('alpha','Alpha'),b=make('beta','Beta');
 const config=join(tmp,'nginx.conf');
 writeFileSync(config,'pid '+join(tmp,'nginx.pid')+';\nerror_log '+join(tmp,'nginx-error.log')+';\nworker_processes 1;\nevents {worker_connections 32;}\nhttp {include /etc/nginx/mime.types; default_type application/octet-stream;\n'+renderNginx(a.output,18443)+renderNginx(b.output,18444)+'}\n');
 execFileSync('nginx',['-t','-c',config,'-p',tmp],{stdio:'inherit'});
 child=spawn('nginx',['-c',config,'-p',tmp,'-g','daemon off;'],{stdio:'inherit'});
 await new Promise(r=>setTimeout(r,700));
 for(const [x,port,other] of [[a,18443,b],[b,18444,a]]){
   const host=new URL(x.t.appOrigin).hostname;
   const page=await request(port,host,'/?invite=synthetic-token');
   assert.equal(page.status,200);
   assert(page.body.toString().includes(x.t.brandName+' — Staging'));
   assert(!page.body.toString().includes(other.t.brandName));
   assert.equal(page.headers['cache-control'],'no-store');
   assert.equal(page.headers['referrer-policy'],'no-referrer');
   const js=x.m.files.find(f=>f.path.endsWith('.js'));
   const asset=await request(port,host,'/'+js.path);
   assert.equal(asset.status,200);
   assert.match(asset.headers['content-type'],/javascript/);
   assert.deepEqual(asset.body,readFileSync(join(x.output,'site',js.path)));
   assert.equal((await request(port,new URL(other.t.appOrigin).hostname)).status,421);
   for(const p of ['/backup-tool/index.html','/sw.js','/manifest.webmanifest','/manifest.json','/.env','/assets/missing.js'])assert.equal((await request(port,host,p)).status,404);
   console.log('PASS: '+x.t.tenantId+' verified portable package served by real nginx; foreign Host and legacy/private paths denied');
 }
 console.log('PASS: two independent static packages installed on disposable local server ports');
}finally{
 if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(r=>child.once('exit',r));}
 rmSync(tmp,{recursive:true,force:true});
}
