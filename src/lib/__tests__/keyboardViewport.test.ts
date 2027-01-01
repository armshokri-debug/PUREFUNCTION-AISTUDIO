import {describe, expect, it} from 'vitest';
import {keyboardInsetFromViewport} from '../keyboardViewport';

describe('keyboardInsetFromViewport', () => {
  it('reports keyboard height when visual viewport shrinks', () => {
    expect(keyboardInsetFromViewport(852, 500, 0)).toBe(352);
  });
  it('accounts for visual viewport offset', () => {
    expect(keyboardInsetFromViewport(852, 500, 40)).toBe(312);
  });
  it('never goes negative', () => {
    expect(keyboardInsetFromViewport(852, 852, 0)).toBe(0);
    expect(keyboardInsetFromViewport(852, 900, 0)).toBe(0);
  });
});
