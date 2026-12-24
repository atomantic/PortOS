import { formatCount, formatPercent } from '../../lib/formatters';

const SOURCES = [
  ['cosAgentRuns', 'Agent Ops agent runs'],
  ['cosProposals', 'Agent Ops proposals'],
  ['persistentMind', 'Persistent Mind'],
  ['creativeDirector', 'Creative Director cuts'],
  ['mediaGen', 'Media Gen renders'],
];
const WINDOWS = [['last7', '7 days'], ['last30', '30 days']];

function formatHours(hours) {
  if (hours == null) return '—';
  if (hours < 1) return '<1h';
  return hours < 48 ? `${Math.round(hours)}h` : `${Math.round(hours / 24)}d`;
}

function SourceBody({ block }) {
  if (block?.status === 'disabled') return <p className="text-xs text-port-text-muted">Turned off, so not measured.</p>;
  if (block?.status !== 'ok') return <p className="text-xs text-port-warning">Could not be read. This is not zero activity.</p>;
  return (
    <table className="w-full table-fixed text-xs">
      <thead>
        <tr className="text-port-text-muted">
          <th scope="col" className="text-left font-normal"><span className="sr-only">Window</span></th>
          {['Made', 'Rated', 'Approved', 'Median wait'].map((heading) => (
            <th key={heading} scope="col" className="text-right font-normal">{heading}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {WINDOWS.map(([key, label]) => (
          <tr key={key} className="text-port-text">
            <th scope="row" className="text-left font-normal text-port-text-muted">{label}</th>
            <td className="text-right">{formatCount(block[key].produced, { fallback: '0' })}</td>
            <td className="text-right">{formatCount(block[key].rated, { fallback: '0' })}</td>
            <td className="text-right">{formatPercent(block[key].approvalRatePct, { decimals: 0 })}</td>
            <td className="text-right">{formatHours(block[key].medianFeedbackHours)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** One card per output source; cards stack on a phone and pair up when there is room. */
export default function PortosMetricsOutputs({ outputs }) {
  return (
    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
      {SOURCES.map(([key, label]) => (
        <li key={key} className="min-w-0 rounded-lg border border-port-border bg-port-card px-3 py-2 space-y-1">
          <h4 className="text-sm text-port-text">{label}</h4>
          <SourceBody block={outputs[key]} />
        </li>
      ))}
    </ul>
  );
}
