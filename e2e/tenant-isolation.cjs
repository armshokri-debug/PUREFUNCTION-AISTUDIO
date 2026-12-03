// Real browser + actual independent static builds; all backends are separate
// in-memory synthetic fixtures. No network request can escape this test.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, extname, sep } = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const createMock = require('./mock-supabase.cjs');

const tmp = mkdtempSync(resolve(tmpdir(), 'pf-two-tenants-'));
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.jpg':'image/jpeg','.woff2':'font/woff2'};
const tenant = (id, name) => ({
  tenantId: 'gym-'+id, brandName:name+' Gym',
  appOrigin:'https://app.'+id+'.example',
  backendOrigin:'https://api.'+id+'.example',
  supportEmail:'support@'+id+'.example',
  ownerApprovalRef:'SYNTHETIC-CI-ONLY'
});
const alpha = tenant('alpha','Alpha'), beta = tenant('beta','Beta');
function build(t) {
  const config = resolve(tmp,t.tenantId+'.json'), registry = resolve(tmp,'registry.json'), out = resolve(tmp,t.tenantId);
  writeFileSync(config,JSON.stringify(t));
  writeFileSync(registry,'[]');
  execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build','--base=/','--outDir',out], {
    env:{...process.env,VITE_SUPABASE_URL:'',VITE_SUPABASE_ANON_KEY:'',PF_BRAND_PREVIEW_CONFIG:'',
      PF_TENANT_STAGING_CONFIG:config,PF_TENANT_STAGING_REGISTRY:registry,
      PF_TENANT_PUBLIC_KEY:'sb_publishable_SYNTHETIC_'+t.tenantId+'_123456789'},
    timeout:90000,stdio:'inherit'
  });
  return out;
}
function makeEnvironment(t) {
  const email='coach@'+t.tenantId+'.example', password='SyntheticOnly!'+t.tenantId;
  const mock=createMock({coachEmail:email});
  const uid=randomUUID();
  mock.db.users.push({id:uid,email,password,confirmed:true,meta:{display_name:t.brandName+' Coach'}});
  mock.db.profiles.push({id:uid,role:'coach',display_name:t.brandName+' Coach',client_id:null});
  return {t,email,password,mock,uid,root:build(t)};
}
async function serve(route,root) {
  const url=new URL(route.request().url());
  const file=resolve(root,'.'+decodeURIComponent(url.pathname));
  if(file!==root && !file.startsWith(root+sep)) return route.abort();
  let selected=file;
  try { if(!statSync(file).isFile()) selected=resolve(root,'index.html'); }
  catch { if(extname(file)) return route.fulfill({status:404,body:''}); selected=resolve(root,'index.html'); }
  return route.fulfill({status:200,contentType:types[extname(selected)]||'application/octet-stream',body:readFileSync(selected)});
}
async function installRoutes(page, appOrigin, buildEnv, allowedBackend, calls, violations) {
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.origin===appOrigin) return serve(route,buildEnv.root);
    if(u.origin===alpha.backendOrigin || u.origin===beta.backendOrigin){
      calls.push({origin:u.origin,path:u.pathname,method:route.request().method()});
      if(!allowedBackend || u.origin!==allowedBackend.t.backendOrigin) {
        violations.push(u.origin+' '+u.pathname);
        return route.abort();
      }
      const key=route.request().headers().apikey;
      if(key && key!=='sb_publishable_SYNTHETIC_'+allowedBackend.t.tenantId+'_123456789') {
        violations.push('foreign API key');
        return route.abort();
      }
      return allowedBackend.mock.handler(route);
    }
    // Fonts, analytics and every unrecognized destination are blocked.
    if(u.hostname.endsWith('.supabase.co') || u.pathname.startsWith('/auth/v1/') ||
      u.pathname.startsWith('/rest/v1/') || u.pathname.startsWith('/functions/v1/') ||
      u.pathname.startsWith('/storage/v1/')) violations.push('unexpected backend '+u.origin);
    return route.abort();
  });
  await page.routeWebSocket(/.*/, ws=>{
    const u=new URL(ws.url());
    if(allowedBackend && u.origin===allowedBackend.t.backendOrigin.replace('https:','wss:')) {
      allowedBackend.mock.wsHandler(ws);
    } else {
      violations.push('unexpected websocket '+u.origin);
      ws.close();
    }
  });
}
async function login(page,env,shouldWork=true) {
  await page.getByRole('tab',{name:'I’m the coach'}).click();
  await page.getByLabel('Email',{exact:true}).fill(env.email);
  await page.getByLabel('Password',{exact:true}).fill(env.password);
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  if(shouldWork) await page.getByRole('heading',{name:'Clients',exact:true}).waitFor();
  else await page.getByText('Email or password is not correct.',{exact:true}).waitFor();
}
async function addClient(page,env,name) {
  await page.getByRole('button',{name:'Add client',exact:true}).click();
  await page.getByPlaceholder('e.g., Jordan Taylor').fill(name);
  await page.getByPlaceholder('jordan.taylor@example.com').fill('client@'+env.t.tenantId+'.example');
  await page.locator('form button[type=submit]').click();
  await page.getByText('Not joined yet — send them a secure invitation below.').waitFor();
  await page.getByRole('button',{name:'Close',exact:true}).last().click();
  await page.waitForFunction(()=>document.body.innerText.includes('All changes saved') || document.body.innerText.includes('Saved'),null,{timeout:15000});
  await page.locator('section[aria-label="Client list"]').getByText(name,{exact:true}).first().waitFor();
  assert.equal(env.mock.db.clients.length,1);
  assert.equal(env.mock.db.clients[0].coach_id,env.uid);
  assert.equal(env.mock.db.clients[0].data.name,name);
}
async function main(){
  const A=makeEnvironment(alpha), B=makeEnvironment(beta);
  const browser=await chromium.launch();
  try{
    // Same browser context deliberately shares cookies/storage only where the
    // browser's origin rules permit it. Backends have different users and data.
    const ctx=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:'block'});
    const a=await ctx.newPage(), b=await ctx.newPage(), wrong=await ctx.newPage();
    const violations=[],aCalls=[],bCalls=[],wrongCalls=[];
    await installRoutes(a,alpha.appOrigin,A,A,aCalls,violations);
    await installRoutes(b,beta.appOrigin,B,B,bCalls,violations);
    await installRoutes(wrong,'https://copied.example',A,null,wrongCalls,violations);
    await a.goto(alpha.appOrigin);
    await a.getByRole('heading',{name:'Client sign in',exact:true}).waitFor();
    assert.match(await a.title(),/Alpha Gym — Staging/);
    await login(a,A);
    await addClient(a,A,'Alpha Synthetic Client');
    assert.equal(B.mock.db.clients.length,0);
    console.log('PASS: Alpha real browser build signs in and saves an Alpha-only record');

    await b.goto(beta.appOrigin);
    await b.getByRole('heading',{name:'Client sign in',exact:true}).waitFor();
    assert.match(await b.title(),/Beta Gym — Staging/);
    await login(b,A,false);
    await login(b,B);
    await addClient(b,B,'Beta Synthetic Client');
    assert.equal(A.mock.db.clients.length,1);
    assert.equal(B.mock.db.clients.length,1);
    assert.notEqual(A.mock.db.clients[0].id,B.mock.db.clients[0].id);
    assert.equal(await b.getByText('Alpha Synthetic Client',{exact:true}).count(),0);
    console.log('PASS: Beta starts signed out in the same browser; Alpha credentials denied; Beta-only write');

    await a.reload();
    await a.locator('section[aria-label="Client list"]').getByText('Alpha Synthetic Client',{exact:true}).first().waitFor();
    assert.equal(await a.getByText('Beta Synthetic Client',{exact:true}).count(),0);
    await b.reload();
    await b.locator('section[aria-label="Client list"]').getByText('Beta Synthetic Client',{exact:true}).first().waitFor();
    assert.equal(await b.getByText('Alpha Synthetic Client',{exact:true}).count(),0);
    assert(aCalls.some(c=>c.path==='/rest/v1/clients' && c.method==='POST'));
    assert(bCalls.some(c=>c.path==='/rest/v1/clients' && c.method==='POST'));
    console.log('PASS: both sessions reload their own persisted mock roster without cross-business data');

    await wrong.goto('https://copied.example/?invite=synthetic-token');
    await wrong.getByText('Staging build blocked: wrong application origin.',{exact:true}).waitFor();
    assert.equal(wrongCalls.length,0);
    assert.deepEqual(violations,[]);
    console.log('PASS: copied build fails closed before any backend request; no foreign or production API requests');
    await ctx.close();
  } finally {await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>rmSync(tmp,{recursive:true,force:true}));
