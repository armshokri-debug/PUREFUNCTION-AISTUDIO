// Independent, offline tenant backup envelope. Uses the existing tested PFBK1
// AES-256-GCM/scrypt implementation. No remote I/O, scheduling or DB mutation.
// Input must be a trusted export made for the approved tenant.
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,readdirSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,renameSync,rmSync,realpathSync,linkSync} from 'node:fs';
import {resolve,dirname,join,relative,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {validateTenantConfig} from './validate-config.mjs';
import backup from '../backup/backup-lib.cjs';
const {encryptFile,decryptFile,sha256File}=backup;
const FORMAT='pf-tenant-backup-v1';
const MAX_FILES=100000;
const HEX64=/^[a-f0-9]{64}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SAFE_PART=/^[^/\\\u0000-\u001f\u007f]+$/u;
function safeRelative(p){
  return typeof p==='string'&&p.length<=4096&&p.split('/').every(s=>SAFE_PART.test(s)&&s!=='.'&&s!=='..'&&s.length<=255);
}
function tenantContext(tenant){
  const t=validateTenantConfig(tenant);
  return {tenantId:t.tenantId,appOrigin:t.appOrigin,backendOrigin:t.backendOrigin};
}
function keyBytes(key){
  assert(typeof key==='string'&&HEX64.test(key)&&new Set(key.match(/../g)).size>=16,'Use an independently generated 32-byte random key in lowercase hex');
  return Buffer.from(key,'hex');
}
function derive(key,context,id,part){
  return createHmac('sha256',keyBytes(key)).update(JSON.stringify([FORMAT,context.tenantId,context.appOrigin,context.backendOrigin,id,part])).digest('hex');
}
function requireDirectory(path){
  const s=lstatSync(path);assert(s.isDirectory()&&!s.isSymbolicLink(),'Invalid directory or symbolic link');
}
function requireFile(path){
  const s=lstatSync(path);assert(s.isFile()&&!s.isSymbolicLink(),'Invalid file or symbolic link');return s;
}
function collect(root){
  requireDirectory(root);
  const items=[];
  function walk(dir){
    for(const entry of readdirSync(dir).sort()){
      const path=join(dir,entry),p=relative(root,path).split(sep).join('/');
      assert(safeRelative(p),'Unsafe payload path');
      const s=lstatSync(path);
      assert(!s.isSymbolicLink(),'Symbolic links forbidden');
      if(s.isDirectory())walk(path);
      else {
        assert(s.isFile(),'Non-regular payload file');
        items.push({path:p,source:path,bytes:s.size});
        assert(items.length<=MAX_FILES,'Too many payload files');
      }
    }
  }
  walk(root);assert(items.length>0,'Empty backup payload');
  return items.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
function newDestination(output,source){
  const out=resolve(output),parent=dirname(out);
  requireDirectory(parent);
  const canonicalParent=realpathSync(parent);
  assert(!existsSync(out),'Destination already exists');
  const canonicalOut=join(canonicalParent,out.split(sep).at(-1));
  assert(canonicalOut!==source&&!canonicalOut.startsWith(source+sep),'Destination may not be inside source');
  return {out:canonicalOut,parent:canonicalParent};
}
const blobName=i=>String(i).padStart(6,'0')+'.enc';
function validateManifest(m,context,id){
  assert(m&&m.format===FORMAT&&m.backupId===id,'Invalid backup identity');
  assert.deepEqual(m.tenant,context,'Backup belongs to another tenant');
  assert(typeof m.createdAt==='string'&&Number.isFinite(Date.parse(m.createdAt)),'Invalid backup timestamp');
  assert(Array.isArray(m.files)&&m.files.length>0&&m.files.length<=MAX_FILES,'Invalid file inventory');
  const paths=new Set();
  for(let i=0;i<m.files.length;i++){
    const f=m.files[i];
    assert(f&&safeRelative(f.path)&&f.blob===blobName(i)&&Number.isSafeInteger(f.bytes)&&f.bytes>=0&&HEX64.test(f.sha256),'Invalid backup file metadata');
    assert(!paths.has(f.path),'Duplicate backup path');paths.add(f.path);
  }
  for(const p of paths){
    const parts=p.split('/');
    for(let i=1;i<parts.length;i++)assert(!paths.has(parts.slice(0,i).join('/')),'File/directory collision');
  }
  return m;
}
async function openManifest(dir,context,key,temp){
  requireDirectory(dir);
  const headerFile=join(dir,'header.json');
  assert(requireFile(headerFile).size<=1024,'Invalid backup header size');
  const header=JSON.parse(readFileSync(headerFile,'utf8'));
  assert(header.format===FORMAT&&UUID.test(header.backupId)&&Object.keys(header).length===2,'Invalid backup header');
  const sealed=join(dir,'manifest.enc');assert(requireFile(sealed).size<=64*1024*1024,'Manifest too large');
  const plain=join(temp,'manifest.json');
  await decryptFile(sealed,plain,derive(key,context,header.backupId,'manifest'));
  const m=validateManifest(JSON.parse(readFileSync(plain,'utf8')),context,header.backupId);
  const expected=['header.json','manifest.enc','objects'];
  assert.deepEqual(readdirSync(dir).sort(),expected,'Unexpected backup package files');
  requireDirectory(join(dir,'objects'));
  assert.deepEqual(readdirSync(join(dir,'objects')).sort(),m.files.map(f=>f.blob).sort(),'Missing or unexpected encrypted objects');
  return m;
}
async function recoverInto(dir,m,key,output){
  for(const f of m.files){
    const source=join(dir,'objects',f.blob);
    // PFBK1 has a fixed 49-byte header/tag overhead.
    assert.equal(requireFile(source).size,f.bytes+49,'Encrypted object size mismatch');
    const target=join(output,...f.path.split('/'));
    mkdirSync(dirname(target),{recursive:true,mode:0o700});
    await decryptFile(source,target,derive(key,m.tenant,m.backupId,f.blob));
    assert.equal(requireFile(target).size,f.bytes,'Recovered file size mismatch');
    assert.equal(await sha256File(target),f.sha256,'Recovered file hash mismatch');
  }
}
export async function sealBackup({tenant,key,payload,output}){
  const context=tenantContext(tenant);keyBytes(key);
  const root=realpathSync(payload);requireDirectory(payload);
  const {out,parent}=newDestination(output,root);
  const files=collect(root),id=randomUUID(),temp=mkdtempSync(join(parent,'.tenant-backup-'));
  const pkg=join(temp,'package'),check=join(temp,'verified');
  try{
    mkdirSync(join(pkg,'objects'),{recursive:true,mode:0o700});mkdirSync(check,{mode:0o700});
    const manifest={format:FORMAT,backupId:id,tenant:context,createdAt:new Date().toISOString(),files:[]};
    for(let i=0;i<files.length;i++){
      const f=files[i],blob=blobName(i),sha256=await sha256File(f.source);
      await encryptFile(f.source,join(pkg,'objects',blob),derive(key,context,id,blob));
      assert.equal(requireFile(f.source).size,f.bytes,'Payload changed during encryption');
      manifest.files.push({path:f.path,blob,bytes:f.bytes,sha256});
    }
    const manifestPath=join(temp,'manifest.json');writeFileSync(manifestPath,JSON.stringify(manifest),{mode:0o600,flag:'wx'});
    await encryptFile(manifestPath,join(pkg,'manifest.enc'),derive(key,context,id,'manifest'));
    writeFileSync(join(pkg,'header.json'),JSON.stringify({format:FORMAT,backupId:id})+'\n',{mode:0o600,flag:'wx'});
    // Verify every encrypted object and tenant-bound manifest before publication.
    const decoded=await openManifest(pkg,context,key,check);
    await recoverInto(pkg,decoded,key,join(check,'payload'));
    assert(!existsSync(out),'Destination already exists');
    // Exclusive directory reservation prevents replacing an existing backup.
    mkdirSync(out,{mode:0o700});
    try{
      mkdirSync(join(out,'objects'),{mode:0o700});
      for(const f of manifest.files)linkSync(join(pkg,'objects',f.blob),join(out,'objects',f.blob));
      linkSync(join(pkg,'manifest.enc'),join(out,'manifest.enc'));
      // Header is the last commit marker; readers reject any incomplete package.
      linkSync(join(pkg,'header.json'),join(out,'header.json'));
    }catch(e){rmSync(out,{recursive:true,force:true});throw e;}
    return {backupId:id,files:manifest.files.length,createdAt:manifest.createdAt};
  }finally{rmSync(temp,{recursive:true,force:true});}
}
export async function recoverBackup({tenant,key,archive,output}){
  const context=tenantContext(tenant);keyBytes(key);
  requireDirectory(archive);
  const root=realpathSync(archive),{out,parent}=newDestination(output,root);
  const temp=mkdtempSync(join(parent,'.tenant-recovery-'));
  try{
    const m=await openManifest(root,context,key,temp);
    const payload=join(temp,'payload');mkdirSync(payload,{mode:0o700});
    await recoverInto(root,m,key,payload);
    // Publish only after all objects authenticated. Refuse existing destination.
    mkdirSync(out,{mode:0o700});
    try{
      for(const entry of readdirSync(payload))renameSync(join(payload,entry),join(out,entry));
    }catch(e){rmSync(out,{recursive:true,force:true});throw e;}
    return {backupId:m.backupId,files:m.files.length,createdAt:m.createdAt};
  }finally{rmSync(temp,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [cmd,metadata,input,output]=process.argv.slice(2);
    assert(['seal','recover'].includes(cmd)&&metadata&&input&&output,'Usage: tenant-backup.mjs seal|recover <tenant.json> <input-directory> <new-output-directory>');
    const tenant=JSON.parse(readFileSync(metadata,'utf8')),key=process.env.PF_TENANT_BACKUP_KEY;
    const result=cmd==='seal'?await sealBackup({tenant,key,payload:input,output}):await recoverBackup({tenant,key,archive:input,output});
    console.log('PASS: authenticated tenant '+cmd+' ('+result.files+' files)');
  }catch{console.error('STOP: tenant backup validation, encryption or recovery failed; no existing backup was overwritten.');process.exitCode=1;}
}
