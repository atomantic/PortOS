import { formatCount, formatDateTime } from '../../utils/formatters';

const STATUS_LABELS = { passed: 'Passed', failed: 'Failed', skipped: 'Skipped', canceled: 'Canceled' };
const CHECK_LABELS = {
  manifest: 'PostgreSQL dump checksum and completeness',
  assetSample: 'Sampled asset checksums',
  rsyncDryRun: 'Rsync file transfer dry run',
  dbReplay: 'Isolated PostgreSQL replay',
  schemaSmoke: 'Required tables, pgvector and aggregate counts',
};

export default function BackupRehearsalReport({ report }) {
  const { checks, sampledCount, totalManifestFiles, cleanupStatus, rowCounts } = report;
  return (
    <details className="mt-2 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-400">
      <summary className="cursor-pointer text-gray-200">
        Restore rehearsal · {STATUS_LABELS[report.status]} · {formatDateTime(report.completedAt)}
      </summary>
      <div className="mt-2 space-y-2">
        <dl className="space-y-1">
          {Object.entries(CHECK_LABELS).map(([key, label]) => (
            <div key={key} className="flex flex-wrap justify-between gap-x-3">
              <dt>{label}</dt><dd className="text-gray-200">{STATUS_LABELS[checks[key]]}</dd>
            </div>
          ))}
          <div className="flex flex-wrap justify-between gap-x-3">
            <dt>Scratch cleanup</dt><dd className="text-gray-200">{cleanupStatus === 'cleaned' ? 'Cleaned' : 'Failed'}</dd>
          </div>
        </dl>
        {checks.assetSample !== 'skipped' && (
          <p>{formatCount(sampledCount)} of {formatCount(totalManifestFiles)} manifest files sampled.</p>
        )}
        {rowCounts && <p>Scratch database counts · {formatCount(rowCounts.memories)} memories · {formatCount(rowCounts.memory_links)} memory links</p>}
        <details>
          <summary className="cursor-pointer text-gray-200">
            {report.customExcludeCount === null ? 'Current default file exclusions' : 'Recorded default file exclusions'}
          </summary>
          <ul className="mt-1 space-y-0.5 break-all font-mono text-xs">
            {report.excludedDirs.map((path) => <li key={path}>{path}</li>)}
          </ul>
          {report.customExcludeCount > 0 && <p>{formatCount(report.customExcludeCount)} additional custom exclusion rules</p>}
        </details>
        <p>PortOS dump policy excludes row data for <code>{report.excludedTableData.join(', ')}</code>.</p>
        {report.errors.map(({ code, message }) => <p key={code} className="text-port-error">{message}</p>)}
        {report.warnings.map(({ code, message }) => <p key={code} className="text-port-warning">{message}</p>)}
      </div>
    </details>
  );
}
