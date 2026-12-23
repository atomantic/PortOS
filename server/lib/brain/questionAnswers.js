/** The one-click answers of each Brain question kind, `{ kind: { answerId: label } }`, shared by the server and the client. */

export const QUESTION_ANSWERS = Object.freeze({
  match: Object.freeze({ link: 'Link', 'not-this': 'Not this' }),
  project: Object.freeze({ keep: 'Keep', someday: 'Someday', done: 'Done' }),
  idea: Object.freeze({ drop: 'Drop' }),
});

export const QUESTION_ANSWER_IDS = Object.freeze(Object.values(QUESTION_ANSWERS).flatMap(Object.keys));

/** `[{ id, label }]` for a kind; `[]` for a kind that is answered on another page. */
export const answersOf = (kind) => Object.entries(QUESTION_ANSWERS[kind] ?? {}).map(([id, label]) => ({ id, label }));
