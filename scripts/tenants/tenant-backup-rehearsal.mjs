// Two genuinely independent disposable PostgreSQL containers. Real logical dumps
// and actual restores, plus synthetic binary media. No Supabase credentials,
// customer records, hosted connections or public artifacts.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sealBackup,recoverBackup} from './tenant-backup.mjs';
const root=mkdtempSync(join(tmpdir(),'tenant-db-backup-'));
const containers=[];
const docker=(args,input)=>execFileSync('docker',args,{input,stdio:[input===undefined?'ignore':'pipe','pipe','pipe'],timeout:120000,maxBuffer:32*1024*1024});
const db=(c,d,sql)=>docker(['exec',c,'psql','-X','-v','ON_ERROR_STOP=1','-U','postgres','-d',d,'-Atc',sql]).toString().trim();
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function start(id){
  const c='pf-tenant-backup-'+id+'-'+randomUUID().slice(0,8);
  const pw=randomBytes(32).toString('hex');
  containers.push(c);
  docker(['run','-d','--name',c,'--network','none','-e','POSTGRES_PASSWORD='+pw,'postgres:17']);
  let ready=false;
  for(let i=0;i<60;i++){
    try {
      // The official image briefly starts a socket-only initialization server.
      // It is stopped before the final postgres process replaces the entrypoint.
      // Require final PID 1 plus a TCP-ready listener and an actual SQL query.
      if(docker(['exec',c,'cat','/proc/1/comm']).toString().trim()!=='postgres'){
        await delay(500);continue;
      }
      docker(['exec',c,'pg_isready','-h','127.0.0.1','-p','5432','-U','postgres','-d','postgres']);
      if(db(c,'postgres','SELECT 1')==='1'){ready=true;break;}
    }catch{}
    await delay(500);
  }
  assert(ready,'Final disposable PostgreSQL server did not become ready');
  console.log('PASS: final PostgreSQL process ready for '+id);
  return c;
}
async function prepare(id){
  const tenant={tenantId:'gym-'+id,brandName:id+' Gym',appOrigin:'https://app.'+id+'.example',backendOrigin:'https://api.'+id+'.example',supportEmail:'support@'+id+'.example',ownerApprovalRef:'SYNTHETIC-CI-ONLY'};
  const key=randomBytes(32).toString('hex'),c=await start(id);
  db(c,'postgres',"CREATE TABLE clients(id text PRIMARY KEY, name text NOT NULL); CREATE TABLE workouts(id text PRIMARY KEY, client_id text REFERENCES clients(id), result integer NOT NULL); INSERT INTO clients VALUES ('client-"+id+"','"+id+" only'); INSERT INTO workouts VALUES ('workout-"+id+"','client-"+id+"',12);");
  const payload=join(root,id+'-source');mkdirSync(join(payload,'storage'),{recursive:true});
  const media=randomBytes(65536);
  // One read-only logical snapshot, from the exact isolated source container.
  const dump=docker(['exec','-e','PGOPTIONS=-c default_transaction_read_only=on',c,'pg_dump','-U','postgres','-d','postgres','--format=custom','--schema=public','--no-owner']);
  writeFileSync(join(payload,'db.dump'),dump);
  writeFileSync(join(payload,'storage','sample.bin'),media);
  const archive=join(root,id+'-encrypted');
  await sealBackup({tenant,key,payload,output:archive});
  rmSync(payload,{recursive:true,force:true});
  return {tenant,key,c,media,archive,id};
}
try{
  const a=await prepare('alpha'),b=await prepare('beta');
  const wrong=join(root,'wrong');
  await assert.rejects(recoverBackup({tenant:a.tenant,key:a.key,archive:b.archive,output:wrong}));
  await assert.rejects(recoverBackup({tenant:b.tenant,key:a.key,archive:b.archive,output:wrong}));
  await assert.rejects(recoverBackup({tenant:b.tenant,key:a.key,archive:a.archive,output:wrong}));
  assert(!existsSync(wrong));
  console.log('PASS: cross-business archive, wrong key and tenant context substitution denied');
  for(const x of [a,b]){
    // Restore into a third/fourth fresh container; no use of the original DB.
    const target=await start(x.id+'-restore');
    const output=join(root,x.id+'-recovered');
    await recoverBackup({tenant:x.tenant,key:x.key,archive:x.archive,output});
    // The standard PostgreSQL template already contains public. Preserve it,
    // reject a nonempty destination, and omit only its CREATE SCHEMA TOC entry.
    // Do not drop schemas, use --clean, or suppress any restore error.
    assert.equal(db(target,'postgres',"SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'"),'0','Restore destination is not empty');
    const dump=readFileSync(join(output,'db.dump'));
    const toc=docker(['exec','-i',target,'pg_restore','--list'],dump).toString().split('\n');
    const isPublicSchema=line=>/^\d+;\s+\d+\s+\d+\s+SCHEMA - public\s/.test(line);
    assert.equal(toc.filter(isPublicSchema).length,1,'Expected exactly one public schema definition in synthetic dump');
    const selected=toc.filter(line=>!isPublicSchema(line)).join('\n');
    const listPath='/tmp/pf-restore-'+randomUUID()+'.list';
    docker(['exec','-i',target,'tee',listPath],Buffer.from(selected));
    docker(['exec','-i',target,'pg_restore','-U','postgres','-d','postgres','--exit-on-error','--single-transaction','--no-owner','--use-list='+listPath],dump);
    assert.equal(db(target,'postgres',"SELECT count(*) FROM pg_constraint WHERE conrelid='public.workouts'::regclass AND contype='f'"),'1','Foreign key was not restored');
    assert.equal(db(target,'postgres','SELECT id||chr(58)||name FROM clients'),'client-'+x.id+':'+x.id+' only');
    assert.equal(db(target,'postgres','SELECT client_id||chr(58)||result FROM workouts'),'client-'+x.id+':12');
    assert.deepEqual(readFileSync(join(output,'storage','sample.bin')),x.media);
    console.log('PASS: '+x.tenant.tenantId+' database and media restored to separate empty environment with exact synthetic data');
  }
}finally{
  for(const c of containers.reverse())try{docker(['rm','-f','-v',c]);}catch{}
  rmSync(root,{recursive:true,force:true});
}
