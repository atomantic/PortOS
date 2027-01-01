import { useEffect, useRef } from 'react';
import { Link } from '../../../lib/router/index.js';
import { questionTakesFocus } from '../../../lib/keyboardControl.js';
import BrailleSpinner from '../../BrailleSpinner';
import { formatContextTokens, formatDurationMs, timeAgo, throughputLabel } from '../../../lib/formatters';
import { entryKey, PERFORMANCE_PATH } from './assessmentDetails';
import { StalePill, VerdictPill } from './AssessmentBadges';

// On phones the panel sits above the list, where the tap that opened it can
// see it; on wide screens it is a sticky side column.
const PANEL = 'order-first xl:order-none xl:sticky xl:top-2 bg-port-card border border-port-accent/60 rounded-lg p-3';

export default function SelectedEvidence({ entry, report, runtimeLabelFor, loading, selected, search, evidenceFocus }) {
  const heading = useRef(null);
  // No dependency list: the request is a ref, and the heading can arrive a render later than the route.
  useEffect(() => {
    if (!heading.current || !entry || evidenceFocus?.current.opened !== entryKey(entry)) return;
    evidenceFocus.current.opened = null;
    heading.current.focus();
  });
  // Nothing selected: the column stays out of the way so the ranked list gets
  // the full width. Each row's evidence button opens this panel.
  if (!selected) return null;

  if (loading) {
    return (
      <aside className={PANEL} aria-label="Selected evidence">
        <BrailleSpinner text="Loading selected evidence" />
      </aside>
    );
  }

  if (!entry) {
    return (
      <aside className={`${PANEL} space-y-2`} role="alert" aria-label="Selected evidence">
        <h3 className="text-xs font-medium text-gray-300">Selected evidence unavailable</h3>
        <p className="text-[11px] text-gray-500">
          This measurement is stale, deleted, or no longer installed. Nothing will run from this link.
        </p>
        <Link className="text-xs text-port-accent hover:underline" to={{ pathname: `${PERFORMANCE_PATH}/results`, search }}>
          Return to Results
        </Link>
      </aside>
    );
  }

  const performance = entry.performance || {};
  const tableRow = report?.throughputReport?.rows?.find((row) => entryKey(row) === entryKey(entry));
  const measuredContexts = entry.samples?.map((sample) => sample.contextTokens).filter(Number.isFinite);
  const contextBasis = measuredContexts?.length
    ? measuredContexts.map(formatContextTokens).join(', ')
    : (report?.defaultContextTokens || []).map(formatContextTokens).join(', ');
  const freshness = entry.staleness?.comparable === false
    ? 'Unknown'
    : entry.staleness?.stale
      ? 'Stale'
      : 'Current';
  const timingBasis = tableRow?.timingSource === 'runtime'
    ? 'Runtime-reported timing'
    : tableRow?.timingSource === 'stream-window'
      ? 'Observed stream window'
      : tableRow?.timingSource === 'wall-clock'
        ? 'End-to-end wall clock'
        : 'Timing basis unavailable';

  return (
    <aside className={`${PANEL} space-y-3`} aria-label="Selected evidence">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 ref={heading} tabIndex={-1} className="text-xs font-medium text-gray-300">Selected evidence</h3>
          <p className="text-sm text-white font-mono break-all mt-1">{entry.modelId}</p>
          <p className="text-[11px] text-gray-500">{runtimeLabelFor(entry.backend)}</p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <VerdictPill verdict={entry.verdict} />
          <StalePill staleness={entry.staleness} />
        </div>
      </div>

      {entry.reason && <p className="text-[11px] text-port-warning">{entry.reason}</p>}
      {entry.explanation && <p className="text-xs text-gray-300">{entry.explanation}</p>}

      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-[11px]">
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">Launch tuning</dt><dd className="text-white">{entry.tuningLabel || 'backend defaults'}</dd></div>
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">Freshness</dt><dd className={freshness === 'Stale' ? 'text-port-warning' : 'text-white'}>{freshness}</dd></div>
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">Measured</dt><dd className="text-white">{timeAgo(entry.assessedAt, 'unknown')}</dd></div>
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">Timing basis</dt><dd className="text-white">{timingBasis}</dd></div>
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">Context samples</dt><dd className="text-white">{contextBasis || 'not measured'}</dd></div>
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">Max context</dt><dd className="text-white">{Number.isFinite(performance.maxWorkingContextTokens) ? `${formatContextTokens(performance.maxWorkingContextTokens)} tokens` : 'not measured'}</dd></div>
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">Throughput</dt><dd className="text-white">{throughputLabel(performance) || 'not measured'}</dd></div>
        <div><dt className="text-[10px] uppercase tracking-wide text-gray-500">First token</dt><dd className="text-white">{Number.isFinite(performance.meanTtftMs) ? formatDurationMs(performance.meanTtftMs) : 'not measured'}</dd></div>
      </dl>

      <Link
        className="inline-flex items-center px-2 py-1 text-xs rounded border border-port-border text-gray-300 hover:border-port-accent hover:text-white transition-colors pointer-coarse:min-h-11"
        to={{ pathname: `${PERFORMANCE_PATH}/results`, search }}
        onClick={() => { if (evidenceFocus && questionTakesFocus()) evidenceFocus.current.closed = entryKey(entry); }}
      >
        Close
      </Link>
    </aside>
  );
}
