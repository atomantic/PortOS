import { useState, useEffect, useMemo } from 'react';
import { getNote } from '../../../services/apiNotes.js';
import useLatestRequest from '../../../hooks/useLatestRequest';
import { RefreshCw, Clock } from '../../icons';
import { formatCount, timeAgo } from '../../../lib/formatters';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';
import { stripNoteFrontmatter } from '../../../lib/noteFrontmatter.js';

export default function LogTab({ vaultId, allNotes }) {
  const [log, setLog] = useState(null);
  const [loading, setLoading] = useState(true);
  // A log that exists but could not be read is not an absent log.
  const [loadFailed, setLoadFailed] = useState(false);

  const logExists = allNotes?.some(n => n.path === 'wiki/log.md');
  // Wiki.jsx keeps this tab mounted across a vault switch, so a read for the
  // previous vault must not land after (or instead of) the current vault's log.
  const beginLoad = useLatestRequest();

  const loadLog = async () => {
    const isCurrent = beginLoad();
    setLoading(true);
    const data = await getNote(vaultId, 'wiki/log.md', { silent: true }).catch(() => null);
    if (!isCurrent()) return;
    const ok = Boolean(data) && !data.error;
    setLoadFailed(!ok);
    setLog(ok ? data : null);
    setLoading(false);
  };

  useEffect(() => {
    if (logExists) loadLog();
    else {
      beginLoad();
      setLoadFailed(false);
      setLog(null);
      setLoading(false);
    }
  }, [vaultId, logExists]);

  // Hooks must run unconditionally — compute entries first (defaulting to []
  // when log is not yet loaded) and branch into loading/empty states afterwards.
  const entries = useMemo(() => {
    if (!log) return [];
    const result = [];
    const lines = stripNoteFrontmatter(log.content).split('\n');
    let currentEntry = null;

    for (const line of lines) {
      const match = line.match(/^## \[(\d{4}-\d{2}-\d{2})\] (\w+) \| (.+)$/);
      if (match) {
        if (currentEntry) result.push(currentEntry);
        currentEntry = {
          date: match[1],
          type: match[2],
          title: match[3],
          details: []
        };
      } else if (currentEntry && line.trim() && !line.startsWith('# ') && !line.startsWith('---')) {
        currentEntry.details.push(line);
      }
    }
    if (currentEntry) result.push(currentEntry);
    result.reverse();
    return result;
  }, [log]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  if (loadFailed) return <ListLoadError what="the activity log" onRetry={loadLog} />;

  if (!log) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-gray-500">
        <Clock size={32} className="mb-2 opacity-30" />
        <p className="text-sm">No activity log found</p>
        <p className="text-xs mt-1">The log is created automatically during wiki operations</p>
      </div>
    );
  }

  const typeColors = {
    init: 'text-port-accent',
    ingest: 'text-port-success',
    query: 'text-port-warning',
    lint: 'text-purple-400',
    update: 'text-cyan-400'
  };

  return (
    <div className="max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-medium text-white">Activity Log</h2>
        <div className="flex items-center gap-2 text-xs text-gray-500">
          <span>{formatCount(entries.length)} {entries.length === 1 ? 'entry' : 'entries'}</span>
          {log.modifiedAt && <span>Updated {timeAgo(log.modifiedAt)}</span>}
          <button
            type="button"
            onClick={loadLog}
            aria-label="Refresh"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded border border-port-border bg-port-bg/50 text-gray-400 hover:text-white hover:border-port-accent/50 transition-colors"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      <div className="space-y-3">
        {entries.length === 0 ? (
          <div className="text-center py-8 text-gray-500 text-sm">No log entries yet</div>
        ) : entries.map((entry, i) => (
          <div key={i} className="bg-port-card border border-port-border rounded-lg p-4">
            <div className="flex items-center gap-3 mb-2">
              <span className="text-xs text-gray-500 font-mono">{entry.date}</span>
              <span className={`px-1.5 py-0.5 rounded text-xs font-medium uppercase ${typeColors[entry.type] || 'text-gray-400'} bg-port-bg`}>
                {entry.type}
              </span>
              <span className="text-sm text-white font-medium">{entry.title}</span>
            </div>
            {entry.details.length > 0 && (
              <div className="text-xs text-gray-400 space-y-0.5 ml-1">
                {entry.details.map((line, j) => (
                  <div key={j}>{line}</div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
