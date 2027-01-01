import { describe, expect, it } from 'vitest';
import {
  SEQUENCE_HINT_CREDIT_CAP,
  SEQUENCE_MAX_ALIGNMENT_WORDS,
  formatSequenceFirstLetterHint,
  formatSequenceGraduatedHint,
  isMemoryDrillSelfPaced,
  isMemorySequenceSelfPaced,
  isRecallMatch,
  scoreMemoryDrill,
  scoreMemoryElementFlashDrill,
  scoreMemoryFillBlankDrill,
  scoreMemorySequenceDrill,
  scoreSequenceRecall,
  sequenceStarts,
} from './postMemoryText.js';

describe('isRecallMatch', () => {
  it.each([
    // The words are right, whatever a keyboard makes of them.
    ['dont let go', 'Don’t let go!', true],
    ['cafe manana', 'Café mañana', true],
    ['heartbeat', 'heart-beat', true],
    ['you and me', 'You & me', true],
    // An ad-lib in brackets may be left out or typed.
    ['paper boats go home', 'Paper boats (oh) go home', true],
    ['paper boats oh go home', 'Paper boats (oh) go home', true],
    ['oh yeah', '(Oh yeah)', true],
    ['oh', 'Paper boats (oh) go home', false],
    // The words are wrong.
    ['paper boats came home', 'Paper boats go home', false],
    ['home go boats paper', 'Paper boats go home', false],
    // A mark outside Latin letters makes another letter.
    ['か', 'が', false],
    ['', '', false],
    [null, 'Go', false],
  ])('%j for %j is %s', (answered, expected, right) => {
    expect(isRecallMatch(answered, expected)).toBe(right);
  });
});

it('never asks for a line without words', () => {
  expect(sequenceStarts(['Paper boats', '***', 'Rain', 'Rope'])).toEqual([2]);
});

describe('scoreSequenceRecall', () => {
  const line = 'And hydrogen and oxygen and nitrogen and rhenium,';

  it('awards full credit on exact normalized match', () => {
    const res = scoreSequenceRecall('and hydrogen and oxygen and nitrogen and rhenium', line);
    expect(res).toMatchObject({
      matchedWords: 8,
      totalWords: 8,
      wordRatio: 1,
      credit: 1,
      correct: true,
      missedWords: [],
      hintUsed: false,
    });
  });

  it('awards proportional word credit when one word is omitted and reports missed words', () => {
    const res = scoreSequenceRecall('And hydrogen and oxygen and nitrogen and', line);
    expect(res.matchedWords).toBe(7);
    expect(res.totalWords).toBe(8);
    expect(res.wordRatio).toBeCloseTo(7 / 8, 4);
    expect(res.credit).toBeCloseTo(7 / 8, 4);
    expect(res.correct).toBe(false);
    expect(res.missedWords).toEqual(['rhenium']);
  });

  it('awards 0 credit for empty, whitespace, or skipped answers', () => {
    for (const empty of [null, undefined, '', '   ']) {
      const res = scoreSequenceRecall(empty, line);
      expect(res.wordRatio).toBe(0);
      expect(res.credit).toBe(0);
      expect(res.correct).toBe(false);
    }
  });

  it('caps credit and prevents exact pass when hintUsed is true', () => {
    const fullHinted = scoreSequenceRecall(line, line, { hintUsed: true });
    expect(fullHinted.wordRatio).toBe(1);
    expect(fullHinted.credit).toBe(SEQUENCE_HINT_CREDIT_CAP);
    expect(fullHinted.correct).toBe(false);
    expect(fullHinted.hintUsed).toBe(true);

    const lowHinted = scoreSequenceRecall('hydrogen oxygen', line, { hintUsed: true });
    expect(lowHinted.credit).toBeCloseTo(2 / 8, 4);
    expect(lowHinted.correct).toBe(false);
  });

  it('bounds alignment for oversized 20,000-word inputs without quadratic allocation', () => {
    const expected = 'a '.repeat(20_000).trim();
    const answered = 'b '.repeat(20_000).trim();

    const res = scoreSequenceRecall(answered, expected);
    expect(res.matchedWords).toBe(0);
    expect(res.totalWords).toBe(20_000);
    expect(res.wordRatio).toBe(0);
    expect(res.credit).toBe(0);
    expect(res.correct).toBe(false);

    // Order-preserving greedy fallback handles partial overlap above the exact DP threshold.
    const longExpected = Array.from({ length: SEQUENCE_MAX_ALIGNMENT_WORDS + 20 }, (_, i) => `word${i}`).join(' ');
    const longAnswered = Array.from({ length: SEQUENCE_MAX_ALIGNMENT_WORDS + 20 }, (_, i) => (i % 2 === 0 ? `word${i}` : 'miss')).join(' ');
    const partial = scoreSequenceRecall(longAnswered, longExpected);
    expect(partial.matchedWords).toBe((SEQUENCE_MAX_ALIGNMENT_WORDS + 20) / 2);
    expect(partial.wordRatio).toBeCloseTo(0.5, 4);
    expect(partial.correct).toBe(false);

    // Reversed oversized input cannot claim full credit.
    const reversed = Array.from({ length: SEQUENCE_MAX_ALIGNMENT_WORDS + 5 }, (_, i) => `word${i}`).reverse().join(' ');
    const forward = Array.from({ length: SEQUENCE_MAX_ALIGNMENT_WORDS + 5 }, (_, i) => `word${i}`).join(' ');
    const revRes = scoreSequenceRecall(reversed, forward);
    expect(revRes.matchedWords).toBe(1);
    expect(revRes.correct).toBe(false);
  });
});

