import { describe, expect, it } from 'vitest';
import { resolveAppUrl, transactionalAppUrl } from '../../../supabase/functions/_shared/app-url';

const productionApp = 'https://app.pure-function.com/';
const legacySupabase = 'https://rugwzvztweiffprkxfdc.supabase.co';
const contaboApi = 'https://app.pure-function.com';

describe('transactional app URL', () => {
  it('defaults to the canonical Contabo Production app', () => {
    expect(resolveAppUrl(undefined)).toBe(productionApp);
    expect(resolveAppUrl('   ')).toBe(productionApp);
  });

  it('migrates the previous GitHub Pages app URL', () => {
    expect(resolveAppUrl('https://armshokri-debug.github.io/PUREFUNCTION-AISTUDIO/')).toBe(productionApp);
    expect(resolveAppUrl('https://armshokri-debug.github.io/PUREFUNCTION-NEW')).toBe(productionApp);
  });

  it('preserves an explicitly configured HTTPS QA app URL', () => {
    const qa = 'https://purefunction-qa.pages.dev/';
    expect(resolveAppUrl(qa)).toBe(qa);
    expect(transactionalAppUrl(qa, 'https://nsshdxxdvzzxlmdomixf.supabase.co')).toBe(qa);
  });

  it('pins the Contabo self-hosted API origin to the canonical app', () => {
    expect(transactionalAppUrl('https://old-preview.pages.dev/', contaboApi)).toBe(productionApp);
  });

  it('keeps the previous hosted Production project mapped to the current app', () => {
    expect(transactionalAppUrl('https://old-preview.pages.dev/', legacySupabase)).toBe(productionApp);
  });

  it('builds coach signup links on the selected app origin', () => {
    const url = new URL(resolveAppUrl(undefined));
    url.searchParams.set('join', 'stale');
    const result = new URL((awaitImportCoachSignup(url.toString())));
    expect(result.origin).toBe('https://app.pure-function.com');
    expect(result.searchParams.get('join')).toBeNull();
    expect(result.searchParams.get('coach')).toBe('signup');
  });
});

function awaitImportCoachSignup(base: string) {
  return import('../../../supabase/functions/_shared/app-url').then(({ coachSignupLink }) => coachSignupLink(base));
}
