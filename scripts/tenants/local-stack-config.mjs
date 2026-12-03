// Generate a distinct local-only signing identity for each synthetic Supabase
// stack. Never call this against an existing or linked project.
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,randomBytes} from 'node:crypto';
import {readFileSync,writeFileSync,existsSync,lstatSync} from 'node:fs';
import {join,basename,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
export function configureToml(input,settings){
  assert(typeof input==='string'&&input.split(/^\[auth\]\s*$/m).length===2,'Expected one generated auth section');
  const required=['jwt_secret','signing_keys_path','publishable_key','secret_key'];
  assert.deepEqual(Object.keys(settings).sort(),required.slice().sort());
  assert(required.every(k=>typeof settings[k]==='string'&&/^[A-Za-z0-9_./-]+$/.test(settings[k])),'Invalid local config value');
  const start=input.search(/^\[auth\]\s*$/m);
  const next=input.slice(start).search(/\n\[[^\]\n]+\]/);
  const end=next===-1?input.length:start+next+1;
  let section=input.slice(start,end);
  for(const name of required){
    section=section.replace(new RegExp('^\\s*'+name+'\\s*=.*$','gm'),'');
  }
  section=section.replace(/^\[auth\]/m,'[auth]\n'+required.map(k=>k+' = '+JSON.stringify(settings[k])).join('\n'));
  return input.slice(0,start)+section+input.slice(end);
}
export function generateLocalIdentity(dir,project){
  assert(['pf-schema-local','pf-schema-beta'].includes(project)&&basename(resolve(dir))===project,'Only named disposable projects are allowed');
  const folder=join(dir,'supabase'),toml=join(folder,'config.toml');
  assert(existsSync(toml)&&lstatSync(toml).isFile()&&!lstatSync(toml).isSymbolicLink(),'Expected fresh CLI 3.2.0 TOML config');
  const original=readFileSync(toml,'utf8');
  assert(new RegExp('^project_id\\s*=\\s*"'+project+'"\\s*$','m').test(original),'Unexpected local project identifier');
  const keyFile=join(folder,'signing_keys.json');
  assert(!existsSync(keyFile),'Signing keys already exist');
  const pair=generateKeyPairSync('ec',{namedCurve:'P-256'});
  const jwk={...pair.privateKey.export({format:'jwk'}),kid:randomUUID(),use:'sig',key_ops:['sign','verify'],alg:'ES256',ext:true};
  const settings={jwt_secret:randomBytes(32).toString('hex'),signing_keys_path:'./signing_keys.json',
    publishable_key:'sb_publishable_'+randomBytes(24).toString('base64url'),
    secret_key:'sb_secret_'+randomBytes(24).toString('base64url')};
  // Keep the key and all synthetic credentials exclusively in the temporary
  // project. CLI resolves this path relative to the supabase config directory.
  writeFileSync(keyFile,JSON.stringify([jwk]),{mode:0o600,flag:'wx'});
  writeFileSync(toml,configureToml(original,settings),{mode:0o600});
  return jwk.kid;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{generateLocalIdentity(process.argv[2],process.argv[3]);console.log('PASS: fresh independent local signing identity configured');}
  catch{console.error('BLOCKED: unable to configure independent local Supabase identity');process.exitCode=1;}
}
