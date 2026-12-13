/**
 * A stored rules spec written before a field was retired still reads back, so the next save doesn't erase it.
 */

import { describe, expect, it } from 'vitest';
import { starterTabletopRules } from '../../lib/tabletop/tabletopRules.js';
import { sanitizeTabletopGame } from './records.js';

const game = (rules) => ({ id: 'tabletop-11111111-1111-4111-8111-111111111111', name: 'Harbor test', rules });

describe('stored tabletop rules', () => {
  it('drops the retired finishRound trigger flag and keeps the rest of the spec', () => {
    const current = starterTabletopRules({ components: [] });
    const trigger = { when: { left: { resource: 'vp' }, cmp: '>=', right: 10 }, winner: 'score' };
    const legacy = { ...current, end: { ...current.end, triggers: [{ ...trigger, finishRound: true }] } };

    expect(sanitizeTabletopGame(game(legacy)).rules).toEqual({ ...current, end: { ...current.end, triggers: [trigger] } });
  });

  it('still reads a spec that no longer parses as no rules', () => {
    expect(sanitizeTabletopGame(game({ version: 1, zones: 'lots' })).rules).toBeNull();
  });
});
