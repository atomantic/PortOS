/** BrainQuestionCard — the Brain's one question of the day with its buttons, for the bell, the dashboard and the Question page. */

import { useState } from 'react';
import QuestionActions from './QuestionActions';

/** Pass `onLeave` in a popover, to close it when a link is followed. */
export default function BrainQuestionCard({ question, onLeave, onAnswered, onUndone }) {
  const { id, title, summary, link } = question;
  const [settledId, setSettledId] = useState(null);
  if (settledId === id) return null;

  return (
    <div role="group" aria-label={title} className="rounded-lg border border-port-border bg-port-bg p-3">
      <p className="text-sm text-port-text break-words">{title}</p>
      {summary && <p className="mt-1 text-xs text-port-text-muted line-clamp-3 break-words">{summary}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <QuestionActions questionId={id} link={link} onLeave={onLeave}
          onSettled={() => { setSettledId(id); onAnswered?.(id); }}
          onUndone={() => { setSettledId(null); onUndone?.(id); }} />
      </div>
    </div>
  );
}