describe('scoreMemorySequenceDrill', () => {
  it('awards proportional score for partial recall and 0 for skipped/empty runs', () => {
    const partial = scoreMemorySequenceDrill([
      {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: 'And hydrogen and oxygen and nitrogen and',
        responseMs: 10000,
      },
    ], 90000);
    expect(partial.accuracy).toBeCloseTo(0.875, 4);
    expect(partial.score).toBeGreaterThan(70);
    expect(partial.questions[0].wordCredit).toBeCloseTo(0.875, 4);
    expect(partial.questions[0].correct).toBe(false);

    const skipped = scoreMemorySequenceDrill([
      {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: null,
        responseMs: 0,
      },
      {
        prompt: 'And hydrogen and oxygen and nitrogen and rhenium,',
        expected: 'And nickel, neodymium, neptunium, germanium,',
        answered: '   ',
        responseMs: 500,
      },
    ], 90000);
    expect(skipped.accuracy).toBe(0);
    expect(skipped.score).toBe(0);
  });

  it('caps hinted drill score at or below 50', () => {
    const hinted = scoreMemorySequenceDrill([
      {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: 'And hydrogen and oxygen and nitrogen and rhenium,',
        hintUsed: true,
        responseMs: 1000,
      },
    ], 90000);
    expect(hinted.accuracy).toBe(SEQUENCE_HINT_CREDIT_CAP);
    expect(hinted.score).toBeLessThanOrEqual(50);
    expect(hinted.questions[0].correct).toBe(false);

    const hintedSelfPaced = scoreMemorySequenceDrill([
      {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: 'And hydrogen and oxygen and nitrogen and rhenium,',
        hintUsed: true,
        responseMs: 180000,
      },
    ], 90000, { selfPaced: true });
    expect(hintedSelfPaced.score).toBe(50);
  });

  it('scores self-paced sequence drills on pure word-credit accuracy and treats missing/false as legacy timed', () => {
    const fastQuestions = [
      {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: 'And hydrogen and oxygen and nitrogen and',
        responseMs: 1000,
      },
    ];
    const slowQuestions = [
      {
        prompt: "There's antimony, arsenic, aluminum, selenium,",
        expected: 'And hydrogen and oxygen and nitrogen and rhenium,',
        answered: 'And hydrogen and oxygen and nitrogen and',
        responseMs: 180000,
      },
    ];

    const selfPacedFast = scoreMemorySequenceDrill(fastQuestions, 90000, { selfPaced: true });
    const selfPacedSlow = scoreMemorySequenceDrill(slowQuestions, 90000, { selfPaced: true });
    expect(selfPacedFast.accuracy).toBeCloseTo(0.875, 4);
    expect(selfPacedFast.score).toBe(88);
    expect(selfPacedSlow.score).toBe(88);

    const missingModeSlow = scoreMemorySequenceDrill(slowQuestions, 90000);
    const explicitFalseSlow = scoreMemorySequenceDrill(slowQuestions, 90000, { selfPaced: false });
    expect(missingModeSlow.score).toBe(70);
    expect(explicitFalseSlow.score).toBe(70);
  });
});

