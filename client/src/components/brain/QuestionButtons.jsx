/** QuestionButtons — the one-click answers of a Brain question, written through the Review Queue; `onAnswered` fires once one is saved. */

import { useState } from 'react';
import toast from '../ui/Toast';
import { resolveReviewQueueItem } from '../../services/apiReview.js';

const SAVED = {
  link: 'Linked',
  'not-this': 'Got it. That project won’t be suggested for this idea again.',
  keep: 'Kept with your active projects',
  someday: 'Moved to Someday',
  done: 'Marked done',
  drop: 'Dropped. Your note is kept.',
};

export const QUESTION_BUTTON = 'port-btn min-h-[44px] px-2 py-1 text-xs pointer-fine:min-h-0';

/** `about` names the record in each button's accessible name where several questions share a page. */
export default function QuestionButtons({ questionId, answers, about = '', tone = 'port-btn-tint', onAnswered }) {
  const [busy, setBusy] = useState(false);

  const answer = async (operation) => {
    if (busy) return;
    setBusy(true);
    const saved = await resolveReviewQueueItem(`brain-question:${questionId}`, { operation }).catch(() => null);
    setBusy(false);
    if (!saved) return;
    toast.success(SAVED[operation]);
    onAnswered(questionId);
  };

  return answers.map(({ id, label }) => (
    <button key={id} type="button" disabled={busy} onClick={() => answer(id)} className={`${QUESTION_BUTTON} ${tone}`}
      aria-label={about ? `${label}: ${about}` : undefined}>{label}</button>
  ));
}
