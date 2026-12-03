// Build-only staging binding; no provisioning, network request or deployment.
import {readFileSync} from 'node:fs';
import {validateTenantConfig} from './validate-config.mjs';

export function loadStagingBuild(env = {}) {
  if (!env.PF_TENANT_STAGING_CONFIG) {
    if (env.PF_TENANT_STAGING_REGISTRY || env.PF_TENANT_PUBLIC_KEY) throw new Error('Incomplete staging configuration');
    return null;
  }
  if (env.PF_BRAND_PREVIEW_CONFIG || env.VITE_SUPABASE_URL || env.VITE_SUPABASE_ANON_KEY) {
    throw new Error('Do not mix staging with legacy cloud settings or offline preview');
  }
  if (!env.PF_TENANT_STAGING_REGISTRY) throw new Error('Private tenant registry required');
  const registry = JSON.parse(readFileSync(env.PF_TENANT_STAGING_REGISTRY, 'utf8'));
  if (!Array.isArray(registry)) throw new Error('Registry must be an array');
  // Only allow new isolated candidates; never overwrite a registered installation.
  const tenant = validateTenantConfig(JSON.parse(readFileSync(env.PF_TENANT_STAGING_CONFIG, 'utf8')),registry);
  const publicKey = env.PF_TENANT_PUBLIC_KEY ?? '';
  if (!/^sb_publishable_[a-zA-Z0-9_-]{16,128}$/.test(publicKey)) {
    throw new Error('A publishable API key is required; secret and legacy JWT keys are not accepted');
  }
  // This checks key format, not ownership or backend authorization.
  return Object.freeze({...tenant,publicKey});
}
