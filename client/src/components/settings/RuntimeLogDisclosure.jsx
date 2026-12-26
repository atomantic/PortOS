import { useId, useState } from 'react';
import { formatCount } from '../../lib/formatters';
import { Terminal } from '../icons';

export default function RuntimeLogDisclosure({ logs }) {
  const logsId = useId();
  const [showLogs, setShowLogs] = useState(false);
  if (!logs?.length) return null;
  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={() => setShowLogs((prev) => !prev)}
        aria-expanded={showLogs}
        aria-controls={logsId}
        className="inline-flex items-center rounded border border-port-border px-2 py-1 hover:bg-port-border/50 min-h-[44px] pointer-fine:sm:min-h-0 gap-1 text-[11px] text-port-text-muted hover:text-port-text"
      >
        <Terminal size={11} aria-hidden="true" />
        {showLogs ? 'Hide server logs' : `View server logs (${formatCount(logs.length)} ${logs.length === 1 ? 'line' : 'lines'})`}
      </button>
      <pre id={logsId} hidden={!showLogs} className="text-[10px] text-port-text-muted bg-port-bg border border-port-border/60 p-2.5 rounded max-h-40 overflow-y-auto font-mono whitespace-pre-wrap break-all">
        {showLogs && logs.join('\n')}
      </pre>
    </div>
  );
}
