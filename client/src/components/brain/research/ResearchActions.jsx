/** What to do next with a report: ask about it, research it again, keep this version, or refresh it on a schedule. */
import { useId, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { RESEARCH_CADENCES } from '../../../../../server/lib/brain/researchSpec.js';
import { formatDateTime } from '../../../lib/formatters';
import { pinResearchReport, refreshResearch, setResearchSchedule } from '../../../services/apiResearch.js';

const CADENCE_LABELS = { weekly: 'Weekly', monthly: 'Monthly' };

export default function ResearchActions({ report, onRefreshed, onSaved }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const { schedule, versions } = report;
  const running = versions.find((version) => version.status === 'running');

  // A failed request shows its own message.
  const act = async (work, done) => {
    setBusy(true);
    const result = await work().catch(() => null);
    setBusy(false);
    if (result) done(result);
  };
  const pin = () => act(() => pinResearchReport(report.id, !report.pinned), ({ pinned }) => onSaved({
    pinned, versions: versions.map((version) => (version.id === report.id ? { ...version, pinned } : version)),
  }));

  return (
    <section aria-label="Report actions" className="space-y-3 rounded border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        {(report.status === 'complete' || report.status === 'partial') && (
          <Link to={`/ask?report=${encodeURIComponent(report.id)}`} className="port-btn port-btn-primary">Ask about this</Link>
        )}
        <button type="button" className="port-btn port-btn-secondary" disabled={busy || Boolean(running)} onClick={() => act(() => refreshResearch(report.id), onRefreshed)}>Research again</button>
        {report.status !== 'running' && (
          <button type="button" aria-pressed={report.pinned} className="port-btn port-btn-secondary" disabled={busy}
            onClick={pin}>{report.pinned ? 'Unpin this version' : 'Pin this version'}</button>
        )}
        {running && running.id !== report.id && (
          <Link to={`/brain/research/${running.id}`} className="text-sm text-port-accent hover:underline">A new version is being researched</Link>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm text-port-text">
        <label htmlFor={`${id}-schedule`}>Research again automatically</label>
        <select id={`${id}-schedule`} value={schedule?.cadence ?? ''} disabled={busy} aria-describedby={`${id}-note`}
          onChange={(event) => act(() => setResearchSchedule(report.id, event.target.value || null), onSaved)}
          className="min-h-[36px] rounded-lg border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text pointer-coarse:min-h-11">
          <option value="">Never</option>
          {RESEARCH_CADENCES.map((cadence) => <option key={cadence} value={cadence}>{CADENCE_LABELS[cadence]}</option>)}
        </select>
      </div>
      <p id={`${id}-note`} className="break-words text-xs text-port-text-muted">
        Runs on {[report.providerId, report.model, report.effort && `${report.effort} effort`].filter(Boolean).join(', ')}.
        {schedule && (schedule.nextRunAt ? ` Next run: ${formatDateTime(schedule.nextRunAt)}.` : ' The next run could not be planned. Choose the schedule again.')}
      </p>
      {schedule?.skippedAt && (
        <p className="break-words text-xs text-port-warning">The run on {formatDateTime(schedule.skippedAt)} was skipped: {schedule.skipReason}</p>
      )}
    </section>
  );
}
