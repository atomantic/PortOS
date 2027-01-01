/** Saved research questions, one page at a time, with a search over the questions and the report text. */
import { useEffect, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { RESEARCH_DEPTHS } from '../../../../../server/lib/brain/researchSpec.js';
import useCancelableDebounce from '../../../hooks/useCancelableDebounce.js';
import useSearchQuery from '../../../hooks/useSearchQuery.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { formatCount, formatDateTime, plural } from '../../../lib/formatters';
import { listResearchReports } from '../../../services/apiResearch.js';
import ListLoadError from '../../ui/ListLoadError.jsx';
import Pill from '../../ui/Pill.jsx';
import SearchField from '../../ui/SearchField.jsx';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { RESEARCH_EVENTS, RESEARCH_STATUS_PILL } from './researchStatus.js';

const PAGE_SIZE = 20;
const SEARCH_DELAY_MS = 250;

export default function ResearchList() {
  const [query, setQuery] = useSearchQuery();
  const [view, setView] = useState({ q: query, offset: 0 });
  const [schedule, cancel] = useCancelableDebounce();
  useEffect(() => {
    schedule(() => setView((current) => (current.q === query ? current : { q: query, offset: 0 })), SEARCH_DELAY_MS);
    return cancel;
  }, [query, schedule, cancel]);

  const { q, offset } = view;
  const { data, loading, error, refetch } = useSocketResource(
    ({ signal }) => listResearchReports({ q: q.trim() || undefined, limit: PAGE_SIZE, offset }, { signal, silent: true }),
    { events: RESEARCH_EVENTS, resourceKey: `${offset}:${q}` },
  );
  // Deleting the last report of the last page leaves it empty: step back to one that has rows.
  const pastEnd = data && offset > 0 && data.items.length === 0;
  useEffect(() => {
    if (pastEnd) setView((current) => ({ ...current, offset: Math.max(0, current.offset - PAGE_SIZE) }));
  }, [pastEnd]);

  return (
    <section aria-labelledby="research-reports" className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="research-reports" className="text-lg font-semibold text-port-text">Reports</h2>
        <SearchField label="Search reports" value={query} onChange={setQuery} results={data ? data.total : null} className="sm:max-w-xs" />
      </div>
      {error && <ListLoadError what="research reports" error={error} onRetry={refetch} />}
      {loading && !data && !error && <StackedCardsSkeleton label="Loading research reports" cards={3} />}
      {data && data.total === 0 && (
        <p className="text-sm text-port-text-muted">{q.trim() ? 'No report matches this search.' : 'No questions yet.'}</p>
      )}
      {data?.items.length > 0 && (
        <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
          {data.items.map((report) => {
            const { label, tone } = RESEARCH_STATUS_PILL[report.status];
            return (
              <li key={report.id} className="flex flex-col gap-1 p-3 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <div className="min-w-0">
                  <Link to={`/brain/research/${report.id}`} className="line-clamp-2 break-words text-sm text-port-text hover:text-port-accent hover:underline">{report.question}</Link>
                  <p className="break-words text-xs text-port-text-muted">
                    {formatDateTime(report.createdAt)}, {RESEARCH_DEPTHS[report.depth].label}
                    {report.sourceCount !== null && `, ${plural(report.sourceCount, 'source')}`}
                    {report.versionCount > 1 && `, ${plural(report.versionCount, 'version')}`}
                    {report.cadence && `, refreshed ${report.cadence}`}
                  </p>
                </div>
                <Pill tone={tone} className="self-start">{label}</Pill>
              </li>
            );
          })}
        </ul>
      )}
      {data && data.total > PAGE_SIZE && (
        <nav aria-label="Report pages" className="flex flex-wrap items-center gap-2 text-sm text-port-text-muted">
          <button type="button" className="port-btn port-btn-secondary" disabled={offset === 0}
            onClick={() => setView((current) => ({ ...current, offset: Math.max(0, current.offset - PAGE_SIZE) }))}>Newer</button>
          <span role="status">{formatCount(offset + 1)} to {formatCount(Math.min(offset + PAGE_SIZE, data.total))} of {formatCount(data.total)}</span>
          <button type="button" className="port-btn port-btn-secondary" disabled={offset + PAGE_SIZE >= data.total}
            onClick={() => setView((current) => ({ ...current, offset: current.offset + PAGE_SIZE }))}>Older</button>
        </nav>
      )}
    </section>
  );
}
