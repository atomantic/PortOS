import { describe, expect, it } from 'vitest';
import { mergeWorkCast } from './workCast.js';

const linkedCharacter = (id, name, payload = {}) => ({ role: 'character', ingredient: { id, type: 'character', name, payload } });
const linkedPlace = (id, name, payload = {}) => ({ role: 'place', ingredient: { id, type: 'place', name, payload } });

describe('mergeWorkCast', () => {
  it('returns the bible as is when nothing is linked', () => {
    const characters = [{ id: 'wr-char-1', name: 'Mara', physicalDescription: 'a keeper' }];
    const places = [{ id: 'wr-place-1', slugline: 'INT. LAMP ROOM - NIGHT', description: 'brass' }];
    expect(mergeWorkCast({ characters, places, linked: [] })).toEqual({ characters, places });
  });

  it('returns linked characters and places, flat, when the bible is empty, and ignores other types', () => {
    const merged = mergeWorkCast({ linked: [
      linkedCharacter('cat-1', 'Iris', { physicalDescription: 'a ferrywoman', referenceSheetImageRef: 'iris.png' }),
      linkedPlace('cat-2', 'Pier', { description: 'wet planks' }),
      { role: 'reference', ingredient: { id: 'cat-3', type: 'object', name: 'Lamp', payload: {} } },
    ] });
    expect(merged.characters).toEqual([{ physicalDescription: 'a ferrywoman', referenceSheetImageRef: 'iris.png', id: 'cat-1', name: 'Iris', type: 'character' }]);
    expect(merged.places).toEqual([{ description: 'wet planks', id: 'cat-2', name: 'Pier', type: 'place' }]);
  });

  it('keeps the bible entry authoritative and carries over only what it leaves empty, matching names case-insensitively', () => {
    const { characters } = mergeWorkCast({
      characters: [{ id: 'wr-char-1', name: 'Mara', physicalDescription: 'a keeper', identityPack: {}, referenceSheetImageRef: '' }],
      linked: [linkedCharacter('cat-1', 'MARA', {
        physicalDescription: 'someone else', identityPack: { anchors: ['coat'] }, referenceSheetImageRef: 'mara.png',
      })],
    });
    expect(characters).toEqual([{
      id: 'wr-char-1', name: 'Mara', physicalDescription: 'a keeper', identityPack: { anchors: ['coat'] }, referenceSheetImageRef: 'mara.png',
    }]);
  });

  it('matches a linked place to a bible place by normalized slugline or name', () => {
    const { places } = mergeWorkCast({
      places: [{ id: 'wr-place-1', slugline: 'INT. KITCHEN — NIGHT', description: '' }],
      linked: [linkedPlace('cat-1', 'Kitchen', { slugline: 'int kitchen - night', description: 'tiled, humming' })],
    });
    expect(places).toHaveLength(1);
    expect(places[0]).toMatchObject({ id: 'wr-place-1', description: 'tiled, humming' });
  });

  it('lists an entry linked twice once', () => {
    const { characters } = mergeWorkCast({ linked: [linkedCharacter('cat-1', 'Iris', { physicalDescription: 'a' }), linkedCharacter('cat-1', 'Iris', { notes: 'b' })] });
    expect(characters).toHaveLength(1);
    expect(characters[0]).toMatchObject({ physicalDescription: 'a', notes: 'b' });
  });
});
