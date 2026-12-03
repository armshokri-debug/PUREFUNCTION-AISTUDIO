import {describe,it,expect} from 'vitest';
import {readFileSync,mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {loadBrandPreview,renderPreviewHtml} from './brand-preview.mjs';

describe('offline brand preview', () => {
  it('keeps the existing application unchanged when no preview is requested', () => {
    expect(loadBrandPreview(undefined,{VITE_SUPABASE_URL:'existing'})).toBeNull();
  });
  it('refuses either cloud setting before reading configuration', () => {
    for (const env of [{VITE_SUPABASE_URL:'https://example.test'},{VITE_SUPABASE_ANON_KEY:'key'}]) {
      expect(()=>loadBrandPreview('config/tenant.example.json',env)).toThrow(/offline/);
    }
  });
  it('escapes brand text and removes installable Pure Function metadata', () => {
    const html = renderPreviewHtml(readFileSync('index.html','utf8'), 'Gym & "Co"');
    expect(html).toContain('<title>Gym &amp; &quot;Co&quot; — Offline brand preview</title>');
    expect(html).not.toContain('Pure Function');
    expect(html).not.toMatch(/rel="(?:manifest|icon|apple-touch-icon)"/);
    expect(html).not.toContain('apple-mobile-web-app-title');
  });
  it('builds an actual synthetic-brand preview without any cloud credentials', () => {
    const dir = mkdtempSync(join(tmpdir(),'pf-brand-preview-'));
    try {
      const env = {...process.env,PF_BRAND_PREVIEW_CONFIG:'config/tenant.example.json',VITE_SUPABASE_URL:'',VITE_SUPABASE_ANON_KEY:''};
      execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build','--outDir',dir],{env,stdio:'pipe',timeout:90000});
      const html = readFileSync(join(dir,'index.html'),'utf8');
      expect(html).toContain('<title>Demo Gym — Offline brand preview</title>');
      expect(html).not.toMatch(/rel="(?:manifest|icon|apple-touch-icon)"/);
      const assets = readdirSync(join(dir,'assets')).filter(n=>n.endsWith('.js'));
      expect(assets.some(n=>readFileSync(join(dir,'assets',n),'utf8').includes('Demo Gym'))).toBe(true);
    } finally { rmSync(dir,{recursive:true,force:true}); }
  },120000);
});
