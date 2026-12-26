const CURRENT_APP = 'https://app.pure-function.com/';
const RETIRED_APPS = [
  'https://armshokri-debug.github.io/PUREFUNCTION-AISTUDIO',
  'https://armshokri-debug.github.io/PUREFUNCTION-NEW',
  'https://audiovido.github.io/Purefunction-2'
];
const PRODUCTION_API_ORIGINS = new Set([
  'https://app.pure-function.com',
  'https://rugwzvztweiffprkxfdc.supabase.co'
]);

/** Migrate retired deployment links to the current canonical Production app. */
export function resolveAppUrl(configured?: string) {
  const url = configured?.trim();
  if (!url) return CURRENT_APP;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return CURRENT_APP;
    let pathname = parsed.pathname;
    while (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    const normalized = `${parsed.origin}${pathname}`;
    if (RETIRED_APPS.includes(normalized)) return CURRENT_APP;
  } catch {
    return CURRENT_APP;
  }
  return url;
}

export const COACH_SIGNUP_QUERY = 'signup';

export function coachSignupLink(base: string) {
  const url = new URL(base);
  url.searchParams.delete('join');
  url.searchParams.set('coach', COACH_SIGNUP_QUERY);
  return url.toString();
}

/** Production invitations always land on the canonical Contabo app origin.
 * QA and local projects retain their explicitly configured app URL. */
export function transactionalAppUrl(base: string, projectUrl?: string) {
  let origin = '';
  try { origin = new URL(projectUrl ?? '').origin; } catch { /* use configured environment URL */ }
  return PRODUCTION_API_ORIGINS.has(origin) ? CURRENT_APP : base;
}
export function coachInviteUrl(base: string, projectUrl?: string) {
  return coachSignupLink(transactionalAppUrl(base, projectUrl));
}
export function isCoachSignup(search: string) {
  return new URLSearchParams(search).get('coach') === COACH_SIGNUP_QUERY;
}
