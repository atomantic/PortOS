/**
 * One research question and its report. The text was written from untrusted web pages, so it renders
 * inertly: no HTML, no images, and links only to http and https addresses.
 */
import { useCallback, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { CITATION_RE, citedNumbers } from '../../../../../server/lib/brain/researchCitations.js';
import { RESEARCH_DEPTHS } from '../../../../../server/lib/brain/researchSpec.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { formatDateTime } from '../../../lib/formatters';
import { cancelResearch, checkResearchSources, deleteResearchReport, getResearchReport } from '../../../services/apiResearch.js';
import { runPath } from '../../cos/crossLinks.js';
import MarkdownOutput from '../../cos/MarkdownOutput.jsx';
import SentPromptPanel from '../../media/SentPromptPanel.jsx';
import InlineConfirmRow from '../../ui/InlineConfirmRow.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';
import Pill from '../../ui/Pill.jsx';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import ResearchActions from './ResearchActions.jsx';
import ResearchChanges from './ResearchChanges.jsx';
import ResearchSources, { showSource, SourceCheckSummary } from './ResearchSources.jsx';
import { RESEARCH_EVENTS, RESEARCH_STATUS_PILL } from './researchStatus.js';
import ResearchVersions from './ResearchVersions.jsx';

/** Turn `[2]` and `[1, 3]` into buttons that go to those sources, and mark a number with no source. */
const citationLinks = (numbers) => (text) => (
  // The pattern captures, so the odd parts are the citations.
  text.split(CITATION_RE).flatMap((part, index) => (index % 2
    ? part.match(/\d+/g).map((digits) => (numbers.has(Number(digits))
      ? { ref: `[${digits}]`, onClick: () => showSource(Number(digits)) }
      : { ref: `[${digits}: no source]`, className: 'text-port-warning' }))
    : part || []))
);

function CompleteReport({ report, onCheck }) {
  const numbers = new Set(report.sources.map((source) => source.number));
  const dangling = citedNumbers(report.body).filter((number) => !numbers.has(number));
  return (
    <>
      <SourceCheckSummary sources={report.sources} checking={report.checking === true} onCheck={onCheck} />
      {dangling.length > 0 && (
        <p className="text-sm text-port-warning">
          {dangling.length === 1 ? 'Citation' : 'Citations'} {dangling.map((number) => `[${number}]`).join(', ')} {dangling.length === 1 ? 'points' : 'point'} to no source.
        </p>
      )}
      <MarkdownOutput content={report.body} allowImages={false} webLinksOnly linkifyText={citationLinks(numbers)} />
      <ResearchSources sources={report.sources} />
    </>
  );
}

function Body({ report, onCheck }) {
  if (report.status === 'complete') return <CompleteReport report={report} onCheck={onCheck} />;
  if (report.status === 'partial') {
    return (
      <>
        <p className="text-sm text-port-warning">PortOS could not read this answer as a report: {report.problem} Here is what the agent wrote.</p>
        <pre className="whitespace-pre-wrap break-words rounded border border-port-border bg-port-bg p-3 font-sans text-sm text-port-text">{report.rawText}</pre>
      </>
    );
  }
  if (report.status === 'running') {
    return <p role="status" className="text-sm text-port-text-muted">The agent is searching and reading. This can take up to {RESEARCH_DEPTHS[report.depth].minutes} minutes, and you can leave this page.</p>;
  }
  return <p className="text-sm text-port-text">{report.problem ?? 'This run was cancelled.'}</p>;
}

export default function ResearchReport({ reportId, onDeleted, onRefreshed }) {
  const seriesId = useRef(null);
  const read = useCallback(({ signal }) => getResearchReport(reportId, { signal, silent: true }), [reportId]);
  const { data: report, error, refetch, updateData } = useSocketResource(read, {
    events: RESEARCH_EVENTS, resourceKey: reportId, matchesEvent: (payload) => payload?.id === reportId || (seriesId.current !== null && payload?.seriesId === seriesId.current),
  });
  seriesId.current = report?.seriesId ?? null;
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const back = <Link to="/brain/research" className="text-sm text-port-accent hover:underline">All research</Link>;
  if (error?.status === 404 || error?.status === 400) return <div className="space-y-3">{back}<p className="text-sm text-port-text">This report does not exist or was deleted.</p></div>;
  if (!report) return <div className="space-y-3">{back}{error ? <ListLoadError what="this report" error={error} onRetry={refetch} /> : <StackedCardsSkeleton label="Loading report" cards={2} />}</div>;

  const { label, tone } = RESEARCH_STATUS_PILL[report.status];
  const running = report.status === 'running';
  const cancel = async () => {
    setCancelling(true);
    // A failed request shows its own message. The run goes on, so Cancel comes back.
    await cancelResearch(reportId).catch(() => setCancelling(false));
  };
  const checkSources = async () => {
    // The button is off as soon as it is pressed. A failed request shows its own message.
    updateData((current) => ({ ...current, checking: true }));
    await checkResearchSources(reportId).catch(() => null);
    // The check may already have finished, so read the report rather than keep this answer.
    refetch();
  };
  const remove = async (versions) => {
    setConfirming(false);
    const done = await deleteResearchReport(reportId, { versions }).catch(() => null);
    if (done) onDeleted();
  };
  const versionCount = report.versions.length;

  return (
    <article className="max-w-3xl space-y-4">
      {back}
      <header className="space-y-2">
        <h2 className="whitespace-pre-wrap break-words text-lg font-semibold text-port-text">{report.question}</h2>
        <div className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
          <Pill tone={tone}>{label}</Pill>
          <span className="break-words">
            {[formatDateTime(report.createdAt), RESEARCH_DEPTHS[report.depth].label, report.providerId, report.model, report.effort && `${report.effort} effort`].filter(Boolean).join(', ')}
          </span>
          {report.runId && <Link to={runPath(report.runId)} className="text-port-accent hover:underline">Run record</Link>}
        </div>
      </header>
      {error && <ListLoadError what="the latest state" error={error} onRetry={refetch} />}
      <ResearchActions report={report} onRefreshed={onRefreshed} onSaved={(patch) => updateData((current) => ({ ...current, ...patch }), { reconcilePending: true })} />
      <Body report={report} onCheck={checkSources} />
      <ResearchChanges report={report} />
      <ResearchVersions report={report} />
      <div className="text-xs">
        <SentPromptPanel prompt={report.question} sentPrompt={report.sentPrompt} additions={report.promptAdditions} />
      </div>
      {running
        ? <button type="button" className="port-btn port-btn-secondary" disabled={cancelling} onClick={cancel}>{cancelling ? 'Cancelling…' : 'Cancel research'}</button>
        : confirming
          ? (
            <InlineConfirmRow
              question={versionCount > 1 ? 'Delete this version, or the whole report?' : 'Delete this report?'}
              description={report.schedule ? 'Its schedule is removed with the last version.' : undefined}
              confirmText={versionCount > 1 ? 'Delete this version' : 'Delete'}
              alternateAction={versionCount > 1 && (
                <button type="button" className="port-btn port-btn-danger" onClick={() => remove('all')}>Delete all {versionCount} versions</button>
              )}
              onConfirm={() => remove('one')} onCancel={() => setConfirming(false)}
            />
          )
          : <button type="button" className="port-btn port-btn-danger" onClick={() => setConfirming(true)}>Delete report</button>}
    </article>
  );
}
