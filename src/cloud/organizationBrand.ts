import { supabase } from './supabase';
import { getActiveTenant } from './tenantConfig';

interface OrganizationBrand {
  id: string;
  name: string;
  accent: string;
}

const tenant = getActiveTenant();
const expectedId = tenant?.mode === 'cloud' ? tenant.tenantId : undefined;

/** The organisation keeps its own logo unless the registry says otherwise. */
export const useBaselineMark = !tenant || tenant.mode !== 'cloud' || tenant.useBaselineMark;

export let organizationBrand: OrganizationBrand | null = null;

function isOrganizationBrand(value: unknown): value is OrganizationBrand {
  if (!value || typeof value !== 'object') return false;
  const brand = value as Partial<OrganizationBrand>;
  return brand.id === expectedId && typeof brand.name === 'string' && brand.name.length > 0 &&
    brand.name.length <= 100 && typeof brand.accent === 'string' && /^#[0-9a-f]{6}$/.test(brand.accent);
}

export async function loadOrganizationBrand() {
  if (!expectedId) return;
  if (!supabase || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(expectedId)) {
    throw new Error('Invalid organization configuration.');
  }
  const cacheKey = `pf.brand.${expectedId}`;
  const result = await supabase.rpc('pf_tenant_brand').abortSignal(AbortSignal.timeout(6000));
  let brand: unknown = result.data;
  if (result.error) {
    // Offline starts can use the last verified visual identity for this origin.
    // HTTP errors and a different tenant identity must always fail closed.
    if (result.status !== 0) throw new Error('Organization configuration unavailable.');
    try { brand = JSON.parse(localStorage.getItem(cacheKey) ?? 'null'); } catch { brand = null; }
  }
  if (!isOrganizationBrand(brand)) throw new Error('Organization identity mismatch.');
  organizationBrand = brand;
  try { localStorage.setItem(cacheKey, JSON.stringify(brand)); } catch { /* private browsing */ }
  document.title = brand.name;
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', brand.name);
  document.querySelector('meta[property="og:title"]')?.setAttribute('content', brand.name);
}
