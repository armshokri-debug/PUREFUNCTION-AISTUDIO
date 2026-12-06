import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { APP_URL, ORGANIZATION_NAME, cors, json, layout, sendTransactionalEmail } from '../_shared/email.ts';
import { transactionalAppUrl } from '../_shared/app-url.ts';
import { emailCooldownKey } from '../_shared/google-email-alias.ts';

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  const user = await admin.auth.getUser(jwt);
  if (!user.data.user) return json(401, { error: 'Sign in required' });
  const caller = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: `Bearer ${jwt}` } }, auth: { persistSession: false }
  });
  const head = await caller.rpc('pf_head_coach');
  if (head.error || head.data !== true) return json(403, { error: 'Head coach only' });
  const body = await req.json().catch(() => ({}));
  const email = String(body.email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(400, { error: 'Invalid email' });
  // A prior explicit allowlist grant is mandatory. Never allowlist within this public edge function.
  const allowed = await caller.rpc('pf_trainer_is_allowed', { p_email: email });
  if (allowed.error) return json(503, { error: 'Could not check invitation eligibility. Try again.' });
  if (allowed.data !== true) return json(409, { error: 'Invitation is unavailable. Check the coach list for an existing account, client conflict or cancelled invitation.' });
  const budget = await admin.rpc('pf_reserve_api_budget', { p_scope: 'trainer_invite', p_subject: emailCooldownKey(email) });
  if (budget.error) return json(503, { error: 'Invitation temporarily unavailable.' });
  if (budget.data !== true) return json(429, { error: 'Invitation limit reached. Wait before trying again.' });
  // The same single-use ownership proof used by client invitations.
  const existing = await admin.rpc('pf_invite_existing_account', { p_email: email });
  if (existing.error) return json(503, { error: 'Could not check the account. Try again.' });
  const generated = existing.data
    ? await admin.auth.admin.generateLink({ type: 'magiclink', email })
    : await admin.auth.admin.generateLink({ type: 'invite', email });
  if (generated.error || !generated.data?.properties?.hashed_token || !generated.data?.user?.id) {
    return json(503, { error: 'Could not create a secure invitation. Try again.' });
  }
  // The privileged bind checks the exact Auth identity and the still-pending grant.
  const bound = await admin.rpc('pf_bind_coach_invite', { p_email: email, p_uid: generated.data.user.id });
  if (bound.error || bound.data !== true) return json(409, { error: 'Invitation changed. Ask the head coach to resend.' });
  const link = new URL(transactionalAppUrl(APP_URL, Deno.env.get('SUPABASE_URL')));
  link.searchParams.set('invite', generated.data.properties.hashed_token);
  link.searchParams.set('inviteRole', 'coach');
  if (existing.data) link.searchParams.set('inviteType', 'magiclink');
  const brandName = ORGANIZATION_NAME ?? 'Pure Function';
  const result = await sendTransactionalEmail(email, `Your ${brandName} coach invitation`,
    layout(`You are invited to ${brandName}`, ['Your head coach invited you. Open this secure invitation once, choose and confirm your password, and enter your coach dashboard. No second verification email is needed.'], { text: 'Accept invitation', url: link.toString() }, brandName));
  // Preserve the pending account on delivery failure; resend safely reuses it.
  return result.ok ? json(200, { ok: true }) : json(result.status, { error: result.error, ...(result.deliveryUnknown ? { deliveryUnknown: true } : {}) });
});
