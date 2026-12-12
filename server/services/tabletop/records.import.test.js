/**
 * Re-importing a deck refreshes the cards it already added instead of duplicating them, and keeps the designer's rules text.
 */

import { describe, expect, it } from 'vitest';
import { tabletopCardBackFor } from '../../lib/tabletop/tabletopTemplates.js';
import { mergeImportedComponents } from './records.js';

const existing = {
  id: 'cmp-1',
  kind: 'card',
  name: 'Ace of Hearts',
  group: 'Night deck',
  quantity: 1,
  text: 'Draw a card.',
  notes: 'Designer note',
  prompt: 'an ace',
  status: 'approved',
  imageRefs: ['old.png', 'ace.png'],
  primaryImageRef: 'ace.png',
  cardBack: false,
  source: { deckId: 'deck-1', cardKey: 'hearts-A' },
};

describe('mergeImportedComponents', () => {
  it('refreshes a matching source in place and keeps rules text and notes', () => {
    const entry = {
      ...existing,
      name: 'Ace of Hearts, revised',
      group: 'Renamed source deck',
      text: '',
      notes: '',
      imageRefs: ['ace.png', 'ace-v2.png'],
      primaryImageRef: 'ace-v2.png',
      status: 'draft',
    };
    const { components, added, updated } = mergeImportedComponents([existing], [entry], () => 'cmp-new');
    expect(added).toBe(0);
    expect(updated).toBe(1);
    expect(components).toHaveLength(1);
    expect(components[0]).toMatchObject({
      id: 'cmp-1',
      name: 'Ace of Hearts, revised',
      group: 'Night deck',
      text: 'Draw a card.',
      notes: 'Designer note',
      primaryImageRef: 'ace-v2.png',
      status: 'draft',
    });
    expect(components[0].imageRefs.at(-1)).toBe('ace-v2.png');
  });

  it('keeps an approval when the same image is imported again, and does not add a second copy', () => {
    const again = { ...existing, text: '', notes: '', status: 'draft' };
    const first = mergeImportedComponents([existing], [again, again], () => 'cmp-new');
    expect(first).toMatchObject({ added: 0, updated: 2 });
    expect(first.components).toHaveLength(1);
    expect(first.components[0].status).toBe('approved');
    expect(first.components[0].text).toBe('Draw a card.');
  });

  it('selects the backing artwork from the right imported deck when names match', () => {
    const back = { ...existing, id: 'cmp-b1', cardBack: true, source: { deckId: 'deck-1', cardKey: 'back' } };
    const other = { ...back, id: 'cmp-b2', source: { deckId: 'deck-2', cardKey: 'back' } };
    expect(tabletopCardBackFor(existing, [other, back])).toBe(back);
    expect(tabletopCardBackFor(existing, [other])).toBeNull();
    const custom = { ...back, group: 'Custom', source: null };
    expect(tabletopCardBackFor({ ...existing, group: 'Custom' }, [other, back, custom])).toBe(custom);
  });

  it('adds a source it has not seen, then refreshes that add within the same batch', () => {
    const entry = { ...existing, source: { deckId: 'deck-1', cardKey: 'hearts-2' }, name: 'Two' };
    const { components, added, updated } = mergeImportedComponents([], [entry, { ...entry, name: 'Two, revised' }], () => 'cmp-new');
    expect(added).toBe(1);
    expect(updated).toBe(1);
    expect(components.map((c) => c.name)).toEqual(['Two, revised']);
  });
});
