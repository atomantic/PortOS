import { describe, expect, it } from 'vitest';
import { validName } from './peerRecord.js';

describe('validName', () => {
  it('returns the trimmed name', () => {
    expect(validName('  box-1 ', 'fallback')).toBe('box-1');
  });

  it.each([undefined, null, '', '   ', 42])('falls back for %j', (value) => {
    expect(validName(value, 'fallback')).toBe('fallback');
  });

  it.each(['null', 'undefined', ' NULL ', 'Undefined'])('treats the stringified absent value %j as missing (#23731)', (value) => {
    expect(validName(value, 'fallback')).toBe('fallback');
  });

  it('keeps names that merely contain the literals', () => {
    expect(validName('null-box', 'fallback')).toBe('null-box');
    expect(validName('NaN', 'fallback')).toBe('NaN');
  });
});
