// Separate local-only technical operations console. No customer data, provider
// credentials, remote commands or app authentication bypasses are supported.
import assert from 'node:assert/strict';
import {createHash,createPublicKey,createPrivateKey,sign,verify,timingSafeEqual} from 'node:crypto';
import {readFileSync,lstatSync,openSync,closeSync,writeSync,fstatSync,constants} from 'node:fs';
import {join} from 'node:path';

const ID=/^[a-z][a-z0-9-]{2,39}$/;
const HEX=/^[a-f0-9]{64}$/;
const SHA=/^[a-f0-9]{40}$/;
const MAX_AGE=15*60*1000;
const MAX_BACKUP_AGE=26*60*60*1000;
const exact=(x,fields)=>{assert(x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join(',')===fields.slice().sort().join(','),'Unexpected or missing fields');};
const id=x=>{assert(typeof x==='string'&&ID.test(x),'Invalid identifier');return x;};
const timestamp=x=>{assert(typeof x==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x,'Invalid timestamp');return x;};
const optionalTime=x=>x===null?null:timestamp(x);
const text=x=>{assert(typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=80&&!/[\u0000-\u001f\u007f<>]/.test(x),'Invalid display label');return x;};
const key=x=>{assert(typeof x==='string'&&x.length<=512,'Invalid reporter key');const p=createPublicKey(x);assert(p.asymmetricKeyType==='ed25519','Ed25519 public key required');return p;};
export const tokenHash=token=>createHash('sha256').update(token).digest('hex');
export function validateRegistry(r){
  exact(r,['tenants','operators']);
  assert(Array.isArray(r.tenants)&&r.tenants.length<=1000&&Array.isArray(r.operators)&&r.operators.length<=100,'Invalid registry');
  const ids=new Set(),keys=new Set(),operators=new Set(),hashes=new Set();
  for(const t of r.tenants){
    exact(t,['tenantId','label','reporterPublicKey','approvedRevision','accessExpiresAt']);
    id(t.tenantId);text(t.label);timestamp(t.accessExpiresAt);
    assert(typeof t.approvedRevision==='string'&&SHA.test(t.approvedRevision),'Invalid approved revision');
    const fp=key(t.reporterPublicKey).export({format:'der',type:'spki'}).toString('base64');
    assert(!ids.has(t.tenantId)&&!keys.has(fp),'Duplicate tenant or reporter key');ids.add(t.tenantId);keys.add(fp);
  }
  for(const o of r.operators){
    exact(o,['operatorId','tokenHash','tenantIds','expiresAt']);
    id(o.operatorId);timestamp(o.expiresAt);
    assert(typeof o.tokenHash==='string'&&HEX.test(o.tokenHash),'Invalid operator credential hash');
    assert(!operators.has(o.operatorId)&&!hashes.has(o.tokenHash),'Duplicate operator or credential');operators.add(o.operatorId);hashes.add(o.tokenHash);
    assert(Array.isArray(o.tenantIds)&&o.tenantIds.every(t=>ids.has(t))&&new Set(o.tenantIds).size===o.tenantIds.length,'Invalid operator scope');
  }
  return r;
}
export function authenticate(registry,authorization,now=Date.now()){
  const m=typeof authorization==='string'&&authorization.length<512&&authorization.match(/^Basic ([A-Za-z0-9+/=]+)$/);
  if(!m)return null;
  const decoded=Buffer.from(m[1],'base64').toString('utf8');
  const parts=decoded.split(':');
  if(parts.length!==2||!ID.test(parts[0])||!HEX.test(parts[1]))return null;
  const op=registry.operators.find(o=>o.operatorId===parts[0]);
  const actual=Buffer.from(tokenHash(parts[1]),'hex');
  const expected=Buffer.from(op?.tokenHash??'0'.repeat(64),'hex');
  if(!timingSafeEqual(actual,expected)||!op||Date.parse(op.expiresAt)<=now)return null;
  return op;
}
export function validateReport(report){
  exact(report,['tenantId','observedAt','revision','app','database','storage','mail','backupAt','restoreAt']);
  id(report.tenantId);timestamp(report.observedAt);
  assert(typeof report.revision==='string'&&SHA.test(report.revision),'Invalid deployed revision');
  for(const c of ['app','database','storage','mail'])assert(['ok','degraded','down','unknown'].includes(report[c]),'Invalid service status');
  for(const field of ['backupAt','restoreAt']){
    optionalTime(report[field]);
    assert(report[field]===null||Date.parse(report[field])<=Date.parse(report.observedAt),'Invalid evidence timestamp');
  }
  // Serialize fixed fields in fixed order; only these fields may be signed.
  return {tenantId:report.tenantId,observedAt:report.observedAt,revision:report.revision,app:report.app,database:report.database,storage:report.storage,mail:report.mail,backupAt:report.backupAt,restoreAt:report.restoreAt};
}
const bytes=r=>Buffer.from(JSON.stringify(['pf-ops-status-v1',validateReport(r)]),'utf8');
export function signReport(report,privateKey){
  const k=createPrivateKey(privateKey);assert(k.asymmetricKeyType==='ed25519','Ed25519 private key required');
  const validated=validateReport(report);
  return {report:validated,signature:sign(null,bytes(validated),k).toString('base64')};
}
export function assessStatus(tenant,envelope,now=Date.now()){
  if(!envelope)return {state:'unknown',reason:'No report'};
  try{
    exact(envelope,['report','signature']);
    const r=validateReport(envelope.report);
    assert(r.tenantId===tenant.tenantId,'Wrong tenant');
    assert(typeof envelope.signature==='string'&&/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature),'Invalid signature encoding');
    assert(verify(null,bytes(r),key(tenant.reporterPublicKey),Buffer.from(envelope.signature,'base64')),'Invalid signature');
    const age=now-Date.parse(r.observedAt);
    assert(age>=-30000,'Report from future');
    if(age>MAX_AGE)return {state:'stale',reason:'Report older than 15 minutes',observedAt:r.observedAt};
    const backup=r.backupAt===null?'unknown':now-Date.parse(r.backupAt)>MAX_BACKUP_AGE?'overdue':'recent';
    const version=r.revision===tenant.approvedRevision?'approved':'mismatch';
    const services=[r.app,r.database,r.storage,r.mail];
    const state=services.includes('down')?'down':services.every(s=>s==='ok')&&backup==='recent'&&version==='approved'?'healthy':'attention';
    return {state,observedAt:r.observedAt,revision:r.revision,version,backup,backupAt:r.backupAt,restoreAt:r.restoreAt,app:r.app,database:r.database,storage:r.storage,mail:r.mail};
  }catch{return {state:'unverified',reason:'Invalid report or signature'};}
}
export function visibleStatuses(registry,operator,readReport,now=Date.now()){
  return registry.tenants.filter(t=>operator.tenantIds.includes(t.tenantId)&&Date.parse(t.accessExpiresAt)>now).map(t=>{
    let status;
    try{status=assessStatus(t,readReport(t.tenantId),now);}catch{status={state:'unverified',reason:'Report unreadable'};}
    return {tenantId:t.tenantId,label:t.label,approvedRevision:t.approvedRevision,...status};
  });
}
export function readPrivateJson(file,maxBytes=1024*1024){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const s=fstatSync(fd);
    assert(s.isFile()&&(s.mode&0o077)===0&&s.size<=maxBytes,'Private regular file required');
    if(typeof process.getuid==='function')assert(s.uid===process.getuid(),'Incorrect file owner');
    return JSON.parse(readFileSync(fd,'utf8'));
  }finally{closeSync(fd);}
}
export function readPrivateReport(dir,tenantId){
  id(tenantId);
  try{return readPrivateJson(join(dir,tenantId+'.json'),16384);}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export function appendAudit(file,event){
  const fd=openSync(file,constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{
    const s=fstatSync(fd);
    assert(s.isFile()&&(s.mode&0o077)===0&&s.nlink===1,'Private audit file required');
    if(typeof process.getuid==='function')assert(s.uid===process.getuid(),'Incorrect audit owner');
    writeSync(fd,JSON.stringify(event)+'\n');
  }finally{closeSync(fd);}
}
