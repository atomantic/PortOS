import { describe, expect, it } from 'vitest';
import { answersOf, QUESTION_OPERATION_IDS, questionButtons, undoOf } from './questionAnswers.js';

describe('question buttons', () => {
  it.each([
    ['match', ['link', 'not-now', 'open', 'not-this']],
    ['project', ['keep', 'not-now', 'open', 'someday', 'done']],
    ['idea', ['develop', 'not-now', 'open', 'drop']],
    ['goal', ['open', 'not-now']],
    ['autobiography', ['open', 'not-now']],
  ])('puts the constructive button of a %s question first, "Not now" second, and putting the subject away last', (kind, order) => {
    expect(questionButtons(kind)).toEqual(order);
  });

  it('can take back every answer that changes something', () => {
    const answers = ['match', 'project', 'idea', 'goal'].flatMap((kind) => answersOf(kind)).map(({ id }) => id);
    expect(answers.filter((id) => undoOf(id) === null)).toEqual(['keep']);
    expect(QUESTION_OPERATION_IDS).toEqual(expect.arrayContaining(answers.filter((id) => undoOf(id)).map(undoOf)));
  });
});
