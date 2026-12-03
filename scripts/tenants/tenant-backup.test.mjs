import {describe,it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,readdirSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {sealBackup,recoverBackup} from './tenant-backup.mjs';
const tenant=id=>({tenantId:'gym-'+id,brandName:id+' Gym',appOrigin:'https://app.'+id+'.example',backendOrigin:'https://api.'+id+'.example',supportEmail:'support@'+id+'.example',ownerApprovalRef:'SYNTHETIC-CI'});
async function fixture(fn){
 const dir=mkdtempSync(join(tmpdir(),'tenant-backup-test-'));
 try{
   const payload=join(dir,'payload');mkdirSync(join(payload,'storage','client-videos'),{recursive:true});
   const bytes=randomBytes(4096);
   writeFileSync(join(payload,'db.dump'),'PRIVATE_SYNTHETIC_ALPHA');
   writeFileSync(join(payload,'storage','client-videos','clip.bin'),bytes);
   await fn({dir,payload,bytes,key:randomBytes(32).toString('hex'),alpha:tenant('alpha'),beta:tenant('beta')});
 }finally{rmSync(dir,{recursive:true,force:true});}
}
describe('tenant-bound encrypted backup',()=>{
 it('round-trips an authenticated binary payload and keeps names and data encrypted',()=>fixture(async({dir,payload,bytes,key,alpha})=>{
   const archive=join(dir,'archive'),output=join(dir,'restored');
   expect((await sealBackup({tenant:alpha,key,payload,output:archive})).files).toBe(2);
   expect(readdirSync(archive).sort()).toEqual(['header.json','manifest.enc','objects']);
   expect(readFileSync(join(archive,'header.json'),'utf8')).not.toContain('alpha');
   expect(readFileSync(join(archive,'objects','000000.enc')).includes(Buffer.from('PRIVATE_SYNTHETIC_ALPHA'))).toBe(false);
   await recoverBackup({tenant:alpha,key,archive,output});
   expect(readFileSync(join(output,'db.dump'),'utf8')).toBe('PRIVATE_SYNTHETIC_ALPHA');
   expect(readFileSync(join(output,'storage','client-videos','clip.bin'))).toEqual(bytes);
 }),30000);
 it('rejects wrong tenant even with same key, wrong key and modified ciphertext without partial recovery',()=>fixture(async({dir,payload,key,alpha,beta})=>{
   const archive=join(dir,'archive'),output=join(dir,'restored');
   await sealBackup({tenant:alpha,key,payload,output:archive});
   for(const [t,k] of [[beta,key],[alpha,randomBytes(32).toString('hex')],[{...alpha,backendOrigin:beta.backendOrigin},key]]){
     await expect(recoverBackup({tenant:t,key:k,archive,output})).rejects.toThrow();
     expect(existsSync(output)).toBe(false);
   }
   const blob=join(archive,'objects','000001.enc'),data=readFileSync(blob);
   data[40]^=1;writeFileSync(blob,data);
   await expect(recoverBackup({tenant:alpha,key,archive,output})).rejects.toThrow();
   expect(existsSync(output)).toBe(false);
 }),30000);
 it('refuses symlinks, invalid keys, nested destinations and existing backups',()=>fixture(async({dir,payload,key,alpha})=>{
   const archive=join(dir,'archive');
   await expect(sealBackup({tenant:alpha,key:'a'.repeat(64),payload,output:archive})).rejects.toThrow();
   await expect(sealBackup({tenant:alpha,key,payload,output:join(payload,'nested')})).rejects.toThrow();
   symlinkSync(join(payload,'db.dump'),join(payload,'link'));
   await expect(sealBackup({tenant:alpha,key,payload,output:archive})).rejects.toThrow();
   rmSync(join(payload,'link'));
   await sealBackup({tenant:alpha,key,payload,output:archive});
   await expect(sealBackup({tenant:alpha,key,payload,output:archive})).rejects.toThrow();
   await expect(recoverBackup({tenant:alpha,key,archive,output:payload})).rejects.toThrow();
   expect(readFileSync(join(payload,'db.dump'),'utf8')).toBe('PRIVATE_SYNTHETIC_ALPHA');
 }),30000);
});
