/** StartFromIdea — one collapsed "Start from an idea" row that opens to today's three open ideas and a search over all of them (#25755). Absent when no idea is open. */

import { useCallback, useState } from 'react';
import { Lightbulb } from '../icons';
import CollapsibleSection from '../ui/CollapsibleSection';
import ListLoadError from '../ui/ListLoadError';
import SearchField from '../ui/SearchField';
import useCancelableDebounce from '../../hooks/useCancelableDebounce';
import useListResource from '../../hooks/useListResource';
import { timeAgo } from '../../lib/formatters.js';
import { getIdeaSuggestions } from '../../services/apiBrainIdeas.js';

const SEARCH_LIMIT = 8;
const loadIdeas = (query) => getIdeaSuggestions(query, { silent: true }).then(({ ideas }) => ideas);
const loadToday = () => loadIdeas({});

/** `onPick(idea)` gets `{ source, title, text }`; `picked` names the chosen idea on the closed row; `busy` blocks a second pick while the first is saved. */
export default function StartFromIdea({ onPick, picked = '', busy = false, className = '' }) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const [query, setQuery] = useState('');
  const [schedule] = useCancelableDebounce();
  const today = useListResource(loadToday);
  const search = useListResource(useCallback(() => loadIdeas({ q: query, limit: SEARCH_LIMIT }), [query]), { enabled: !!query });
  if (today.state === 'loading' || (today.state === 'ready' && !today.items.length)) return null;

  const shown = query ? search : today;
  const pick = (idea) => { setOpen(false); onPick(idea); };
  return (
    <CollapsibleSection id="start-from-idea" size="bar" icon={Lightbulb} label="Start from an idea" summary={picked} open={open} onOpenChange={setOpen}
      className={`rounded-lg border border-port-border bg-port-card ${className}`.trim()} buttonClassName="px-3" bodyClassName="space-y-2 px-3 pb-3">
      <SearchField label="Search ideas" placeholder="Search all ideas" value={term}
        onChange={(value) => { setTerm(value); schedule(() => setQuery(value.trim()), value ? 220 : 0); }} />
      {shown.state === 'error' && <ListLoadError what="ideas" error={shown.error} onRetry={shown.retry} />}
      {shown.state === 'ready' && !shown.items.length && <p className="text-xs text-port-text-muted">No open idea matches “{query}”.</p>}
      <ul className="divide-y divide-port-border">
        {shown.items.map((idea) => (
          <li key={`${idea.source.kind}:${idea.source.id}`}>
            <button type="button" disabled={busy} onClick={() => pick(idea)}
              className="block min-h-[44px] w-full rounded px-2 py-2 text-left hover:bg-port-accent/10 disabled:opacity-50">
              <span className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 break-words text-sm font-medium text-port-text">{idea.title}</span>
                <span className="shrink-0 text-xs text-port-text-muted">{idea.source.kind === 'brain.idea' ? 'Brain' : 'Catalog'} · {timeAgo(idea.createdAt)}</span>
              </span>
              {idea.excerpt && <span className="mt-0.5 line-clamp-2 text-xs text-port-text-muted">{idea.excerpt}</span>}
            </button>
          </li>
        ))}
      </ul>
    </CollapsibleSection>
  );
}
