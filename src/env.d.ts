/// <reference types="vite/client" />

/** Short build identification injected by vite.config.ts (commit SHA or "dev"). */
declare const __PF_BUILD__: string;

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /** Optional, owner-approved, https-only receiver for failure events. */
  readonly VITE_ERROR_ENDPOINT?: string;
  /** Owner-approved activation after the additive group-move RPC is installed. */
  readonly VITE_CROSS_CLIENT_MOVE_RPC?: string;
}
