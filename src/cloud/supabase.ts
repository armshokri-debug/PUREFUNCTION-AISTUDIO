import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { authStorageKey, getActiveTenant } from './tenantConfig';

// The connection details come from this origin's tenant.json, never from the
// build. The bootstrap sets them before any application module is imported.
const tenant = getActiveTenant();
const cloud = tenant?.mode === 'cloud' ? tenant : null;

/** Cloud mode only when this origin is configured. Otherwise the app runs as a local demo. */
export const isCloud = Boolean(cloud);
export const supabaseUrl = cloud?.supabaseUrl ?? '';

export const supabase: SupabaseClient | null = cloud
  ? createClient(cloud.supabaseUrl, cloud.supabaseKey, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: authStorageKey(cloud.tenantId) }
    })
  : null;

/** JSON with sorted keys, so the same data always compares equal (jsonb reorders keys). */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
