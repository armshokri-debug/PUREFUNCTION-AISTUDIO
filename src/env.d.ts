/// <reference types="vite/client" />

/** Short build identification injected by vite.config.ts (commit SHA or "dev"). */
declare const __PF_BUILD__: string;

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
  readonly VITE_PF_TENANT_ID?: string;
  readonly VITE_PF_USE_BASELINE_MARK?: string;
  /** Optional, owner-approved, https-only receiver for failure events. */
  readonly VITE_ERROR_ENDPOINT?: string;
}
