// Sign an explicit owner-approved health attestation. This does not probe
// infrastructure or collect secrets. Use private keys only on the owning host.
import {readFileSync,openSync,fstatSync,closeSync,constants,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {signReport} from './ops-core.mjs';
try{
  const [input,privateKey,output]=process.argv.slice(2);
  assert(input&&privateKey&&output,'Usage: ops-sign-report.mjs <report.json> <private-ed25519.pem> <new-envelope.json>');
  const fd=openSync(privateKey,constants.O_RDONLY|constants.O_NOFOLLOW);
  let secret;
  try{
    const s=fstatSync(fd);assert(s.isFile()&&(s.mode&0o077)===0&&s.size<4096,'Private key file required');
    if(typeof process.getuid==='function')assert(s.uid===process.getuid(),'Incorrect key owner');
    secret=readFileSync(fd);
  }finally{closeSync(fd);}
  const envelope=signReport(JSON.parse(readFileSync(input,'utf8')),secret);
  writeFileSync(output,JSON.stringify(envelope,null,2)+'\n',{mode:0o600,flag:'wx'});
  console.log('PASS: signed tenant status; no remote operation performed');
}catch{console.error('STOP: invalid report, key or destination');process.exitCode=1;}