describe('isMemorySequenceSelfPaced', () => {
  it('resolves explicit true/false markers and treats missing markers as legacy timed (false)', () => {
    expect(isMemorySequenceSelfPaced(null)).toBe(false);
    expect(isMemorySequenceSelfPaced({})).toBe(false);
    expect(isMemorySequenceSelfPaced({ config: { count: 2 } })).toBe(false);
    expect(isMemorySequenceSelfPaced({ selfPaced: true })).toBe(true);
    expect(isMemorySequenceSelfPaced({ selfPaced: false })).toBe(false);
    expect(isMemorySequenceSelfPaced({ config: { selfPaced: true } })).toBe(true);
    expect(isMemorySequenceSelfPaced({ config: { selfPaced: false } })).toBe(false);
    expect(isMemorySequenceSelfPaced({ difficulty: { selfPaced: true } })).toBe(true);
    expect(isMemorySequenceSelfPaced({ difficulty: { selfPaced: false } })).toBe(false);
    // Top-level explicit boolean takes precedence over nested config.
    expect(isMemorySequenceSelfPaced({ selfPaced: false, config: { selfPaced: true } })).toBe(false);
    expect(isMemorySequenceSelfPaced({ selfPaced: true, config: { selfPaced: false } })).toBe(true);
  });
});

describe('isMemoryDrillSelfPaced', () => {
  it('defaults element-flash to self-paced and fill-blank/sequence to timed when marker is missing', () => {
    expect(isMemoryDrillSelfPaced('memory-element-flash', {})).toBe(true);
    expect(isMemoryDrillSelfPaced('memory-element-flash', null)).toBe(true);
    expect(isMemoryDrillSelfPaced('memory-element-flash', { selfPaced: false })).toBe(false);
    expect(isMemoryDrillSelfPaced('memory-fill-blank', {})).toBe(false);
    expect(isMemoryDrillSelfPaced('memory-fill-blank', { selfPaced: true })).toBe(true);
    expect(isMemoryDrillSelfPaced('memory-fill-blank', { config: { selfPaced: true } })).toBe(true);
    expect(isMemoryDrillSelfPaced('memory-sequence', {})).toBe(false);
  });
});

describe('scoreMemoryFillBlankDrill', () => {
  it('normalizes multi-blank answers, overrides tampered correct flags, and computes timed and self-paced scores', () => {
    const questions = [
      {
        prompt: 'The ____ ____ jumps',
        expected: 'quick',
        answered: [
          { index: 1, value: '  QUICK  ', expected: 'quick', correct: false, element: null },
          { index: 2, value: 'hound', expected: 'fox', correct: true },
        ],
        correct: true,
        responseMs: 10000,
      },
      {
        prompt: 'Over the ____ dog',
        expected: 'lazy',
        answered: [
          { index: 2, value: '   ', expected: 'lazy', correct: true },
        ],
        correct: true,
        responseMs: 0,
      },
    ];

    const timed = scoreMemoryFillBlankDrill(questions, 100000);
    // 1 of 3 blanks correct => accuracy = 1/3; 1 of 2 questions answered => avgResponseMs = 10000
    // speedBonus = 1 - 10000/100000 = 0.9 => (1/3) * (0.8 + 0.9 * 0.2) * 100 = 32.67 => 33
    expect(timed).toMatchObject({
      score: 33,
      accuracy: 0.3333,
      completion: 0.5,
      avgResponseMs: 10000,
      answeredCount: 1,
      totalCount: 2,
    });
    expect(timed.questions[0].correct).toBe(false);
    expect(timed.questions[0].answered).toEqual([
      { index: 1, value: 'QUICK', expected: 'quick', correct: true, element: null },
      { index: 2, value: 'hound', expected: 'fox', correct: false },
    ]);
    expect(timed.questions[1].correct).toBe(false);
    expect(timed.questions[1].answered).toEqual([
      { index: 2, value: null, expected: 'lazy', correct: false },
    ]);

    const selfPaced = scoreMemoryFillBlankDrill(questions, 100000, { selfPaced: true });
    expect(selfPaced).toMatchObject({
      score: 33,
      accuracy: 0.3333,
      completion: 0.5,
      avgResponseMs: 10000,
      answeredCount: 1,
      totalCount: 2,
    });
  });

  it('preserves legacy scalar fallback and scores 0 for skipped or empty runs', () => {
    const scalar = scoreMemoryFillBlankDrill([
      { prompt: 'a ____ line', expected: 'test', answered: 'Test!', correct: false, responseMs: 1000 },
      { prompt: 'another ____', expected: 'word', answered: null, correct: true, responseMs: 0 },
    ], 100000, { selfPaced: true });
    expect(scalar).toMatchObject({
      score: 50,
      accuracy: 0.5,
      completion: 0.5,
      avgResponseMs: 1000,
      answeredCount: 1,
      totalCount: 2,
    });
    expect(scalar.questions[0].correct).toBe(true);
    expect(scalar.questions[1].correct).toBe(false);

    const empty = scoreMemoryFillBlankDrill([]);
    expect(empty).toEqual({
      questions: [],
      score: 0,
      accuracy: null,
      completion: null,
      avgResponseMs: null,
      answeredCount: 0,
      totalCount: 0,
    });
  });
});

