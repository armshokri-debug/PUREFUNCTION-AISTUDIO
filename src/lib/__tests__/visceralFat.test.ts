import { describe, expect, it } from 'vitest';
import { createClientProfile } from '../clients';

/** Mirrors the NewAssessmentView visceral-fat onChange handler. */
function applyVisceralInput(current: number | null, raw: string): number | null {
  if (raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

describe('visceral fat level clearing and entry', () => {
  const base = createClientProfile({
    name: 'Test', email: 't@e.invalid', phaseNumber: 1, phaseName: 'Reposition'
  });

  it('clears the field when the input is emptied', () => {
    const client = { ...base, inBody: { ...base.inBody, visceralFatLevel: 8 } };
    expect(client.inBody.visceralFatLevel).toBe(8);
    const cleared = applyVisceralInput(client.inBody.visceralFatLevel, '');
    expect(cleared).toBeNull();
  });

  it('stores a positive integer when the coach types a value', () => {
    const result = applyVisceralInput(null, '8');
    expect(result).toBe(8);
  });

  it('rejects zero and negative values (never stores 1 as a stuck minimum)', () => {
    expect(applyVisceralInput(null, '0')).toBeNull();
    expect(applyVisceralInput(null, '-3')).toBeNull();
    expect(applyVisceralInput(8, '0')).toBeNull();
  });

  it('never stores NaN from an empty or partial input', () => {
    expect(applyVisceralInput(8, '')).toBeNull();
    expect(applyVisceralInput(null, '')).toBeNull();
  });

  it('accepts decimal values from an InBody report', () => {
    expect(applyVisceralInput(null, '8.5')).toBe(8.5);
  });
});
