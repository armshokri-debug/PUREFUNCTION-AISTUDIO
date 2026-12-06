/// <reference types="vite/client" />

/** Short build identification injected by vite.config.ts (commit SHA or "dev"). */
declare const __PF_BUILD__: string;

/**
 * Tenant connection details are not build settings: each origin reads them from
 * tenant.json at runtime (src/cloud/tenantConfig.ts). Only optional feature
 * gates and the monitoring receiver remain build-time values.
 */
interface ImportMetaEnv {
  readonly VITE_ENABLE_SAFE_CLIENT_DELETE?: string;
  readonly VITE_ENABLE_TEST_CLIENT?: string;
  /** Optional, owner-approved, https-only receiver for failure events. */
  readonly VITE_ERROR_ENDPOINT?: string;
}
