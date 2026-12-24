// Shared by the email Edge Functions. Sends through Resend (https://resend.com).
// Secrets: RESEND_API_KEY (required), EMAIL_FROM (optional, needs a verified domain),
// TRANSACTIONAL_EMAIL_FROM (optional, for student and coach invitations, sign-up and recovery),
// APP_URL (optional).
import { resolveAppUrl } from './app-url.ts';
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

export const APP_URL = resolveAppUrl(Deno.env.get('APP_URL'));
export { classifyMailFailure, CooldownTracker, cors, DEFAULT_FROM, isValidEmail, json, layout, resolveFromAddress };
export type { SendEmailOptions, SendResult };

/** A blank secret reads as unset: an empty value must never shadow a configured sender. */
function configuredSecret(name?: string): string | undefined {
  if (!name) return undefined;
  const value = Deno.env.get(name)?.trim();
  return value || undefined;
}

function emailSender(senderSecret?: 'TRANSACTIONAL_EMAIL_FROM') {
  return async (to: string, subject: string, html: string, options?: SendEmailOptions): Promise<SendResult> => {
    const result = await sendEmailWith(
      {
        apiKey: Deno.env.get('RESEND_API_KEY'),
        from: configuredSecret(senderSecret) ?? configuredSecret('EMAIL_FROM')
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
