/**
 * Mindbody integration types + pure matching logic (prototype, flag OFF).
 * The browser/iOS app never holds Mindbody secrets: all calls go through the
 * `mindbody-sync` Edge Function. See docs/MINDBODY_INTEGRATION.md.
 */

export const mindbodyEnabled =
  (import.meta.env.VITE_ENABLE_MINDBODY as string | undefined) === 'true';

export interface MindbodyClient {
  Id: string;
  FirstName?: string;
  LastName?: string;
  Email?: string | null;
  MobilePhone?: string | null;
}

export interface AppClientRef {
  id: string;
  email: string;
}

export type MatchResult =
  | { status: 'matched'; appClientId: string; mindbodyId: string; via: 'email' }
  | { status: 'ambiguous'; email: string; appClientIds: string[]; mindbodyIds: string[] }
  | { status: 'unmatched-mindbody'; mindbodyId: string; email: string }
  | { status: 'unmatched-app'; appClientId: string; email: string };

export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

/**
 * Match Mindbody clients to app clients by exact normalized email only.
 * Duplicates on either side are reported ambiguous and never auto-linked:
 * a wrong link would expose one person's training data to another.
 * Name/phone fuzzy matching is deliberately not done automatically.
 */
export function matchClients(app: AppClientRef[], mindbody: MindbodyClient[]): MatchResult[] {
  const appByEmail = new Map<string, AppClientRef[]>();
  for (const a of app) {
    const e = normalizeEmail(a.email);
    if (!e) continue;
    appByEmail.set(e, [...(appByEmail.get(e) ?? []), a]);
  }
  const mbByEmail = new Map<string, MindbodyClient[]>();
  for (const m of mindbody) {
    const e = normalizeEmail(m.Email);
    if (!e) continue;
    mbByEmail.set(e, [...(mbByEmail.get(e) ?? []), m]);
  }

  const results: MatchResult[] = [];
  const seenApp = new Set<string>();
  for (const [email, mbs] of mbByEmail) {
    const apps = appByEmail.get(email) ?? [];
    if (apps.length === 1 && mbs.length === 1) {
      results.push({ status: 'matched', appClientId: apps[0].id, mindbodyId: mbs[0].Id, via: 'email' });
      seenApp.add(apps[0].id);
    } else if (apps.length > 0) {
      results.push({
        status: 'ambiguous',
        email,
        appClientIds: apps.map((a) => a.id),
        mindbodyIds: mbs.map((m) => m.Id)
      });
      apps.forEach((a) => seenApp.add(a.id));
    } else {
      for (const m of mbs) results.push({ status: 'unmatched-mindbody', mindbodyId: m.Id, email });
    }
  }
  for (const a of app) {
    if (!seenApp.has(a.id)) {
      results.push({ status: 'unmatched-app', appClientId: a.id, email: normalizeEmail(a.email) });
    }
  }
  return results;
}
