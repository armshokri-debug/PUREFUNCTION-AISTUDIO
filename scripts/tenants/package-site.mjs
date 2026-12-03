// Portable static staging package. No remote provisioning or deployment.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync,renameSync,readdirSync,lstatSync,realpathSync} from 'node:fs';
import {dirname,basename,resolve,join,relative,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {loadStagingBuild} from './staging-build.mjs';

const sha256 = bytes=>createHash('sha256').update(bytes).digest('hex');
const appPath = /^(?:index\.html|assets\/[A-Za-z0-9._/-]+\.(?:js|css|png|jpe?g|webp|svg|woff2?|ttf|gif|avif|ico))$/i;
const isSafePath=p=>appPath.test(p)&&p.split('/').every(s=>s!=='.'&&s!=='..'&&!s.startsWith('.'));
const origin = v=>{
  const u=new URL(v);
  assert(u.protocol==='https:'&&u.origin===v&&!u.port&&!u.username&&!u.password&&
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/.test(u.hostname)&&
    !['armshokri-debug.github.io','audiovido.github.io','purefunction-live.pages.dev','rugwzvztweiffprkxfdc.supabase.co','nsshdxxdvzzxlmdomixf.supabase.co'].includes(u.hostname),
    'Invalid independent HTTPS origin');
  return u;
};
function inventory(root){
  assert(lstatSync(root).isDirectory()&&!lstatSync(root).isSymbolicLink(),'Invalid site root');
  const files=[];
  function walk(dir){
    for(const entry of readdirSync(dir).sort()){
      const file=join(dir,entry),st=lstatSync(file),p=relative(root,file).split(sep).join('/');
      assert(!st.isSymbolicLink(),'Symbolic links forbidden');
      if(st.isDirectory()){assert(p==='assets'||(p.startsWith('assets/')&&p.split('/').every(x=>/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(x))),'Unexpected site directory');walk(file);}
      else{
        assert(st.isFile()&&isSafePath(p),'Unexpected public file');
        const b=readFileSync(file);
        files.push({path:p,bytes:b.length,sha256:sha256(b)});
      }
    }
  }
  walk(root);return files.sort((a,b)=>a.path.localeCompare(b.path));
}
export function makeManifest(root,tenant,revision){
  assert(/^[a-f0-9]{40}$/.test(revision),'Exact Git revision required');
  assert(/^[a-z][a-z0-9-]{2,39}$/.test(tenant.tenantId),'Invalid tenant identifier');
  const a=origin(tenant.appOrigin),b=origin(tenant.backendOrigin);
  assert(a.origin!==b.origin,'Separate origins required');
  const files=inventory(root);
  assert(files.some(f=>f.path==='index.html')&&files.some(f=>/\.js$/.test(f.path)),'Incomplete static application');
  const html=readFileSync(join(root,'index.html'),'utf8');
  assert(html.includes('STAGING — SYNTHETIC DATA ONLY'),'Only staging packages permitted');
  assert(!/rel=["'](?:manifest|apple-touch-icon|icon)["']/.test(html),'Legacy install metadata forbidden');
  const js=files.filter(f=>f.path.endsWith('.js')).map(f=>readFileSync(join(root,f.path),'utf8')).join('\n');
  assert(js.includes(a.origin)&&js.includes(b.origin)&&js.includes('Staging build blocked: wrong application origin.'),'Missing staging origin binding');
  assert(!/rugwzvztweiffprkxfdc\.supabase\.co|nsshdxxdvzzxlmdomixf\.supabase\.co|sb_secret_[a-zA-Z0-9_-]+/.test(js),'Legacy backend or private key in build');
  return {format:'pf-static-staging-v1',tenantId:tenant.tenantId,appOrigin:a.origin,backendOrigin:b.origin,revision,files};
}
export function verifyPackage(dir){
  assert(lstatSync(dir).isDirectory()&&!lstatSync(dir).isSymbolicLink(),'Invalid package root');
  assert.deepEqual(readdirSync(dir).sort(),['manifest.json','site'],'Unexpected package contents');
  const manifestPath=join(dir,'manifest.json');
  assert(lstatSync(manifestPath).isFile()&&!lstatSync(manifestPath).isSymbolicLink(),'Invalid package manifest');
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
  const actual=makeManifest(join(dir,'site'),manifest,manifest.revision);
  assert.deepEqual(manifest,actual,'Package integrity or metadata mismatch');
  return actual;
}
export function renderNginx(dir,port){
  const m=verifyPackage(dir),root=realpathSync(join(dir,'site'));
  assert(/^\/[A-Za-z0-9_./-]+$/.test(root),'Use a simple absolute Linux deployment path');
  assert(Number.isInteger(port)&&port>=1024&&port<=65535,'Dedicated unprivileged local port required');
  const host=origin(m.appOrigin).hostname;
  // Include in an independently reviewed nginx http context. A TLS proxy must
  // preserve the approved Host header and terminate HTTPS separately.
  return [
    'server {',
    '  listen 127.0.0.1:'+port+' default_server;',
    '  server_name "";',
    '  access_log off;',
    '  return 421;',
    '}',
    'server {',
    '  listen 127.0.0.1:'+port+';',
    '  server_name '+host+';',
    '  root '+root+';',
    '  server_tokens off;',
    '  access_log off;',
    '  error_log /dev/null crit;',
    '  add_header Cache-Control "no-store" always;',
    '  add_header Referrer-Policy "no-referrer" always;',
    '  add_header X-Content-Type-Options "nosniff" always;',
    '  add_header X-Frame-Options "DENY" always;',
    '  location = / { try_files /index.html =404; }',
    '  location = /index.html { try_files $uri =404; }',
    '  location /assets/ { try_files $uri =404; }',
    '  location / { return 404; }',
    '}',''
  ].join('\n');
}
function git(...args){return execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();}
export function buildPackage(output,env=process.env){
  const tenant=loadStagingBuild(env);
  assert(tenant,'Explicit independent staging build required');
  const revision=git('rev-parse','HEAD');
  assert.equal(git('status','--porcelain','--untracked-files=no'),'','Tracked checkout must be clean');
  assert(!readdirSync('.').some(p=>p.startsWith('.env')&&p!=='.env.example'),'Remove local environment files before packaging');
  assert(!Object.keys(env).some(k=>k.startsWith('VITE_')&&env[k]),'Legacy or additional VITE variables forbidden');
  const out=resolve(output),parent=dirname(out);
  assert(existsSync(parent)&&!existsSync(out),'Choose a new package directory in an existing parent');
  const temp=mkdtempSync(join(parent,'.pf-package-'));
  try{
    const site=join(temp,'site');mkdirSync(site);
    // Pass only build-time tenant metadata and the public API key. Never send
    // service-role credentials or unrelated VITE values into the frontend build.
    const buildEnv={};
    for(const k of ['PATH','HOME','TMPDIR','TMP','TEMP','SystemRoot','CI','LANG','LC_ALL','PF_TENANT_STAGING_CONFIG','PF_TENANT_STAGING_REGISTRY','PF_TENANT_PUBLIC_KEY']) if(env[k]!==undefined)buildEnv[k]=env[k];
    execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build','--base=/','--outDir',site],{env:buildEnv,stdio:'inherit',timeout:120000});
    for(const name of ['backup-tool','icons','manifest.webmanifest','sw.js'])rmSync(join(site,name),{recursive:true,force:true});
    const manifest=makeManifest(site,tenant,revision);
    writeFileSync(join(temp,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
    verifyPackage(temp);
    assert(!existsSync(out),'Destination already exists');
    renameSync(temp,out);
    return manifest;
  }finally{if(existsSync(temp))rmSync(temp,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [cmd,dir,arg]=process.argv.slice(2);
    assert(dir&&['build','verify','nginx'].includes(cmd),'Usage: package-site.mjs build|verify|nginx <directory> [local-port]');
    if(cmd==='nginx')process.stdout.write(renderNginx(dir,Number(arg)));
    else{
      const m=cmd==='build'?buildPackage(dir):verifyPackage(dir);
      console.log('PASS: staging package '+m.tenantId+' revision '+m.revision+' ('+m.files.length+' verified files)');
    }
  }catch{console.error('STOP: package preflight, build or integrity check failed. No server changes performed.');process.exitCode=1;}
}
