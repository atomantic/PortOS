/** BrainQuestionCard — the Brain's one question of the day with its answers, a link to its record, and "Not now" (asks again in a week at the earliest). */

import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { triageReviewQueueItem } from '../../services/apiReview.js';
import DevelopAsMenu from '../threads/DevelopAsMenu';
import QuestionButtons, { QUESTION_BUTTON } from './QuestionButtons';

const NOT_NOW_MS = 7 * 86_400_000;

/** Pass `onLeave` in a popover, to close it when a link is followed. */
export default function BrainQuestionCard({ question, onLeave, onAnswered }) {
  const { id, title, summary, answers, link } = question;
  const [settledId, setSettledId] = useState(null);
  const [busy, setBusy] = useState(false);
  if (settledId === id) return null;

  const settle = () => { setSettledId(id); onAnswered?.(id); };
  const notNow = async () => {
    if (busy) return;
    setBusy(true);
    const saved = await triageReviewQueueItem(`brain-question:${id}`, { operation: 'snooze', snoozedUntil: new Date(Date.now() + NOT_NOW_MS).toISOString() }).catch(() => null);
    setBusy(false);
    if (saved) settle();
  };

  const [kind, ...ref] = id.split(':');
  const isIdea = kind === 'idea';

  return (
    <div role="group" aria-label={title} className="rounded-lg border border-port-border bg-port-bg p-3">
      <p className="text-sm text-port-text break-words">{title}</p>
      {summary && <p className="mt-1 text-xs text-port-text-muted line-clamp-3 break-words">{summary}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        {/* A popover closes before a menu opened from it can be used, so there the choice is made on the Question page. */}
        {isIdea && (onLeave
          ? <Link to="/brain/question" onClick={onLeave} className={`${QUESTION_BUTTON} port-btn-tint`}>Develop as…</Link>
          : <DevelopAsMenu source={{ kind: ref[0], id: ref[1] }} showLabel triggerClassName={`${QUESTION_BUTTON} port-btn-tint`} />)}
        <QuestionButtons questionId={id} answers={answers} onAnswered={settle} tone={isIdea ? 'port-btn-secondary' : undefined} />
        <Link to={link.to} onClick={onLeave} className={`${QUESTION_BUTTON} ${isIdea || answers.length ? 'port-btn-secondary' : 'port-btn-tint'}`}>{link.label}</Link>
        <button type="button" disabled={busy} onClick={notNow} className={`${QUESTION_BUTTON} port-btn-secondary`}>Not now</button>
      </div>
    </div>
  );
}
