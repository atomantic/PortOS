import { describe, expect, it } from 'vitest';
import { LEARN_LIMITS, isLearnAnswerCorrect, parseLearnCards } from './postLearnCards.js';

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
  ])('%j for %j is %s', (answered, expected, correct) => {
    expect(isLearnAnswerCorrect(answered, expected)).toBe(correct);
  });
});
