import { formatPercent } from '../../../lib/formatters';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';

const STEPS = [
  ['shown', 'Shown'],
  ['opened', 'Opened'],
  ['started', 'Started'],
  ['completed', 'Done'],
];
const SURFACE_LABELS = { dashboard: 'Dashboard', review: 'Actions', reminder: 'Reminder', render: 'Render', direct: 'No prompt' };
const pct = (value) => formatPercent(value, { decimals: 0, fallback: '—' });

// Days on which each step happened, per prompting surface, as "7-day / 30-day".
export default function PostFunnel({ funnel }) {
  if (!funnel) return null;
  if (funnel.status !== 'ok') {
    return <p className="text-sm text-port-warning">The {WORKSPACES.brainTraining.label} prompt funnel could not be read. This is not zero activity.</p>;
  }
  return (
    <div className="space-y-1">
      <h4 className="text-sm font-medium text-port-text">Daily prompt funnel</h4>
      <p className="text-xs text-port-text-muted">Days in the last 7 / 30. Rates are the 30-day step conversion.</p>
      <table className="w-full table-fixed rounded-lg border border-port-border bg-port-card text-sm">
        <thead className="text-xs text-port-text-muted">
          <tr>
            <th scope="col" className="w-[32%] px-2 py-1 text-left font-normal">From</th>
            {STEPS.map(([step, label]) => <th key={step} scope="col" className="px-1 py-1 text-right font-normal">{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {Object.entries(funnel.surfaces).map(([surface, data]) => (
            <tr key={surface} className="border-t border-port-border align-top">
              <th scope="row" className="px-2 py-1 text-left font-normal text-port-text">{SURFACE_LABELS[surface] || surface}</th>
              {data?.status === 'disabled' || data?.status === 'unavailable' ? (
                <td colSpan={STEPS.length} className="px-1 py-1 text-right text-xs text-port-text-muted">
                  {data.status === 'disabled' ? 'Disabled' : 'Unavailable'}
                </td>
              ) : STEPS.map(([step]) => (
                <td key={step} className="px-1 py-1 text-right text-port-text">
                  <div className="whitespace-nowrap">{data.last7[step]} / {data.last30[step]}</div>
                  {step !== 'shown' && <div className="text-xs text-port-text-muted">{pct(data.last30.conversionPct[step])}</div>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
