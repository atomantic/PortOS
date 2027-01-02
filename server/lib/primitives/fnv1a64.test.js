import { describe, expect, it } from 'vitest';
import { fnv1a64 } from './fnv1a64.js';

describe('fnv1a64', () => {
  it('gives the published FNV-1a values, which saved reference ids and fingerprints depend on', () => {
    expect(fnv1a64('')).toBe('cbf29ce484222325');
    expect(fnv1a64('a')).toBe('af63dc4c8601ec8c');
    expect(fnv1a64('foobar')).toBe('85944171f73967e8');
  });

  it('tells texts apart that share a long prefix', () => {
    const long = 'x'.repeat(5000);
    expect(fnv1a64(`${long}1`)).not.toBe(fnv1a64(`${long}2`));
  });
});
