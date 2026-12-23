/** QuestionActions — a Brain question's buttons in their one order, first highlighted (questionAnswers.js), for every place that shows a question. Answers go through the Review Queue and offer Undo. */

import { useState } from 'react';
import { answersOf, questionButtons, undoOf } from '../../../../server/lib/brain/questionAnswers.js';
import { Link } from '../../lib/router/index.js';
import { resolveReviewQueueItem, triageReviewQueueItem } from '../../services/apiReview.js';
import DevelopAsMenu from '../threads/DevelopAsMenu';
import { showBoardUndoToast } from '../ui/BoardUndoToast';

// A question put off for less time than it takes the other open ones to have their turn would come back as a nag.
const NOT_NOW_MS = 28 * 86_400_000;
const BUTTON = 'port-btn min-h-[44px] px-2 py-1 text-xs pointer-fine:min-h-0';

const SAVED = {
  link: 'Linked',
  'not-this': 'Got it. That project won’t be suggested for this idea again.',
  keep: 'Kept with your active projects',
  someday: 'Moved to Someday',
  done: 'Marked done',
  drop: 'Dropped. Your note is kept.',
};

const itemId = (questionId) => `brain-question:${questionId}`;
const succeeded = (request) => request.then(() => true, () => false);

/**
 * `answersOnly` leaves out opening the record and "Not now", for a record that is already on the page; `plain`
 * highlights nothing, for a list; `about` names the record in each accessible name where several share a page.
 * `onLeave` closes the popover the buttons are in; `onOpen` replaces following `link`; `save(operation)` and
 * `putOff(snoozedUntil)` replace the writes for a caller that also moves its own row (both resolve a boolean).
 */
export default function QuestionActions({
  questionId, link, answersOnly = false, plain = false, about = '', disabled = false, onLeave, onOpen, onSettled, onUndone,
  save = (operation) => succeeded(resolveReviewQueueItem(itemId(questionId), { operation })),
  putOff = (snoozedUntil) => succeeded(triageReviewQueueItem(itemId(questionId), { operation: 'snooze', snoozedUntil })),
}) {
  const [busy, setBusy] = useState(false);
  const [kind, ...ref] = questionId.split(':');
  const labels = new Map(answersOf(kind).map(({ id, label }) => [id, label]));
  const buttons = questionButtons(kind).filter((id) => !answersOnly || labels.has(id));

  const run = async (send) => {
    if (busy) return false;
    setBusy(true);
    const done = await send();
    setBusy(false);
    if (done) onSettled?.(questionId);
    return done;
  };
  const answer = async (id) => {
    if (!await run(() => save(id))) return;
    showBoardUndoToast(SAVED[id], async () => {
      const undone = await succeeded(resolveReviewQueueItem(itemId(questionId), { operation: undoOf(id) }));
      if (undone) onUndone?.(questionId);
      return undone;
    }, undoOf(id) !== null);
  };

  return buttons.map((id, index) => {
    const className = `${BUTTON} ${index === 0 && !plain ? 'port-btn-tint' : 'port-btn-secondary'}`;
    const button = (label, onClick) => (
      <button key={id} type="button" disabled={busy || disabled} onClick={onClick} className={className} aria-label={about ? `${label}: ${about}` : undefined}>{label}</button>
    );
    if (id === 'not-now') return button('Not now', () => run(() => putOff(new Date(Date.now() + NOT_NOW_MS).toISOString())));
    if (id === 'open') return onOpen ? button(link.label, onOpen) : <Link key={id} to={link.to} onClick={onLeave} className={className}>{link.label}</Link>;
    if (id === 'develop') {
      // A popover closes before a menu opened from it can be used, so there the choice is made on the Question page.
      return onLeave
        ? <Link key={id} to="/brain/question" onClick={onLeave} className={className}>Develop as…</Link>
        : <DevelopAsMenu key={id} source={{ kind: ref[0], id: ref[1] }} showLabel triggerClassName={className} />;
    }
    return button(labels.get(id), () => answer(id));
  });
}
