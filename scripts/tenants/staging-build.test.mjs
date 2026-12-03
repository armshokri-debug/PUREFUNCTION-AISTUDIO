import {describe,it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {loadStagingBuild} from './staging-build.mjs';

const withFixture = fn => {
  const dir = mkdtempSync(join(tmpdir(),'pf-tenant-build-'));
  try {
    const config = join(dir,'tenant.json');
    const registry = join(dir,'registry.json');
    const a = {tenantId:'gym-alpha',brandName:'Alpha Gym',appOrigin:'https://app.alpha.example',backendOrigin:'https://api.alpha.example',supportEmail:'support@alpha.example',ownerApprovalRef:'synthetic-test'};
    writeFileSync(config,JSON.stringify(a)); writeFileSync(registry,'[]');
    const env = {PF_TENANT_STAGING_CONFIG:config,PF_TENANT_STAGING_REGISTRY:registry,PF_TENANT_PUBLIC_KEY:'sb_publishable_SYNTHETIC_ALPHA_12345'};
    return fn({dir,config,registry,a,env});
  } finally {rmSync(dir,{recursive:true,force:true});}
};

describe('isolated staging build binding',()=>{
  it('does not alter existing releases without staging settings',()=>{
    expect(loadStagingBuild({VITE_SUPABASE_URL:'existing'})).toBeNull();
    expect(()=>loadStagingBuild({PF_TENANT_PUBLIC_KEY:'sb_publishable_example'})).toThrow();
  });
  it('rejects production cloud settings, secret keys, incomplete config and collisions',()=>withFixture(({env,registry,a})=>{
    expect(loadStagingBuild(env).appOrigin).toBe(a.appOrigin);
    for(const key of ['sb_secret_private_value','eyJ.fake.jwt','']) expect(()=>loadStagingBuild({...env,PF_TENANT_PUBLIC_KEY:key})).toThrow();
    for(const other of [{VITE_SUPABASE_URL:'https://rugwzvztweiffprkxfdc.supabase.co'},{VITE_SUPABASE_ANON_KEY:'legacy'},{PF_BRAND_PREVIEW_CONFIG:'preview.json'},{PF_TENANT_STAGING_REGISTRY:''}]) expect(()=>loadStagingBuild({...env,...other})).toThrow();
    writeFileSync(registry,JSON.stringify([a]));
    expect(()=>loadStagingBuild(env)).toThrow();
  }));
  it('produces two separate static candidates with distinct brand, backend and origin guard',()=>withFixture(({dir,config,a,env})=>{
    const b = {...a,tenantId:'gym-beta',brandName:'Beta Gym',appOrigin:'https://app.beta.example',backendOrigin:'https://api.beta.example',supportEmail:'support@beta.example'};
    for(const [index,tenant,other] of [[0,a,b],[1,b,a]]){
      writeFileSync(config,JSON.stringify(tenant));
      const out=join(dir,'build-'+index);
      const key='sb_publishable_SYNTHETIC_TENANT_'+index;
      execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build','--base=/','--outDir',out],{env:{...process.env,VITE_SUPABASE_URL:'',VITE_SUPABASE_ANON_KEY:'',PF_BRAND_PREVIEW_CONFIG:'',...env,PF_TENANT_PUBLIC_KEY:key},stdio:'pipe',timeout:90000});
      const html=readFileSync(join(out,'index.html'),'utf8');
      const js=readdirSync(join(out,'assets')).filter(n=>n.endsWith('.js')).map(n=>readFileSync(join(out,'assets',n),'utf8')).join('\n');
      expect(html).toContain(tenant.brandName+' — Staging');
      expect(html).toContain('STAGING — SYNTHETIC DATA ONLY');
      expect(html).not.toMatch(/rel="(?:manifest|icon|apple-touch-icon)"/);
      expect(js).toContain(tenant.backendOrigin);
      expect(js).toContain(tenant.appOrigin);
      expect(js).toContain(key);
      expect(js).toContain('Staging build blocked: wrong application origin.');
      expect(js).not.toContain(other.backendOrigin);
      expect(js).not.toContain(other.appOrigin);
      expect(js).not.toContain('rugwzvztweiffprkxfdc.supabase.co');
    }
  }),120000);
});
