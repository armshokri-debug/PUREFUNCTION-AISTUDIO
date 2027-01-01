import { supabase, supabaseUrl } from './supabase';

export type DeleteAccountResult =
  | { ok: true; status: 'completed' }
  | { ok: false; error: string; retryable: boolean };

/**
 * Self-service account deletion (Apple Guideline 5.1.1(v)): permanently deletes
 * the signed-in user's own account and data via the delete-account Edge Function.
 * Identity comes from the session token; no user id is sent.
 */
export async function deleteAccountRemote(): Promise<DeleteAccountResult> {
  if (!supabase) {
    return { ok: false, error: 'Cloud is not configured.', retryable: false };
  }
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) {
    return { ok: false, error: 'Sign in again.', retryable: false };
  }

  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/delete-account`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ confirm: true })
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      status?: string;
      error?: string;
      message?: string;
      msg?: string;
      retryable?: boolean;
    };
    if (res.ok && body.ok === true && body.status === 'completed') {
      return { ok: true, status: 'completed' };
    }
    const msg = (body.error || body.message || body.msg || '').trim();
    if (msg) {
      return { ok: false, error: msg, retryable: body.retryable === true || res.status >= 500 };
    }
    if (res.status === 401) return { ok: false, error: 'Sign in again.', retryable: false };
    if (res.status === 404) {
      return { ok: false, error: 'Account deletion service is not deployed yet. Contact the studio to delete your account.', retryable: false };
    }
    return { ok: false, error: 'Could not confirm account deletion. Retry safely.', retryable: res.status >= 500 };
  } catch {
    return {
      ok: false,
      error: 'Connection interrupted before deletion finished. Check your internet and retry to resume safely.',
      retryable: true
    };
  }
}
