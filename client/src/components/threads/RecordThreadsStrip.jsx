/**
 * RecordThreadsStrip — the open and waiting Brain threads that reference one PortOS record, plus the
 * "Add to thread" button, so a project page has a place for its next step and open decisions.
 *
 * Reads once and reconciles on `brain:threads:changed` (no timer). With no id (project not loaded) it
 * makes no request. A *thread* is a tracked topic, never a message thread.
 */

import { Link } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { listThreads } from '../../services/apiBrainThreads.js';
import { isThreadOverdue, threadNextLine } from '../../lib/brainThreads.js';
import { formatDateShort } from '../../lib/formatters';
import AddToThreadButton from './AddToThreadButton';
import DevelopedFromLinks from './DevelopedFromLinks';

const RESOURCE_EVENTS = ['brain:threads:changed'];
const STATUSES = 'open,waiting';

// `developedFrom` adds the "Developed from" line for a record an idea became (#24710).
export default function RecordThreadsStrip({ kind, id, label, className = '', developedFrom = false }) {
  const ready = Boolean(kind && id);
  const { data, error, refetch } = useSocketResource(
    () => listThreads({ status: STATUSES, refKind: kind, refId: String(id) }, { silent: true }),
    { events: RESOURCE_EVENTS, resourceKey: `${kind}:${id}`, enabled: ready },
  );
  const threads = ready && Array.isArray(data?.threads) ? data.threads : [];

  return (
    <div className={`flex flex-wrap items-center gap-2 text-xs ${className}`}>
      {threads.length > 0 && (
        <ul className="flex flex-wrap items-center gap-2" aria-label="Open threads">
          {threads.map((t) => {
            const nextLine = threadNextLine(t);
            return (
              <li key={t.id} className="min-w-0">
                <Link
                  to={`/brain/threads?thread=${encodeURIComponent(t.id)}`}
                  className="flex min-w-0 items-center gap-1.5 rounded border border-port-border bg-port-bg px-2 py-1 text-gray-300 hover:text-white"
                  title={t.title}
                >
                  <span className="truncate max-w-[16rem]">{t.title}</span>
                  {nextLine && <span className="truncate max-w-[16rem] text-gray-500">{nextLine}</span>}
                  {t.dueAt && (
                    <span className={`shrink-0 ${isThreadOverdue(t) ? 'text-port-error' : 'text-gray-500'}`}>{formatDateShort(t.dueAt)}</span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {error && <span role="status" className="text-port-warning">Threads unavailable</span>}
      {developedFrom && ready && <DevelopedFromLinks kind={kind} id={id} />}
      <AddToThreadButton
        kind={kind}
        id={id}
        label={label}
        buttonText="Add to thread"
        size="sm"
        disabled={!ready}
        onAttached={() => refetch()}
      />
    </div>
  );
}
