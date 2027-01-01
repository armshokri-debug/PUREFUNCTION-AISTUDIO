import { describe, expect, it } from 'vitest';
import { localDateOf } from '../workouts';

describe('localDateOf', () => {
  it('returns the local calendar date for a timestamp', () => {
    const ts = new Date(2026, 11, 31, 20, 0, 0).toISOString();
    expect(localDateOf(ts)).toBe('2026-12-31');
  });

  it('falls back to the date slice for invalid input', () => {
    expect(localDateOf('not-a-date')).toBe('not-a-date');
  });
});
