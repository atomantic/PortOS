import { describe, expect, it } from 'vitest';
import { isRecallMatch, sequenceStarts } from './postMemoryText.js';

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
