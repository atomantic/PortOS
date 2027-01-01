/** What changed since an earlier complete version: sources by address, and the text line by line. No model is used. */
import { useCallback, useId, useState } from 'react';
import { compareSources } from '../../../../../server/lib/brain/researchChanges.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { formatDateTime, plural } from '../../../lib/formatters';
import { isHttpUrl } from '../../../lib/urlNormalize.js';
import { getResearchReport } from '../../../services/apiResearch.js';
import HunkDiff from '../../ui/HunkDiff.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';

const NO_EVENTS = [];

function SourceList({ heading, sources }) {
  return (
    <div className="min-w-0 flex-1 basis-64">
      <h4 className="text-sm font-medium text-port-text">{heading}</h4>
      {sources.length === 0 ? <p className="text-sm text-port-text-muted">None</p> : (
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {sources.map(({ url, title }) => (
            <li key={url} className="break-words">
              {isHttpUrl(url)
                ? <a href={url} target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline">{title}</a>
                : title}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Comparison({ earlierId, report }) {
  const read = useCallback(({ signal }) => getResearchReport(earlierId, { signal, silent: true }), [earlierId]);
  // The text and addresses of a complete version do not change, so there is nothing to follow.
  const { data: earlier, error, refetch } = useSocketResource(read, { events: NO_EVENTS, resourceKey: earlierId });
  if (error) return <ListLoadError what="the earlier version" error={error} onRetry={refetch} />;
  if (!earlier) return <StackedCardsSkeleton label="Loading the earlier version" cards={1} />;
  const { added, removed } = compareSources(earlier.sources, report.sources);
  return (
    <>
      <div className="flex flex-wrap gap-4">
        <SourceList heading={`Added: ${plural(added.length, 'source')}`} sources={added} />
        <SourceList heading={`Removed: ${plural(removed.length, 'source')}`} sources={removed} />
      </div>
      <div className="overflow-hidden rounded border border-port-border">
        <HunkDiff oldText={earlier.body} newText={report.body} oldLabel={formatDateTime(earlier.createdAt)} newLabel={formatDateTime(report.createdAt)} emptyLabel="The text is the same." />
      </div>
    </>
  );
}

export default function ResearchChanges({ report }) {
  const id = useId();
  const [picked, setPicked] = useState(null);
  const place = report.versions.findIndex((version) => version.id === report.id);
  const earlier = report.versions.slice(place + 1).filter((version) => version.status === 'complete');
  if (report.status !== 'complete' || earlier.length === 0) return null;
  const earlierId = (earlier.find((version) => version.id === picked) ?? earlier[0]).id;
  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${id}-heading`} className="text-base font-semibold text-port-text">What changed</h3>
        <label htmlFor={`${id}-earlier`} className="text-sm text-port-text-muted">since</label>
        <select id={`${id}-earlier`} value={earlierId} onChange={(event) => setPicked(event.target.value)}
          className="min-h-[36px] max-w-full rounded-lg border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text pointer-coarse:min-h-11">
          {earlier.map((version) => <option key={version.id} value={version.id}>{formatDateTime(version.createdAt)}</option>)}
        </select>
      </div>
      <Comparison key={earlierId} earlierId={earlierId} report={report} />
    </section>
  );
}
