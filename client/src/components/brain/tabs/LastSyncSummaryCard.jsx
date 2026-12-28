import { formatDateTime } from '../../../lib/formatters';

export default function LastSyncSummaryCard({ title, metrics, lastRunAt, alert }) {
  return (
    <div className={`bg-port-card border border-port-border rounded-lg p-4 sm:p-6${alert ? ' space-y-3' : ''}`}>
      <h3 className="text-sm font-semibold text-white mb-2">{title}</h3>
      {alert}
      <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
        {metrics.map(({ label, value }) => (
          <div key={label}><dt className="text-gray-500 text-xs uppercase">{label}</dt><dd className="text-gray-200">{value}</dd></div>
        ))}
        <div><dt className="text-gray-500 text-xs uppercase">Last run</dt><dd className="text-gray-200">{formatDateTime(lastRunAt, '—')}</dd></div>
      </dl>
    </div>
  );
}
