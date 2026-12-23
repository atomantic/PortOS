import { describe, expect, it } from 'vitest';
import { LEARN_COLOR, LEARN_LIMITS, isLearnAnswerCorrect, parseLearnCards } from './postLearnCards.js';
import starters from '../../../data.reference/meatspace/post-starter-decks.json' with { type: 'json' };

describe('parseLearnCards', () => {
  it('reads pasted pipe, double-colon and spreadsheet rows', () => {
    expect(parseLearnCards('capital of France | Paris\r\n\nhablar :: to speak\na | b\tcell two')).toEqual({
      cards: [
        { prompt: 'capital of France', answer: 'Paris' },
        { prompt: 'hablar', answer: 'to speak' },
        { prompt: 'a | b', answer: 'cell two' },
      ],
      skippedLines: [],
    });
  });

  it('takes a third part as the swatch color, and only a color', () => {
    expect(parseLearnCards('Name this | teal | #008080\nName this\tteal\t#004040\nteal | #008080\nodd | a | b').cards).toEqual([
      { prompt: 'Name this', answer: 'teal', color: '#008080' },
      { prompt: 'Name this', answer: 'teal', color: '#004040' },
      { prompt: 'teal', answer: '#008080' },
      { prompt: 'odd', answer: 'a | b' },
    ]);
  });

  it('names the lines that cannot be cards and drops repeats', () => {
    const long = 'x'.repeat(LEARN_LIMITS.textChars + 1);
    expect(parseLearnCards(`no separator\none | uno\none | uno\n| answer only\nprompt only |\n${long} | y`)).toEqual({
      cards: [{ prompt: 'one', answer: 'uno' }],
      skippedLines: [1, 4, 5, 6],
    });
  });
});

describe('isLearnAnswerCorrect', () => {
  it.each([
    ['  to  Speak ', 'To speak', true],
    ['Paris', 'Paris.', true],
    ['don’t', "don't", true],
    ['1914–1918', '1914-1918', true],
    ['ano', 'año', false],
    ['C', 'C++', false],
    ['5', '5!', false],
    ['...', '...', true],
    ['', 'Paris', false],
    [null, 'Paris', false],
    ['bb major', 'B♭ major', true],
    ['F#', 'F♯', true],
    ['B', 'B♭', false],
  ])('%j for %j is %s', (answered, expected, correct) => {
    expect(isLearnAnswerCorrect(answered, expected)).toBe(correct);
  });
});

// The answers are worked out from the notes here, so a wrong card cannot ship.
describe('starter decks', () => {
  const { decks: starterDecks } = starters;
  const LETTERS = 'CDEFGAB';
  const NATURAL = [0, 2, 4, 5, 7, 9, 11];
  const FIFTHS = 'FCGDAEB';
  const pitch = (note) => NATURAL[LETTERS.indexOf(note[0])] + (note.match(/♯/g)?.length ?? 0) - (note.match(/♭/g)?.length ?? 0);
  // Steps on the staff and semitones above the root, both within one octave.
  const above = (root, note) => [
    (LETTERS.indexOf(note[0]) - LETTERS.indexOf(root[0]) + 7) % 7 + 1,
    (pitch(note) - pitch(root) + 12) % 12,
  ].join('/');
  const INTERVALS = {
    '1/0': 'octave', '2/1': 'minor second', '2/2': 'major second', '3/3': 'minor third', '3/4': 'major third', '4/5': 'perfect fourth',
    '4/6': 'augmented fourth', '5/6': 'diminished fifth', '5/7': 'perfect fifth', '6/8': 'minor sixth', '6/9': 'major sixth',
    '7/10': 'minor seventh', '7/11': 'major seventh',
  };
  const SPANS = Object.fromEntries(Object.entries(INTERVALS).map(([key, name]) => [Number(key.split('/')[1]) || 12, name]));
  SPANS[6] = 'tritone';
  const CHORDS = {
    '3/4 5/7': 'major', '3/3 5/7': 'minor', '3/3 5/6': 'diminished', '3/4 5/8': 'augmented', '4/5 5/7': 'suspended fourth', '2/2 5/7': 'suspended second',
    '3/4 5/7 7/10': 'dominant seventh', '3/4 5/7 7/11': 'major seventh', '3/3 5/7 7/10': 'minor seventh', '3/3 5/6 7/10': 'half-diminished seventh',
    '3/3 5/6 7/9': 'diminished seventh', '3/3 5/7 7/11': 'minor major seventh',
  };

  function theoryAnswer(prompt) {
    const interval = prompt.match(/^Interval: (\S+) up to (\S+)$/);
    if (interval) return INTERVALS[above(interval[1], interval[2])];
    const span = prompt.match(/^Usual name of an interval of (\d+) semitones?$/);
    if (span) return SPANS[span[1]];
    const chord = prompt.match(/^Chord quality, root first: (.+)$/);
    if (chord) {
      const [root, ...rest] = chord[1].split(' ');
      return CHORDS[rest.map(note => above(root, note)).join(' ')];
    }
    const [, mode, count, kind, listed] = prompt.match(/^(Major|Minor) key with (?:(\d) (sharp|flat)s? \((.+)\)|no sharps or flats)$/);
    const sharps = kind === 'flat' ? -count : Number(count ?? 0);
    const order = sharps < 0 ? [...FIFTHS].reverse() : [...FIFTHS];
    expect(listed ?? '').toBe(order.slice(0, Math.abs(sharps)).map(letter => letter + (sharps < 0 ? '♭' : '♯')).join(' '));
    // Each sharp moves the key note one fifth up from C major or A minor.
    const at = sharps + (mode === 'Major' ? 1 : 4);
    const accidental = Math.floor(at / 7);
    return `${FIFTHS[(at + 7) % 7]}${accidental > 0 ? '♯' : accidental < 0 ? '♭' : ''} ${mode.toLowerCase()}`;
  }

  it.each(starterDecks.filter(deck => deck.id !== 'color-names'))('has the right answer on every card of $title', ({ cards }) => {
    for (const { prompt, answer } of cards) expect(`${prompt}: ${answer}`).toBe(`${prompt}: ${theoryAnswer(prompt)}`);
  });

  it('never accepts the answer of a card as the answer of a different one', () => {
    for (const { cards } of starterDecks) {
      for (const card of cards) {
        const others = [...new Set(cards.map(other => other.answer))].filter(answer => answer !== card.answer && isLearnAnswerCorrect(answer, card.answer, card.accept));
        // A tritone is written as either of these.
        expect(others.filter(answer => !['tritone', 'augmented fourth', 'diminished fifth'].includes(answer))).toEqual([]);
      }
      expect(new Set(cards.map(({ prompt, color }) => prompt + color)).size).toBe(cards.length);
    }
  });

  it('shows a different swatch for every color name', () => {
    const { cards } = starterDecks.find(deck => deck.id === 'color-names');
    expect(cards.every(card => LEARN_COLOR.test(card.color))).toBe(true);
    expect(new Set(cards.map(card => card.answer)).size).toBe(cards.length);
  });
});
