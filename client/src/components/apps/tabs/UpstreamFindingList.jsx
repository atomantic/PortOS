// Lists what the upstream safety check found, one row per rule and file.

import { ShieldAlert } from '../../icons';

const rowText = ({ severity, allowed }) => (severity !== 'hold' ? 'Note' : allowed ? 'Allowed' : 'Needs your OK');

export default function UpstreamFindingList({ findings }) {
  return (
    <ul className="max-h-72 space-y-2 overflow-y-auto text-sm">
      {findings.map(finding => (
        <li key={finding.key} className="flex items-start gap-2">
          <ShieldAlert
            size={14}
            aria-hidden="true"
            className={`mt-1 shrink-0 ${finding.severity === 'hold' && !finding.allowed ? 'text-port-warning' : 'text-port-text-muted'}`}
          />
          <div className="min-w-0">
            <p className="break-all font-mono text-xs text-port-text">{finding.path}</p>
            <p className="text-port-text-muted">{rowText(finding)}: {finding.detail}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}
