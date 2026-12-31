import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { formatDateTime } from '../../lib/formatters.js';
import Pill from '../ui/Pill';
import { EVALUATION_POLICIES } from './stitchEvaluationPolicy.js';

// Choice and delivery are separate: a selected assessment is not evidence of
// a Start, and a held Start does not make the evaluator's choice an alternative.
function choiceOf(decision) {
  if (['default', 'alternative', 'skip', 'held', 'invalid'].includes(decision.selection)) return decision.selection;
  if (decision.assessmentId === null) return 'skip';
  if (decision.chosenRank === 1) return 'default';
  if (Number.isInteger(decision.chosenRank) && decision.chosenRank > 1) return 'alternative';
  return 'unclassified';
}
const choiceLabels = {
  default: 'Default', alternative: 'Alternative', skip: 'Skipped', held: 'Held', invalid: 'Invalid', unclassified: 'Rank unverified',
};
const deliveryLabels = {
  started: 'Start confirmed', 'dry-run': 'Dry-run verified', selected: 'Not dispatched', skipped: 'No Start requested',
  held: 'Start held', uncertain: 'Start uncertain', invalid: 'Invalid decision',
};
const reportOutcomeLabels = {
  completed: 'Completed', 'dry-run': 'Dry run', held: 'Held', error: 'Error',
  invalid: 'Invalid', running: 'Running', uncertain: 'Uncertain',
};
const reportOutcomeLabel = outcome => reportOutcomeLabels[outcome] ?? outcome ?? 'Unknown';
const rankLabel = rank => Number.isInteger(rank) && rank >= 1 && rank <= 26 ? String.fromCharCode(64 + rank) : null;

function DecisionList({ decisions }) {
  return <ul className="divide-y divide-port-border">
    {decisions.map(decision => {
      const choice = choiceOf(decision);
      const rank = rankLabel(decision.chosenRank);
      const name = decision.insightTitle ?? decision.insightId;
      return <li key={`${decision.workspaceId}:${decision.insightId}`} className="py-3 space-y-1 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Pill tone={choice === 'alternative' ? 'accent' : ['held', 'invalid'].includes(choice) ? 'warning' : 'muted'}>{choiceLabels[choice]}</Pill>
          <Pill tone={decision.outcome === 'started' ? 'success' : ['held', 'uncertain', 'invalid'].includes(decision.outcome) ? 'warning' : 'muted'}>{deliveryLabels[decision.outcome] ?? 'Delivery unverified'}</Pill>
          {decision.chosenRisk && <Pill tone={decision.chosenRisk === 'HIGH' ? 'warning' : 'muted'}>{decision.chosenRisk.toLowerCase()} engineering risk chosen</Pill>}
          {decision.loopName && <span className="text-xs text-port-text-muted break-words">{decision.loopName}</span>}
        </div>
        <p className="text-sm font-medium text-port-text break-words">{name}</p>
        {decision.recommendedTitle && <p className="text-sm text-port-text-muted break-words">Recommended A: {decision.recommendedTitle}{decision.recommendedRisk ? ` (${decision.recommendedRisk.toLowerCase()} engineering risk)` : ''}</p>}
        {decision.assessmentId !== null && <p className="text-sm text-port-text break-words">Chosen{rank ? ` ${rank}` : ''}: {decision.solutionTitle ?? decision.assessmentId}</p>}
        {decision.rationale && <p className="text-xs text-port-text-muted break-words">Reason: {decision.rationale}</p>}
        {decision.deliveryReason && <p className="text-xs text-port-text-muted break-words">Delivery: {decision.deliveryReason}</p>}
        <details className="text-xs text-port-text-muted">
          <summary className="cursor-pointer hover:text-port-text">Technical details</summary>
          <p className="mt-1 break-words">Workspace {decision.workspaceId}{decision.loopId && ` · Loop ${decision.loopId}`} · Insight {decision.insightId}</p>
        </details>
      </li>;
    })}
  </ul>;
}

