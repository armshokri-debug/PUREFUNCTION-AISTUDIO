const CURRENT_APP = 'https://armshokri-debug.github.io/PUREFUNCTION-AISTUDIO/';
const RETIRED_APPS = [
  'https://armshokri-debug.github.io/PUREFUNCTION-NEW',
  'https://audiovido.github.io/Purefunction-2'
];

/** Migrate the retired production link; retain explicit staging deployments. */
export function resolveAppUrl(configured?: string) {
  const url = configured?.trim();
  if (!url || RETIRED_APPS.includes(url.replace(/\/+$/, ''))) return CURRENT_APP;
  return url;
}

export const COACH_SIGNUP_QUERY = 'signup';

export function coachSignupLink(base: string) {
  const url = new URL(base);
  url.searchParams.delete('join');
  url.searchParams.set('coach', COACH_SIGNUP_QUERY);
  return url.toString();
}

// The released Production entry point is independent of stale APP_URL secrets.
// QA and local deployments retain their own configured URL.
export function transactionalAppUrl(base: string, projectUrl?: string) {
  let production = false;
  try { production = new URL(projectUrl ?? '').origin === 'https://rugwzvztweiffprkxfdc.supabase.co'; } catch { /* keep non-production base */ }
  return production ? CURRENT_APP : base;
}
export function coachInviteUrl(base: string, projectUrl?: string) {
  return coachSignupLink(transactionalAppUrl(base, projectUrl));
}
export function isCoachSignup(search: string) {
  return new URLSearchParams(search).get('coach') === COACH_SIGNUP_QUERY;
}
