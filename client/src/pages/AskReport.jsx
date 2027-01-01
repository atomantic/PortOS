/** The research report attached to an Ask conversation: what it is, and how to take it off before the first question. */
import { useCallback } from 'react';
import { Link } from '../lib/router/index.js';
import { FileText } from '../components/icons';
import { RESEARCH_EVENTS } from '../components/brain/research/researchStatus.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { getResearchReport } from '../services/apiResearch.js';

export default function AskReport({ reportId, onRemove }) {
  const read = useCallback(({ signal }) => getResearchReport(reportId, { signal, silent: true }), [reportId]);
  const { data: report, error } = useSocketResource(read, {
    events: RESEARCH_EVENTS, resourceKey: reportId, matchesEvent: (payload) => payload?.id === reportId,
  });
  let name = 'Loading…';
  if (error) name = error.status === 404 ? 'This report was deleted, so it cannot be sent.' : error.message;
  else if (report) name = <Link to={`/brain/research/${report.id}`} className="text-port-accent hover:underline">{report.question}</Link>;
  return (
    <div role="group" aria-label="Attached research report" className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-port-border bg-port-bg/40 px-3 py-2 text-sm text-port-text">
      <FileText size={14} aria-hidden="true" className="shrink-0 text-port-accent" />
      <span className="line-clamp-2 min-w-0 flex-1 basis-48 break-words">{name}</span>
      {onRemove && <button type="button" onClick={onRemove} className="port-btn port-btn-secondary min-h-[44px]">Remove report</button>}
      <p className="w-full text-xs text-port-text-muted">Each question sends this whole report to the model, marked as text from the web.</p>
    </div>
  );
}
