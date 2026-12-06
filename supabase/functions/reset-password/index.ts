// Forgot password (verify_jwt = false). Emails a one-time link back to the app;
// the app verifies it and lets the user choose a new password. Always answers
// the same way so it never reveals which emails have accounts.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { APP_URL, ORGANIZATION_NAME, CooldownTracker, sendTransactionalEmail } from '../_shared/email.ts';
import { handleResetPassword } from './handler.ts';
import { transactionalAppUrl } from '../_shared/app-url.ts';

const resetCooldown = new CooldownTracker();

Deno.serve(async (req) => {
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false }
  });

  return handleResetPassword(req, {
    brandName: ORGANIZATION_NAME,
    appUrl: transactionalAppUrl(APP_URL, Deno.env.get('SUPABASE_URL')),
    cooldown: resetCooldown,
    reserveAttempt: async (subject) => {
      const { data, error } = await admin.rpc('pf_reserve_api_budget', { p_scope: 'password_reset', p_subject: subject });
      return !error && data === true;
    },
    sendEmail: sendTransactionalEmail,
    generateRecoveryLink: async (email) => {
      const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email });
      return { hashedToken: data?.properties?.hashed_token, error };
    }
  });
});
