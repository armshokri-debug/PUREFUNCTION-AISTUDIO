// Local-only visual preview. This is not an installer or production brand configuration.
import { readFileSync } from 'node:fs';
import { validateTenantConfig } from './validate-config.mjs';

export function loadBrandPreview(configFile, env = {}) {
  if (!configFile) return null;
  if (env.VITE_SUPABASE_URL || env.VITE_SUPABASE_ANON_KEY) {
    throw new Error('STOP: brand preview must be offline, with no cloud connection');
  }
  const tenant = validateTenantConfig(JSON.parse(readFileSync(configFile, 'utf8')));
  return Object.freeze({brandName: tenant.brandName});
}

const escapeHtml = s => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function renderPreviewHtml(html, brandName, staging = false) {
  const brand = escapeHtml(brandName);
  const title = brand + (staging ? ' — Staging (synthetic data only)' : ' — Offline brand preview');
  return html
    .replace(/<title>[^<]*<\/title>/, () => '<title>' + title + '</title>')
    .replace(/(<meta property="og:title" content=")[^"]*(")/, (_, a, b) => a + title + b)
    .replace(/(<meta (?:name="description"|property="og:description") content=")[^"]*(")/g, (_, a, b) => a + (staging ? 'Staging candidate. Synthetic data only.' : 'Offline coaching platform preview. Not for customer data.') + b)
    .replace(/<link rel="(?:manifest|icon|apple-touch-icon)"[^>]*>\s*/g, '')
    .replace(/<meta name="(?:apple-mobile-web-app-title|apple-mobile-web-app-capable|mobile-web-app-capable|apple-mobile-web-app-status-bar-style)"[^>]*>\s*/g, '')
    .replace('<div id="root"></div>', () => (staging ? '<div role="status" style="background:#fff4cf;color:#111827;text-align:center;padding:6px">STAGING — SYNTHETIC DATA ONLY</div>' : '') + '<div id="root"></div>');
}
