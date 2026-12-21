/**
 * ThreadNextStepLine — a project's next step from its open Brain thread: the "Next: ..." line and its due
 * date, overdue flagged. `link={false}` renders plain text for a row whose own name is already a link.
 */

import { Link } from '../../lib/router/index.js';
import { isThreadOverdue } from '../../lib/brainThreads.js';
import { creativeNextStepText } from '../../lib/creativeProjectPhase.js';
import { formatDateShort } from '../../lib/formatters';

export default function ThreadNextStepLine({ thread, link = true, className = '' }) {
  const overdue = isThreadOverdue(thread);
  const body = (
    <>
      <span className="text-gray-500">Next: </span>
      <span className="text-gray-300">{creativeNextStepText(thread)}</span>
      {thread.dueAt && (
        <span className={`ml-1.5 ${overdue ? 'text-port-error' : 'text-gray-500'}`}>
          {overdue ? 'overdue ' : 'due '}{formatDateShort(thread.dueAt)}
        </span>
      )}
    </>
  );
  if (!link) return <span className={`block min-w-0 text-xs text-gray-400 ${className}`} title={thread.title}>{body}</span>;
  return (
    <Link to={`/brain/threads?thread=${encodeURIComponent(thread.id)}`} className={`block min-w-0 text-xs text-gray-400 hover:text-gray-200 ${className}`} title={thread.title}>
      {body}
    </Link>
  );
}
