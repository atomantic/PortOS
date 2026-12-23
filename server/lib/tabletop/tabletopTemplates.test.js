import { describe, expect, it } from 'vitest';
import { TABLETOP_COMPONENT_KINDS, tabletopKindPluralLabel } from './tabletopTemplates.js';

describe('tabletopKindPluralLabel', () => {
  it('spells the plural of every kind, and the card game play mat', () => {
    expect(TABLETOP_COMPONENT_KINDS.map((kind) => tabletopKindPluralLabel(kind, 'board')))
      .toEqual(['Boards', 'Cards', 'Pieces', 'Tokens', 'Dice', 'Boxes', 'Other']);
    expect(tabletopKindPluralLabel('board', 'card')).toBe('Play mats');
  });
});
