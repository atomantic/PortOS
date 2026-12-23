/**
 * The buttons of the Brain's daily question: their one order, and the answers among them, shared by the server and every place that shows the question.
 */

const ANSWER_LABELS = Object.freeze({ link: 'Link', 'not-this': 'Not this', keep: 'Keep', someday: 'Someday', done: 'Done', drop: 'Drop' });

// In display order: the constructive button first (the only highlighted one), "Not now" second, and the one that
// puts the subject away last. `develop` opens the "Develop as…" menu, `open` follows the question's link and
// `not-now` is the Review Queue's snooze; the others are answers.
const BUTTONS = Object.freeze({
  match: Object.freeze(['link', 'not-now', 'open', 'not-this']),
  project: Object.freeze(['keep', 'not-now', 'open', 'someday', 'done']),
  idea: Object.freeze(['develop', 'not-now', 'open', 'drop']),
  goal: Object.freeze(['open', 'not-now']),
  autobiography: Object.freeze(['open', 'not-now']),
});

/** The button ids of a question kind in display order; the first is the highlighted one. */
export const questionButtons = (kind) => BUTTONS[kind] ?? BUTTONS.goal;

/** `[{ id, label }]` for a kind; `[]` for a kind that is answered on another page. */
export const answersOf = (kind) => questionButtons(kind).filter((id) => ANSWER_LABELS[id]).map((id) => ({ id, label: ANSWER_LABELS[id] }));

/** The operation that takes an answer back; null for `keep`, which changes nothing but the record's date. */
export const undoOf = (answer) => (answer === 'keep' ? null : `undo-${answer}`);

/** Every operation a question accepts through the Review Queue. */
export const QUESTION_OPERATION_IDS = Object.freeze(Object.keys(ANSWER_LABELS).flatMap((id) => [id, undoOf(id)]).filter(Boolean));
