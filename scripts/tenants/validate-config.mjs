// Preflight only. Never connects to a server, reads tenant secrets or deploys.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const legacyOrigins = new Set([
  'https://armshokri-debug.github.io',
  'https://purefunction-live.pages.dev',
  'https://audiovido.github.io',
  'https://rugwzvztweiffprkxfdc.supabase.co',
  'https://nsshdxxdvzzxlmdomixf.supabase.co'
]);

function httpsOrigin(raw, label) {
  let url;
  try { url = new URL(raw); } catch { throw new Error(label + ': valid HTTPS origin required'); }
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || url.port ||
      !url.hostname.includes('.') || url.hostname === 'localhost') {
    throw new Error(label + ': dedicated HTTPS origin required (no path, credentials or port)');
  }
  if (legacyOrigins.has(url.origin)) throw new Error(label + ': existing Pure Function or QA origin is reserved');
  return url.origin;
}

const fields = ['tenantId', 'brandName', 'appOrigin', 'backendOrigin', 'supportEmail', 'ownerApprovalRef'];

export function validateTenantConfig(input, existing = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Tenant configuration must be an object');
  if (Object.keys(input).some(k => !fields.includes(k))) throw new Error('Unexpected config field; secrets must stay outside tenant metadata');
  for (const key of fields) {
    if (typeof input[key] !== 'string' || !input[key].trim()) throw new Error(key + ': required');
  }
  const tenantId = input.tenantId.trim();
  if (!/^[a-z][a-z0-9-]{2,39}$/.test(tenantId) || /^(pure-?function|pf|qa)(-|$)/.test(tenantId)) throw new Error('Invalid or reserved tenant identifier');
  const brandName = input.brandName.trim();
  if (brandName.length > 80 || /[<>\u0000-\u001f]/.test(brandName)) throw new Error('Invalid brand name');
  const appOrigin = httpsOrigin(input.appOrigin, 'App');
  const backendOrigin = httpsOrigin(input.backendOrigin, 'Backend');
  if (appOrigin === backendOrigin) throw new Error('Separate app and backend origins required');
  const supportEmail = input.supportEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportEmail) || ['arm.shokri@gmail.com','purefunctionfitness@gmail.com'].includes(supportEmail)) throw new Error('Dedicated business support email required');
  const ownerApprovalRef = input.ownerApprovalRef.trim();
  for (const other of existing) {
    if (other.tenantId === tenantId) throw new Error('Tenant identifier already registered');
    const origins = [httpsOrigin(other.appOrigin, 'Registered app'), httpsOrigin(other.backendOrigin, 'Registered backend')];
    if (origins.includes(appOrigin) || origins.includes(backendOrigin)) throw new Error('Tenant origin already registered');
  }
  return Object.freeze({tenantId, brandName, appOrigin, backendOrigin, supportEmail, ownerApprovalRef});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: node scripts/tenants/validate-config.mjs <tenant.json> <registry.json>');
    const tenant = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    const registry = JSON.parse(readFileSync(process.argv[3], 'utf8'));
    if (!Array.isArray(registry)) throw new Error('Registry must be an array');
    const result = validateTenantConfig(tenant, registry);
    console.log('PASS: deployment metadata preflight for ' + result.tenantId + ' (no deployment performed)');
  } catch (e) { console.error('STOP: ' + e.message); process.exitCode = 1; }
}
