import { describe, expect, it } from 'vitest';
import starters from '../../../../../data.reference/meatspace/post-starter-decks.json';
import { musicLearnCard } from './musicLearnCard';

describe('music Learn cards', () => {
  it('offers four distinct choices for every shipped musical card, without aliases as distractors', () => {
    for (const deck of starters.decks.filter(d => ['intervals-and-chords', 'key-signatures'].includes(d.id))) {
      for (const card of deck.cards) {
        const result = musicLearnCard({ ...card, expected: card.answer });
        expect(result, card.prompt).not.toBeNull();
        expect(new Set(result.choices).size).toBe(4);
        expect(result.choices).toContain(card.answer);
        expect(result.choices.filter(choice => card.accept?.includes(choice))).toEqual([]);
      }
    }
  });
  it('places octave, flats, sharps and ascending chord tones at the correct diatonic steps', () => {
    expect(musicLearnCard({ prompt: 'Interval: D up to D', expected: 'octave' }).staff.notes.map(n => n.step)).toEqual([1, 8]);
    expect(musicLearnCard({ prompt: 'Chord quality, root first: B♭ D F A', expected: 'major seventh' }).staff.notes).toEqual([
      { step: 6, accidental: '♭', name: 'B♭' }, { step: 8, accidental: '', name: 'D' }, { step: 10, accidental: '', name: 'F' }, { step: 12, accidental: '', name: 'A' },
    ]);
    expect(musicLearnCard({ prompt: 'Major key with 2 sharps (F♯ C♯)', expected: 'D major' }).staff.notes).toEqual([{ step: 10, accidental: '♯' }, { step: 7, accidental: '♯' }]);
  });
  it('does not invent a staff for a semitone drill or alter other cards', () => {
    expect(musicLearnCard({ prompt: 'Usual name of an interval of 2 semitones', expected: 'major second' }).staff).toBeNull();
    expect(musicLearnCard({ prompt: 'Name this color', expected: 'teal' })).toBeNull();
  });
});