export default function StitchEvaluationReport({ config, appId }) {
  const id = useId();
  const [showAll, setShowAll] = useState(false);
  const [reportId, setReportId] = useState('');
  const latest = config?.lastResult;
  if (!latest) return null;
  const reports = (config.reports ?? []).filter(report => report.at !== latest.at || report.outcome !== latest.outcome || report.message !== latest.message)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const selected = reports.find(report => report.id === reportId);
  const result = selected ?? latest;
  const decisions = selected?.decisions ?? config.lastDecisions ?? [];
  const counts = { default: 0, alternative: 0, skip: 0, held: 0, invalid: 0, unclassified: 0 };
  for (const decision of decisions) counts[choiceOf(decision)]++;
  const confirmed = decisions.filter(decision => decision.outcome === 'started').length;
  const dryVerified = decisions.filter(decision => decision.outcome === 'dry-run').length;
  const notDispatched = decisions.filter(decision => decision.outcome === 'selected').length;
  const held = decisions.filter(decision => ['held', 'uncertain', 'invalid'].includes(decision.outcome)).length;
  const exceptions = decisions.filter(decision => choiceOf(decision) !== 'default' || ['held', 'uncertain', 'invalid'].includes(decision.outcome));
  return <section className="border-t border-port-border pt-3 space-y-2 min-w-0" aria-label="Stitch evaluation report">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-medium text-sm text-port-text">{selected ? 'Previous evaluation' : 'Last evaluation'}</h4>
      {reports.length > 0 && <label htmlFor={id} className="text-xs text-port-text-muted flex flex-wrap items-center gap-2">
        Evaluation run
        <select id={id} value={selected?.id ?? ''} onChange={event => { setReportId(event.target.value); setShowAll(false); }}
          className="rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-port-text max-w-full">
          <option value="">Latest report</option>
          {reports.map(report => <option key={report.id} value={report.id}>{formatDateTime(report.at)} · {reportOutcomeLabel(report.outcome)}</option>)}
        </select>
      </label>}
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-xs text-port-text-muted">{reportOutcomeLabel(result.outcome)} · {formatDateTime(result.at)}</p>
      {result.policy && <Pill>Policy: {EVALUATION_POLICIES[result.policy]?.label ?? 'Unverified'}</Pill>}
    </div>
    <p className="text-sm text-port-text-muted break-words">{result.message}</p>
    {!decisions.length && <p className="text-xs text-port-text-muted">{result.outcome === 'invalid' ? 'Invalid evaluation: no validated decisions or Starts.'
      : result.outcome === 'held' || result.outcome === 'error' ? 'Evaluation held before any verified decisions.' : result.outcome === 'running' ? 'Evaluation in progress; decisions not yet verified.' : 'No validated decisions in this report.'}</p>}
    {!!decisions.length && <>
      <div className="flex flex-wrap items-center gap-2" aria-label="Evaluation choices">
        <span className="text-xs font-medium text-port-text">Choices</span>
        <Pill>{counts.default} default</Pill><Pill tone="accent">{counts.alternative} alternative{counts.alternative === 1 ? '' : 's'}</Pill><Pill>{counts.skip} skipped</Pill>
        {(counts.held > 0 || counts.invalid > 0) && <Pill tone="warning">{counts.held + counts.invalid} held or invalid</Pill>}
        {counts.unclassified > 0 && <Pill tone="warning">{counts.unclassified} rank unverified</Pill>}
      </div>
      <div className="flex flex-wrap items-center gap-2" aria-label="Evaluation delivery">
        <span className="text-xs font-medium text-port-text">Delivery</span>
        <Pill tone="success">{confirmed} Start{confirmed === 1 ? '' : 's'} confirmed</Pill><Pill>{dryVerified} dry-run verified</Pill>
        {notDispatched > 0 && <Pill>{notDispatched} not dispatched</Pill>}
        {held > 0 && <Pill tone="warning">{held} held or uncertain</Pill>}
      </div>
      {exceptions.length === 0 && <p className="text-xs text-port-text-muted">No non-default decisions or delivery exceptions.</p>}
      <details key={selected?.id ?? 'latest'} open={exceptions.length > 0 || showAll}>
        <summary className="cursor-pointer text-sm font-medium text-port-text">{showAll ? `All decisions (${decisions.length})` : `Non-default decisions and exceptions (${exceptions.length})`}</summary>
        <DecisionList decisions={showAll ? decisions : exceptions} />
      </details>
      <button type="button" className="port-btn port-btn-secondary" aria-pressed={showAll} onClick={() => setShowAll(value => !value)}>
        {showAll ? 'Hide all decisions' : `View all decisions (${decisions.length})`}
      </button>
    </>}
    {!selected && !decisions.length && ['invalid', 'held', 'error'].includes(result.outcome) && appId && <p className="text-sm text-port-text-muted">
      This attempt cannot be replayed. Use Run now in the app's <Link to={`/apps/${encodeURIComponent(appId)}/automation`} className="text-port-accent hover:underline">Automation</Link> tab for a fresh Stitch recommendation evaluation.
    </p>}
    <p className="text-xs text-port-text-muted"><Link to="/cos/tasks" className="text-port-accent hover:underline">Chief of Staff task history</Link> for previous evaluation runs.</p>
  </section>;
}
