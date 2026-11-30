import { describe, expect, it } from 'vitest';
import { resolveAppUrl, coachInviteUrl, isCoachSignup, transactionalAppUrl } from '../../../supabase/functions/_shared/app-url';

describe('recovered email links', () => {
  it('points missing and retired production settings at the recovered app', () => {
    const current = 'https://armshokri-debug.github.io/PUREFUNCTION-AISTUDIO/';
    expect(resolveAppUrl()).toBe(current);
    expect(resolveAppUrl('https://audiovido.github.io/Purefunction-2/')).toBe(current);
    expect(resolveAppUrl('https://audiovido.github.io/Purefunction-2')).toBe(current);
    expect(resolveAppUrl(' https://armshokri-debug.github.io/PUREFUNCTION-NEW/ ')).toBe(current);
  });
  it('preserves explicitly configured staging URLs and query token handling', () => {
    expect(resolveAppUrl('https://staging.example.com/')).toBe('https://staging.example.com/');
    const url = new URL(resolveAppUrl()); url.searchParams.set('verify', 'test-token');
    expect(url.pathname).toBe('/PUREFUNCTION-AISTUDIO/');
    expect(url.searchParams.get('verify')).toBe('test-token');
  });
});

describe('coach invite release URL',()=>{
  it('uses verified production path even when APP_URL is stale or points to another site',()=>{
    const url=coachInviteUrl('https://old.example.invalid/broken?join=x#old','https://rugwzvztweiffprkxfdc.supabase.co');
    expect(url).toBe('https://armshokri-debug.github.io/PUREFUNCTION-AISTUDIO/?coach=signup');
    expect(isCoachSignup(new URL(url).search)).toBe(true);
  });
  it('preserves staging and does not recognize lookalike project hosts',()=>{
    expect(coachInviteUrl('https://staging.example.com/','https://rugwzvztweiffprkxfdc.supabase.co.example.invalid')).toBe('https://staging.example.com/?coach=signup');
    expect(isCoachSignup('?coach=other')).toBe(false);
  });
});

it('uses the released origin for both signup verification and recovery in production only', () => {
  const production='https://rugwzvztweiffprkxfdc.supabase.co';
  const stale='https://purefunction-live.pages.dev/';
  expect(transactionalAppUrl(stale,production)).toBe('https://armshokri-debug.github.io/PUREFUNCTION-AISTUDIO/');
  expect(transactionalAppUrl(stale,'https://nsshdxxdvzzxlmdomixf.supabase.co')).toBe(stale);
});
