// Mindbody read-only sync (verify_jwt = true). NOT deployed by this PR.
// Deploy only after owner approval + Mindbody Go Live + site activation.
// Server env: MINDBODY_SYNC_ENABLED, MINDBODY_MODE, MINDBODY_API_KEY,
// MINDBODY_SITE_ID, MINDBODY_USERNAME, MINDBODY_PASSWORD. Never VITE_*.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { configFromEnv, handleMindbodySync } from './handler.ts';

Deno.serve(async (req) => {
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false }
  });
  return handleMindbodySync(req, {
    config: configFromEnv((k) => Deno.env.get(k) ?? undefined),
    getUserByToken: async (token) => {
      const { data } = await admin.auth.getUser(token);
      return data.user ? { id: data.user.id } : null;
    },
    getOwnProfile: async (uid) => {
      const { data, error } = await admin.from('profiles').select('role').eq('id', uid).maybeSingle();
      return { data, error };
    }
  });
});
