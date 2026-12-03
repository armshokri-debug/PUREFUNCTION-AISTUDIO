import {describe,it,expect} from 'vitest';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {validateRegistry,tokenHash,authenticate,signReport,assessStatus,visibleStatuses} from './ops-core.mjs';
import {createOpsServer} from './ops-server.mjs';
const now=Date.parse('2026-12-03T17:00:00.000Z');
const iso=n=>new Date(n).toISOString();
function fixture(){
 const revision='a'.repeat(40), token=randomBytes(32).toString('hex');
 const pair=()=>generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}});
 const a=pair(),b=pair();
 const tenant=(id,k)=>({tenantId:'gym-'+id,label:id+' Gym',reporterPublicKey:k.publicKey,approvedRevision:revision,accessExpiresAt:iso(now+86400000)});
 const alpha=tenant('alpha',a),beta=tenant('beta',b);
 const op={operatorId:'tech-one',tokenHash:tokenHash(token),tenantIds:[alpha.tenantId],expiresAt:iso(now+86400000)};
 const registry={tenants:[alpha,beta],operators:[op]};
 const report={tenantId:alpha.tenantId,observedAt:iso(now),revision,app:'ok',database:'ok',storage:'ok',mail:'ok',backupAt:iso(now-3600000),restoreAt:iso(now-86400000)};
 const envelope=signReport(report,a.privateKey);
 const auth='Basic '+Buffer.from(op.operatorId+':'+token).toString('base64');
 return {a,b,alpha,beta,registry,op,report,envelope,auth};
}
describe('private technical operations',()=>{
 it('enforces explicit scope, unique credentials and current owner authorization',()=>{
  const f=fixture();expect(validateRegistry(f.registry)).toBe(f.registry);
  expect(authenticate(f.registry,f.auth,now)).toBe(f.op);
  expect(authenticate(f.registry,'Basic bad',now)).toBeNull();
  expect(authenticate(f.registry,f.auth,now+86400000)).toBeNull();
  expect(visibleStatuses(f.registry,f.op,()=>f.envelope,now).map(t=>t.tenantId)).toEqual(['gym-alpha']);
  expect(visibleStatuses(f.registry,f.op,()=>f.envelope,now+86400000)).toEqual([]);
  expect(()=>validateRegistry({...f.registry,tenants:[f.alpha,{...f.beta,reporterPublicKey:f.alpha.reporterPublicKey}]})).toThrow();
 });
 it('rejects forged, substituted, stale and incomplete reports without optimistic status',()=>{
  const f=fixture();expect(assessStatus(f.alpha,f.envelope,now).state).toBe('healthy');
  expect(assessStatus(f.beta,f.envelope,now).state).toBe('unverified');
  expect(assessStatus(f.alpha,{...f.envelope,report:{...f.report,app:'down'}},now).state).toBe('unverified');
  expect(assessStatus(f.alpha,f.envelope,now+16*60000).state).toBe('stale');
  expect(assessStatus(f.alpha,signReport({...f.report,backupAt:null},f.a.privateKey),now).state).toBe('attention');
  expect(assessStatus(f.alpha,signReport({...f.report,revision:'b'.repeat(40)},f.a.privateKey),now).version).toBe('mismatch');
  expect(assessStatus(f.alpha,signReport({...f.report,observedAt:iso(now+60000)},f.a.privateKey),now).state).toBe('unverified');
  expect(()=>signReport({...f.report,clients:['private']},f.a.privateKey)).toThrow();
 });
 it('serves real authenticated HTTP, audits reads, revokes access and rejects mutations',async()=>{
  const f=fixture(),dir=mkdtempSync(join(tmpdir(),'pf-ops-test-'));
  const registryFile=join(dir,'registry.json'),reportsDir=join(dir,'reports'),auditFile=join(dir,'audit.jsonl');
  const write=(file,value)=>writeFileSync(file,JSON.stringify(value),{mode:0o600});
  mkdirSync(reportsDir,{mode:0o700});write(registryFile,f.registry);write(join(reportsDir,'gym-alpha.json'),f.envelope);
  const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
  const server=createOpsServer({port,registryFile,reportsDir,auditFile,clock:()=>now});
  try{
    await new Promise((r,j)=>{server.once('error',j);server.listen(port,'127.0.0.1',r);});
    const url='http://127.0.0.1:'+port,headers={Authorization:f.auth};
    expect((await fetch(url)).status).toBe(401);
    const ok=await fetch(url,{headers});
    expect(ok.status).toBe(200);expect(ok.headers.get('cache-control')).toBe('no-store');
    const html=await ok.text();expect(html).toContain('alpha Gym');expect(html).not.toContain('beta Gym');expect(html).not.toContain(f.op.tokenHash);
    expect((await fetch(url,{method:'POST',headers})).status).toBe(404);
    expect((await fetch(url,{headers:{...headers,'Sec-Fetch-Site':'cross-site'}})).status).toBe(403);
    write(registryFile,{...f.registry,operators:[]});
    expect((await fetch(url,{headers})).status).toBe(401);
    const log=readFileSync(auditFile,'utf8');expect(log).toContain('dashboard_view');expect(log).toContain('access_denied');expect(log).not.toContain(f.auth);
  }finally{await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});}
 },15000);
});
