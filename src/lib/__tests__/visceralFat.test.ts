import { describe, expect, it } from 'vitest';
import { createClientProfile } from '../clients';
import { parseVisceralFatLevel } from '../assessments';

describe('visceral fat level clearing and entry', () => {
  const base = createClientProfile({
    name: 'Test', email: 't@e.invalid', phaseNumber: 1, phaseName: 'Reposition'
  });

  it('clears the field when the input is emptied', () => {
    const client = { ...base, inBody: { ...base.inBody, visceralFatLevel: 8 } };
    expect(client.inBody.visceralFatLevel).toBe(8);
    expect(parseVisceralFatLevel('')).toBeNull();
  });

  it('stores a positive integer when the coach types a value', () => {
    expect(parseVisceralFatLevel('8')).toBe(8);
  });

  it('rejects zero and negative values (never stores 1 as a stuck minimum)', () => {
    expect(parseVisceralFatLevel('0')).toBeNull();
    expect(parseVisceralFatLevel('-3')).toBeNull();
  });

  it('never stores NaN from an empty or non-numeric input', () => {
    expect(parseVisceralFatLevel('')).toBeNull();
    expect(parseVisceralFatLevel('   ')).toBeNull();
    expect(parseVisceralFatLevel('abc')).toBeNull();
  });

  it('accepts decimal values from an InBody report', () => {
    expect(parseVisceralFatLevel('8.5')).toBe(8.5);
  });
});
