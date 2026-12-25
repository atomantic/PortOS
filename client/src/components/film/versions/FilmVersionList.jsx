// The Project popover's version switcher (#25769): each version's name, date, length and what changed from its parent.
import { useState } from 'react';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { listFilmVersions } from '../../../services/apiWritersRoom';
import { formatDateTime, formatDurationSec } from '../../../lib/formatters.js';
import { changeSummary } from './filmVersionText.js';

const EVENTS = ['writers-room:work-changed'];

// Mounted only while the list is open, so the summaries are read when they are looked at.
function Versions({ workId, drafts, activeId, onPick }) {
  const { data, error } = useSocketResource(
    ({ signal }) => listFilmVersions(workId, { signal, silent: true }),
    { events: EVENTS, resourceKey: workId, matchesEvent: (event) => event?.workId === workId },
  );
  const summaries = new Map((data?.versions ?? []).map((row) => [row.id, row]));
  return (
    <>
      {!data && <p role="status" className="text-port-text-muted">{error ? `Change summaries unavailable: ${error.message}` : 'Comparing versions…'}</p>}
      <ul aria-label="Versions" className="max-h-64 space-y-1 overflow-y-auto">
        {[...drafts].reverse().map((item) => {
          const row = summaries.get(item.id);
          const detail = [
            item.createdAt && formatDateTime(item.createdAt),
            row?.runtimeSec != null && formatDurationSec(row.runtimeSec),
            row && changeSummary(row),
          ].filter(Boolean).join(' · ');
          return (
            <li key={item.id}>
              <button type="button" aria-current={item.id === activeId || undefined}
                className={`w-full rounded border px-2 py-1 text-left pointer-coarse:min-h-11 ${item.id === activeId ? 'border-port-accent' : 'border-port-border'}`}
                onClick={() => onPick(item.id)}>
                <span className="block break-words font-medium">{item.label}</span>
                <span className="block text-port-text-muted">{detail}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export default function FilmVersionList({ workId, drafts, activeId, disabled, onPick }) {
  const [open, setOpen] = useState(false);
  const active = drafts.find((item) => item.id === activeId);
  return (
    <div className="min-w-0 max-w-full space-y-1 text-xs">
      {/* A long version name ends in an ellipsis instead of widening the Project menu; the title keeps the full name. */}
      <button type="button" className="port-studio-btn max-w-full text-left" title={`Active version: ${active?.label ?? ''}`} aria-expanded={open} disabled={disabled} onClick={() => setOpen((value) => !value)}>
        <span className="min-w-0 truncate">Active version: {active?.label}</span>
      </button>
      {open && !disabled && <Versions workId={workId} drafts={drafts} activeId={activeId}
        onPick={(id) => { setOpen(false); if (id !== activeId) onPick(id); }} />}
    </div>
  );
}
