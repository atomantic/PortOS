/** The research report attached to an Ask conversation: load status, provider compatibility, and recovery actions. */
import { useCallback, useEffect } from 'react';
import { Link } from '../lib/router/index.js';
import { AlertTriangle, FileText } from '../components/icons';
import { RESEARCH_EVENTS } from '../components/brain/research/researchStatus.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { getResearchReport } from '../services/apiResearch.js';

export default function AskReport({
  reportId,
  toolFreeOneShot = null,
  checkingCapability = false,
  onStatusChange,
  onChangeModel,
  onRemove,
  onStartNew,
  disableStartNew = false,
}) {
  const read = useCallback(({ signal }) => getResearchReport(reportId, { signal, silent: true }), [reportId]);
  const { data: report, error, loading, refetch } = useSocketResource(read, {
    events: RESEARCH_EVENTS, resourceKey: reportId, matchesEvent: (payload) => payload?.id === reportId,
  });

  const status = error
    ? (error.status === 404 ? 'missing' : 'error')
    : (!loading && report ? 'ready' : 'loading');

  useEffect(() => {
    onStatusChange?.(status, reportId);
  }, [onStatusChange, reportId, status]);

  const toolEnabledWarning = status === 'ready' && toolFreeOneShot === false;
  const isErrorState = status === 'error' || status === 'missing';

  let name = 'Loading…';
  if (status === 'missing') name = 'This report was deleted, so it cannot be sent.';
  else if (status === 'error') name = error?.message || 'Could not load this report.';
  else if (status === 'ready') {
    name = <Link to={`/brain/research/${report.id}`} className="text-port-accent hover:underline">{report.question}</Link>;
  }

  const containerTone = isErrorState
    ? 'border-port-error/30 bg-port-error/5'
    : toolEnabledWarning
      ? 'border-port-warning/40 bg-port-warning/5'
      : 'border-port-border bg-port-bg/40';

  return (
    <div
      role="group"
      aria-label="Attached research report"
      className={`mb-2 flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm text-port-text ${containerTone}`}
    >
      {isErrorState ? (
        <AlertTriangle size={14} aria-hidden="true" className="shrink-0 text-port-error" />
      ) : toolEnabledWarning ? (
        <AlertTriangle size={14} aria-hidden="true" className="shrink-0 text-port-warning" />
      ) : (
        <FileText size={14} aria-hidden="true" className="shrink-0 text-port-accent" />
      )}
      <span className="line-clamp-2 min-w-0 flex-1 basis-48 break-words">{name}</span>
      {status === 'error' && (
        <button type="button" onClick={refetch} className="port-btn port-btn-tint min-h-[44px]">
          Retry
        </button>
      )}
      {toolEnabledWarning && onChangeModel && (
        <button type="button" onClick={onChangeModel} className="port-btn port-btn-tint min-h-[44px]">
          Change model
        </button>
      )}
      {status === 'missing' && !onRemove && onStartNew && (
        <button
          type="button"
          onClick={onStartNew}
          disabled={disableStartNew}
          className="port-btn port-btn-secondary min-h-[44px]"
        >
          Start new conversation
        </button>
      )}
      {onRemove && (
        <button type="button" onClick={onRemove} className="port-btn port-btn-secondary min-h-[44px]">
          Remove report
        </button>
      )}
      {status === 'ready' && toolFreeOneShot === true && (
        <p className="w-full text-xs text-port-text-muted">
          Each question sends this whole report to the model, marked as text from the web.
        </p>
      )}
      {status === 'ready' && toolFreeOneShot === null && (
        <p className="w-full text-xs text-port-text-muted">
          {checkingCapability
            ? 'Checking whether this provider can receive the attached report… Report inclusion is not yet confirmed.'
            : 'Could not confirm whether this provider will receive the attached report. Tool-enabled providers exclude attached reports.'}
        </p>
      )}
      {toolEnabledWarning && (
        <p className="w-full text-xs text-port-warning">
          This provider has tools enabled, so this report will not be sent with your question. Choose an API or tool-free provider to include it.
        </p>
      )}
    </div>
  );
}
