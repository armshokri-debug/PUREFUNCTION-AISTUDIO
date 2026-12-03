// Shared by the email Edge Functions. Sends through Resend (https://resend.com).
// Secrets: RESEND_API_KEY (required), EMAIL_FROM (optional, needs a verified domain),
// TRANSACTIONAL_EMAIL_FROM (optional, for student and coach invitations, sign-up and recovery),
// APP_URL (optional).
import { resolveAppUrl } from './app-url.ts';
import { readTenantMail } from './tenant-mail.ts';
import {
  classifyMailFailure,
  CooldownTracker,
  cors,
  DEFAULT_FROM,
  isValidEmail,
  json,
  layout,
  resolveFromAddress,
  sendEmailWith,
  type SendEmailOptions,
  type SendResult
} from './email-core.ts';

const tenant = readTenantMail(name => Deno.env.get(name));
export const APP_URL = tenant?.appUrl ?? resolveAppUrl(Deno.env.get('APP_URL'));
export const EMAIL_BRAND = tenant?.brand;
export { classifyMailFailure, CooldownTracker, cors, DEFAULT_FROM, isValidEmail, json, layout, resolveFromAddress };
export type { SendEmailOptions, SendResult };

function emailSender(senderSecret?: 'TRANSACTIONAL_EMAIL_FROM') {
  return async (to: string, subject: string, html: string, options?: SendEmailOptions): Promise<SendResult> => {
    if (tenant && !tenant.enabled) return { ok: false, status: 503, error: 'Tenant email is disabled pending acceptance.' };
    const result = await sendEmailWith(
      {
        apiKey: Deno.env.get('RESEND_API_KEY'),
        from: tenant ? (senderSecret ? tenant.transactionalFrom : tenant.from) :
          ((senderSecret ? Deno.env.get(senderSecret) : undefined) ?? Deno.env.get('EMAIL_FROM'))
      },
      to,
      subject,
      html,
      options
    );
    // Provider acceptance is not recipient delivery; never log addresses, bodies or tokens.
    if (result.ok) console.info(JSON.stringify({ event: 'email_provider_accepted' }));
    else console.warn(JSON.stringify({ event: 'email_provider_failure', reason: classifyMailFailure(result), status: result.status }));
    return result;
  };
}

export const sendEmail = emailSender();
export const sendTransactionalEmail = emailSender('TRANSACTIONAL_EMAIL_FROM');
