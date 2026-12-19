// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { filterBySearchQuery } from './listSearch';

const rows = [
  { name: 'Tarot Deck', description: 'Major arcana' },
  { name: 'Swarm Safe', description: null },
  { name: 'Untitled', description: 'a TAROT spread' },
];

describe('filterBySearchQuery', () => {
  it('returns the same array when the query is empty or whitespace', () => {
    expect(filterBySearchQuery(rows, '', (r) => [r.name])).toBe(rows);
    expect(filterBySearchQuery(rows, '   ', (r) => [r.name])).toBe(rows);
  });

  it('matches case-insensitively across the fields it is given', () => {
    const hits = filterBySearchQuery(rows, '  TAROT ', (r) => [r.name, r.description]);
    expect(hits.map((r) => r.name)).toEqual(['Tarot Deck', 'Untitled']);
  });

  it('ignores absent or non-string fields instead of throwing', () => {
    expect(filterBySearchQuery(rows, 'swarm', (r) => [r.description, r.name])).toEqual([rows[1]]);
  });

  it('returns an empty array when nothing matches', () => {
    expect(filterBySearchQuery(rows, 'zzz', (r) => [r.name])).toEqual([]);
  });
});