describe('scoreMemoryElementFlashDrill', () => {
  it('evaluates element answers with normalized matching and computes pure-accuracy self-paced scores', () => {
    const scored = scoreMemoryElementFlashDrill([
      { prompt: 'Hydrogen', expected: 'H', answered: 'h', correct: false, responseMs: 4000, element: 'H' },
      { prompt: 'He (2)', expected: 'Helium', answered: '  HELIUM ', correct: false, responseMs: 60000, element: 'He' },
      { prompt: 'Lithium', expected: 'Li', answered: 'Le', correct: true, responseMs: 2000, element: 'Li' },
      { prompt: 'Beryllium', expected: 'Be', answered: null, correct: true, responseMs: 0, element: 'Be' },
    ], 90000);

    expect(scored).toMatchObject({
      score: 50,
      accuracy: 0.5,
      completion: 0.75,
      avgResponseMs: 22000,
      answeredCount: 3,
      totalCount: 4,
    });
    expect(scored.questions.map((q) => q.correct)).toEqual([true, true, false, false]);
  });

  it('dispatches all supported memory drill types via scoreMemoryDrill and returns null for unknown types', () => {
    expect(scoreMemoryDrill('memory-fill-blank', [{ expected: 'quick', answered: 'quick', responseMs: 500 }], 60000, { selfPaced: true }).score).toBe(100);
    expect(scoreMemoryDrill('memory-element-flash', [{ expected: 'H', answered: 'h', responseMs: 500 }], 60000).score).toBe(100);
    expect(scoreMemoryDrill('memory-sequence', [{ expected: 'alpha beta', answered: 'alpha beta', responseMs: 500 }], 60000, { selfPaced: true }).score).toBe(100);
    expect(scoreMemoryDrill('unknown-memory', [])).toBeNull();
  });
});

describe('formatSequenceFirstLetterHint', () => {
  it('reveals first letters and preserves punctuation', () => {
    expect(formatSequenceFirstLetterHint('And hydrogen, oxygen!')).toBe('A__ h_______, o_____!');
  });

  it('masks remaining letters in contractions and hyphenated compounds while preserving punctuation and one-letter tokens', () => {
    expect(formatSequenceFirstLetterHint("I don't know a well-known fact — really...")).toBe("I d__'_ k___ a w___-_____ f___ — r_____...");
    expect(formatSequenceFirstLetterHint("I'm (well-known) “don’t” (a) —")).toBe("I'_ (w___-_____) “d__’_” (a) —");
  });
});

describe('formatSequenceGraduatedHint', () => {
  const line = 'the quick, brown fox.';

  it('returns full first-letter hints at level 0 and when hintLevel is omitted or invalid', () => {
    expect(formatSequenceGraduatedHint(line, 0)).toBe('t__ q____, b____ f__.');
    expect(formatSequenceGraduatedHint(line)).toBe('t__ q____, b____ f__.');
    expect(formatSequenceGraduatedHint(line, undefined)).toBe('t__ q____, b____ f__.');
    expect(formatSequenceGraduatedHint(line, null)).toBe('t__ q____, b____ f__.');
    expect(formatSequenceGraduatedHint('a b cat', 0)).toBe('a b c__');
    expect(formatSequenceGraduatedHint("don't forget well-known — I", 0)).toBe("d__'_ f_____ w___-_____ — I");
  });

  it('returns alternating first-letter hints at level 1', () => {
    expect(formatSequenceGraduatedHint('the quick brown fox', 1)).toBe('t___ ____ b___ ____');
    expect(formatSequenceGraduatedHint('a quick b fox', 1)).toBe('a ____ b ____');
    expect(formatSequenceGraduatedHint('(Oh) quick brown fox', 1)).toBe('(O___ ____ b___ ____');
    expect(formatSequenceGraduatedHint("(don't) quick well-known fox —", 1)).toBe('(d___ ____ w___ ____ —');
  });

  it('returns word count only at level 2', () => {
    expect(formatSequenceGraduatedHint('the quick brown fox', 2)).toBe('(4 words)');
    expect(formatSequenceGraduatedHint('hello', 2)).toBe('(1 word)');
  });

  it('returns null at level 3 or higher and for blank expected text', () => {
    expect(formatSequenceGraduatedHint(line, 3)).toBeNull();
    expect(formatSequenceGraduatedHint(line, 4)).toBeNull();
    expect(formatSequenceGraduatedHint('', 0)).toBeNull();
    expect(formatSequenceGraduatedHint('   ', 1)).toBeNull();
  });
});
