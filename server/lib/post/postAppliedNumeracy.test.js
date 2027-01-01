import { describe, expect, it } from 'vitest';
import {
  APPLIED_NUMERACY_FAMILIES,
  generateAppliedNumeracyDrill,
  parseAppliedNumeracyAnswer,
  scoreAppliedNumeracyDrill,
} from './postAppliedNumeracy.js';

describe('Applied Numeracy', () => {
  it('generates reproducible packs from a seed', () => {
    const config = { seed: 4443, count: 5, difficulty: 2 };
    const first = generateAppliedNumeracyDrill(config);
    expect(first.questions).toHaveLength(5);
    expect(generateAppliedNumeracyDrill(config)).toEqual(first);
  });

  it.each(APPLIED_NUMERACY_FAMILIES)('scores a server-rebuilt %s fixture', (family) => {
    const drill = generateAppliedNumeracyDrill({ seed: 12, family, count: 1, difficulty: 2 });
    const result = scoreAppliedNumeracyDrill(
      [{ answered: drill.questions[0].answerDisplay, responseMs: 1000 }],
      120000,
      drill.config,
    );
    expect(result.questions[0]).toMatchObject({ correct: true, prompt: drill.questions[0].prompt });
    expect(result.accuracy).toBe(1);
  });

  it('accepts equivalent fractions but rejects a zero denominator', () => {
    const drill = generateAppliedNumeracyDrill({ seed: 8, family: 'ratio', count: 1, difficulty: 3 });
    const [, blue, yellow] = drill.questions[0].prompt.match(/(\d+) blue tiles and (\d+) yellow/);
    const fraction = `${blue}/${Number(blue) + Number(yellow)}`;
    const result = scoreAppliedNumeracyDrill([{ answered: fraction, responseMs: 1000 }], 120000, drill.config);

    expect(result.questions[0].correct).toBe(true);
    expect(parseAppliedNumeracyAnswer('-2.5')).toEqual({ value: -2.5, unit: null });
    expect(parseAppliedNumeracyAnswer('3/0')).toBe(null);
  });

  it('scores Level 3 ratio questions with 0.005 absolute tolerance across seeds while rejecting out-of-band answers', () => {
    const distinctExpected = new Set();
    for (let seed = 0; seed < 100; seed += 1) {
      const drill = generateAppliedNumeracyDrill({ seed, family: 'ratio', count: 1, difficulty: 3 });
      const question = drill.questions[0];
      distinctExpected.add(question.expected);

      expect(question.tolerance).toEqual({ absolute: 0.005 });
      expect(question.promptLabel).not.toMatch(/\d/);

      const [, blue, yellow] = question.prompt.match(/(\d+) blue tiles and (\d+) yellow/);
      const exactFraction = `${blue}/${Number(blue) + Number(yellow)}`;
      const twoDecimals = question.expected.toFixed(2);
      const threeDecimals = question.expected.toFixed(3);
      const outOfBand = (question.expected + 0.006).toFixed(3);

      for (const valid of [question.answerDisplay, twoDecimals, threeDecimals, exactFraction]) {
        const res = scoreAppliedNumeracyDrill([{ answered: valid, responseMs: 1000 }], 120000, drill.config);
        expect(res.questions[0].correct, `seed=${seed} answer=${valid}`).toBe(true);
      }

      const rejected = scoreAppliedNumeracyDrill([{ answered: outOfBand, responseMs: 1000 }], 120000, drill.config);
      expect(rejected.questions[0].correct, `seed=${seed} outOfBand=${outOfBand}`).toBe(false);
    }

    // Confirm neighboring candidate fractions are separated by more than 0.005 and
    // coarse 1-decimal approximations of repeating fractions (unlike exact answers such as 0.4) are rejected.
    const sorted = [...distinctExpected].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      expect(sorted[i] - sorted[i - 1]).toBeGreaterThan(0.005);
    }

    const repeatingSeed = Array.from({ length: 100 }, (_, seed) => seed).find((seed) => {
      const q = generateAppliedNumeracyDrill({ seed, family: 'ratio', count: 1, difficulty: 3 }).questions[0];
      return Math.abs(q.expected - 1 / 3) < 1e-9;
    });
    expect(repeatingSeed).toBeDefined();
    const repeatingDrill = generateAppliedNumeracyDrill({ seed: repeatingSeed, family: 'ratio', count: 1, difficulty: 3 });
    expect(scoreAppliedNumeracyDrill([{ answered: '0.3', responseMs: 1000 }], 120000, repeatingDrill.config).questions[0].correct).toBe(false);
    expect(scoreAppliedNumeracyDrill([{ answered: '0.34', responseMs: 1000 }], 120000, repeatingDrill.config).questions[0].correct).toBe(false);

    // Levels 1 and 2 ratio questions keep exact scoring without tolerance.
    for (const difficulty of [1, 2]) {
      const lowerDrill = generateAppliedNumeracyDrill({ seed: 8, family: 'ratio', count: 1, difficulty });
      expect(lowerDrill.questions[0].tolerance).toBeUndefined();
    }
  });

  it('accepts thousands-grouped numbers and leading-dot decimals while rejecting malformed patterns', () => {
    expect(parseAppliedNumeracyAnswer('4,000')).toEqual({ value: 4000, unit: null });
    expect(parseAppliedNumeracyAnswer('4,000 m')).toEqual({ value: 4000, unit: 'm' });
    expect(parseAppliedNumeracyAnswer('1,250.5')).toEqual({ value: 1250.5, unit: null });
    expect(parseAppliedNumeracyAnswer('-1,250.5 meters')).toEqual({ value: -1250.5, unit: 'm' });
    expect(parseAppliedNumeracyAnswer('1,000,000')).toEqual({ value: 1000000, unit: null });
    expect(parseAppliedNumeracyAnswer('.25')).toEqual({ value: 0.25, unit: null });
    expect(parseAppliedNumeracyAnswer('-.5')).toEqual({ value: -0.5, unit: null });
    expect(parseAppliedNumeracyAnswer('.5 km')).toEqual({ value: 0.5, unit: 'km' });

    for (const invalid of ['1,2', ',500', '1,,000', '1,2345', '1234,567', '0,25', '0,250', '.', '-.', '1,000.']) {
      expect(parseAppliedNumeracyAnswer(invalid), invalid).toBe(null);
    }

    const unitDrill = generateAppliedNumeracyDrill({ seed: 10, family: 'unit', count: 1, difficulty: 1 });
    const unitQuestion = unitDrill.questions[0];
    const formattedUnit = `${unitQuestion.expected.toLocaleString('en-US')} ${unitQuestion.unit}`;
    expect(scoreAppliedNumeracyDrill([{ answered: formattedUnit, responseMs: 1000 }], 120000, unitDrill.config).questions[0].correct).toBe(true);

    const ratioDrill = generateAppliedNumeracyDrill({ seed: 8, family: 'ratio', count: 1, difficulty: 3 });
    const ratioExpected = ratioDrill.questions[0].expected;
    const leadingDotDecimal = String(ratioExpected).replace(/^0/, '');
    expect(leadingDotDecimal.startsWith('.')).toBe(true);
    expect(scoreAppliedNumeracyDrill([{ answered: leadingDotDecimal, responseMs: 1000 }], 120000, ratioDrill.config).questions[0].correct).toBe(true);
  });

  it('reads a bare number as the requested unit while still converting named units', () => {
    const drill = generateAppliedNumeracyDrill({ seed: 10, family: 'unit', count: 1, difficulty: 1 });
    const question = drill.questions[0];
    const units = Object.entries(question.unitOptions);
    const [alternateUnit, alternateFactor] = units.find(([unit]) => unit !== question.unit);
    const equivalent = question.expected * question.unitOptions[question.unit] / alternateFactor;

    const accepted = scoreAppliedNumeracyDrill([{ answered: `${equivalent} ${alternateUnit}`, responseMs: 1000 }], 120000, drill.config);
    const bareNumber = scoreAppliedNumeracyDrill([{ answered: String(question.expected), responseMs: 1000 }], 120000, drill.config);
    // The unit is assumed, not ignored: the same digits under another unit stay wrong.
    const bareWrongMagnitude = scoreAppliedNumeracyDrill([{ answered: String(equivalent), responseMs: 1000 }], 120000, drill.config);
    const wrongUnit = scoreAppliedNumeracyDrill([{ answered: `${question.expected} bananas`, responseMs: 1000 }], 120000, drill.config);

    expect(accepted.questions[0].correct).toBe(true);
    expect(bareNumber.questions[0].correct).toBe(true);
    expect(bareWrongMagnitude.questions[0].correct).toBe(false);
    expect(wrongUnit.questions[0].correct).toBe(false);
  });

  it('ignores a redundant noun on a question that has no unit of its own', () => {
    const drill = generateAppliedNumeracyDrill({ seed: 22, family: 'rate', count: 1, difficulty: 2 });
    const question = drill.questions[0];
    const result = scoreAppliedNumeracyDrill([{ answered: `${question.expected} cards`, responseMs: 1000 }], 120000, drill.config);

    expect(question.unit).toBeUndefined();
    expect(result.questions[0].correct).toBe(true);
  });

  it('keeps the expected value out of the prompt label', () => {
    // The label must carry no digits at all — the leak it guards against was an
    // example built from the answer ("for example, 4000 ml").
    const drill = generateAppliedNumeracyDrill({ seed: 10, count: 10, difficulty: 2 });
    drill.questions.forEach((question) => {
      expect(question.promptLabel).not.toMatch(/\d/);
    });
  });

  it('honors inclusive absolute and relative tolerance boundaries', () => {
    const absolute = generateAppliedNumeracyDrill({ seed: 5, family: 'estimate', count: 1, difficulty: 1 });
    const absoluteQuestion = absolute.questions[0];
    const absoluteResult = scoreAppliedNumeracyDrill([{
      answered: String(absoluteQuestion.expected + absoluteQuestion.tolerance.absolute), responseMs: 1000,
    }], 120000, absolute.config);
    const relative = generateAppliedNumeracyDrill({ seed: 5, family: 'estimate', count: 1, difficulty: 2 });
    const relativeQuestion = relative.questions[0];
    const relativeResult = scoreAppliedNumeracyDrill([{
      answered: String(relativeQuestion.expected * (1 + relativeQuestion.tolerance.relative)), responseMs: 1000,
    }], 120000, relative.config);

    expect(absoluteResult.questions[0].correct).toBe(true);
    expect(relativeResult.questions[0].correct).toBe(true);
  });

  it('ignores client-supplied prompts and answer keys', () => {
    const drill = generateAppliedNumeracyDrill({ seed: 22, family: 'rate', count: 1, difficulty: 2 });
    const result = scoreAppliedNumeracyDrill([{
      prompt: 'client replacement', expected: 999999, answered: '999999', correct: true, responseMs: 1000,
    }], 120000, drill.config);

    expect(result.questions[0].prompt).toBe(drill.questions[0].prompt);
    expect(result.questions[0].correct).toBe(false);
  });

  it('scores pure accuracy when selfPaced is enabled and keeps timed speedBonus otherwise', () => {
    const drill = generateAppliedNumeracyDrill({ seed: 31, family: 'percentage', count: 2, difficulty: 1 });
    const slowCorrect = drill.questions.map(question => ({
      answered: String(question.expected),
      responseMs: 120000,
    }));
    const fastWrong = drill.questions.map(() => ({
      answered: '-999999',
      responseMs: 100,
    }));

    expect(scoreAppliedNumeracyDrill(slowCorrect, 120000, drill.config, { selfPaced: true }).score).toBe(100);
    expect(scoreAppliedNumeracyDrill(fastWrong, 120000, drill.config, { selfPaced: true }).score).toBe(0);
    expect(scoreAppliedNumeracyDrill(slowCorrect, 120000, drill.config).score).toBe(80);
    expect(scoreAppliedNumeracyDrill(fastWrong, 120000, drill.config).score).toBeGreaterThan(0);
  });

  it('preserves unclamped nonnegative finite avgResponseMs for selfPaced while keeping timed avgResponseMs clamped', () => {
    const drill = generateAppliedNumeracyDrill({ seed: 31, family: 'percentage', count: 1, difficulty: 1 });
    const aboveCap = [{ answered: String(drill.questions[0].expected), responseMs: 300000 }];

    const selfPacedResult = scoreAppliedNumeracyDrill(aboveCap, 120000, drill.config, { selfPaced: true });
    expect(selfPacedResult.score).toBe(100);
    expect(selfPacedResult.questions[0].responseMs).toBe(300000);
    expect(selfPacedResult.avgResponseMs).toBe(300000);

    const timedResult = scoreAppliedNumeracyDrill(aboveCap, 120000, drill.config);
    expect(timedResult.score).toBe(80);
    expect(timedResult.avgResponseMs).toBe(120000);

    const multiDrill = generateAppliedNumeracyDrill({ seed: 32, family: 'percentage', count: 3, difficulty: 1 });
    const mixedResponses = [
      { answered: String(multiDrill.questions[0].expected), responseMs: 300000 },
      { answered: String(multiDrill.questions[1].expected), responseMs: -500 },
      { answered: String(multiDrill.questions[2].expected), responseMs: Number.POSITIVE_INFINITY },
    ];
    expect(scoreAppliedNumeracyDrill(mixedResponses, 120000, multiDrill.config, { selfPaced: true }).avgResponseMs).toBe(100000);
  });
});
