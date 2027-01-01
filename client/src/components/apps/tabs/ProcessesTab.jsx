import { useState, useRef, useId, Fragment } from 'react';
import Modal from '../../ui/Modal';
import { Maximize2, X } from '../../icons';
import { applyProcessAction } from '../../../services/apiCommands.js';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { FormField } from '../../ui/FormField';
import ProcessLogLines, { LogStreamBadge } from '../../ui/ProcessLogLines';
import ListLoadError from '../../ui/ListLoadError';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import { PORTOS_APP_ID } from '../../../lib/appIdentity.js';
import { PORTOS_STOP_WARNING } from '../constants';
import { useProcessSnapshot } from '../../../hooks/useProcessSnapshot';
import { useProcessLogs } from '../../../hooks/useProcessLogs';
import useStickToBottom from '../../../hooks/useStickToBottom';
import { copyToClipboard } from '../../../lib/clipboard';
import { formatBytes, formatCount, formatDurationMs, formatTimeOfDaySeconds } from '../../../lib/formatters';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { PROCESS_COPY } from '../../../../../server/lib/ui/copyGlossary.js';

const getStatusClasses = (status) => {
  switch (status) {
    case 'online': return { badge: 'bg-port-success/15 text-port-success', dot: 'bg-port-success' };
    case 'stopped': return { badge: 'bg-gray-500/20 text-gray-400', dot: 'bg-gray-500' };
    case 'errored': return { badge: 'bg-port-error/15 text-port-error', dot: 'bg-port-error' };
    default: return { badge: 'bg-port-warning/15 text-port-warning', dot: 'bg-port-warning' };
  }
};

// Below sm the Name column stays at the left edge while the table scrolls, so
// Restart and Stop are never shown without the process they act on. The fill is
// opaque in every theme; port-opaque-surface cannot be scoped below sm.
const NAME_CELL_STICKY = 'max-sm:sticky max-sm:left-0 max-sm:z-10 max-sm:bg-[rgb(var(--port-card))]';

// Stop and Start take each other's place when the process changes state.
function ProcessActions({ proc, busy, onAction, onStop }) {
  const online = proc.status === 'online';
  const swapRef = useSwapFocus(online);
  return (
    <div className="flex justify-end gap-1 pointer-coarse:gap-2">
      {online ? (
        <>
          <button
            onClick={() => onAction('restart', proc.name)}
            aria-label={`Restart ${proc.name}`}
            disabled={busy}
            className="px-2 py-1 text-xs pointer-coarse:min-h-11 bg-port-warning/20 text-port-warning hover:bg-port-warning/30 rounded disabled:opacity-50"
          >
            {busy ? '...' : 'Restart'}
          </button>
          <button
            ref={swapRef}
            onClick={event => onStop(event, proc.name)}
            aria-label={`Stop ${proc.name}`}
            disabled={busy}
            className="px-2 py-1 text-xs pointer-coarse:min-h-11 bg-port-error/20 text-port-error hover:bg-port-error/30 rounded disabled:opacity-50"
          >
            Stop
          </button>
        </>
      ) : (
        <button
          ref={swapRef}
          onClick={() => onAction('start', proc.name)}
          aria-label={`Start ${proc.name}`}
          disabled={busy}
          className="px-2 py-1 text-xs pointer-coarse:min-h-11 bg-port-success/20 text-port-success hover:bg-port-success/30 rounded disabled:opacity-50"
        >
          {busy ? '...' : 'Start'}
        </button>
      )}
    </div>
  );
}

export default function ProcessesTab({ appId, pm2ProcessNames, filterFn }) {
  const [expandedProcess, setExpandedProcess] = useState(null);
  const [restarting, setRestarting] = useState({});
  const [confirmingStop, setConfirmingStop] = useState(null);
  const stopTriggerRef = useRef(null);
  const [tailLines, setTailLines] = useState(500);
  const [fullscreen, setFullscreen] = useState(false);
  const logsHeadingId = useId();
  const logsPanelId = `${logsHeadingId}-panel`;
  const logsRef = useRef(null);
  const fullscreenLogsRef = useRef(null);
  const fullscreenButtonRef = useRef(null);

  // Socket log lifecycle lives in the shared hook so this tab and the desktop
  // launch-progress panel can't drift.
  const { logs, status, statusDetail, retry, clear: clearLogs } = useProcessLogs(expandedProcess, { lines: tailLines, appId });

  const { data, loading, error, refetch, applySnapshot } = useProcessSnapshot(appId);
  const processes = data ?? [];

  const filteredProcesses = filterFn
    ? processes.filter(proc => filterFn(proc.name))
    : pm2ProcessNames
      ? processes.filter(proc => pm2ProcessNames.includes(proc.name))
      : processes;

  const logsShown = filteredProcesses.some(proc => proc.name === expandedProcess);
  useStickToBottom(logsRef, { enabled: logsShown && expandedProcess, revision: logs });
  useStickToBottom(fullscreenLogsRef, { enabled: fullscreen && expandedProcess, revision: logs });

  const pm2Action = async (action, name) => {
    setRestarting(prev => ({ ...prev, [name]: true }));
    const result = await applyProcessAction(name, action, appId).catch(() => null);
    if (result) applySnapshot(result.processes);
    setRestarting(prev => ({ ...prev, [name]: false }));
  };

  const requestStop = (event, name) => {
    // The global Processes page reads the default PM2 home without an app id.
    if (appId === PORTOS_APP_ID || (!appId && (name === 'portos-server' || name === 'portos-ui'))) {
      stopTriggerRef.current = event.currentTarget;
      setConfirmingStop({ appId, processName: name });
      return;
    }
    pm2Action('stop', name);
  };

  // No explicit clear here — useProcessLogs resets its buffer whenever
  // processName changes, so the new process never shows the old one's tail.
  const toggleExpand = (name) => {
    setExpandedProcess(prev => prev === name ? null : name);
  };

  const copyLogs = () => {
    if (logs.length === 0) return;
    const text = logs
      .map(({ line, type, timestamp }) => `[${formatTimeOfDaySeconds(timestamp)}] [${type}] ${line}`)
      .join('\n');
    copyToClipboard(text, 'Logs copied');
  };

  if (loading) {
    return <StackedCardsSkeleton label="Loading processes" cards={3} />;
  }

  if (error && data === null) {
    return <ListLoadError what="process status" error={error} onRetry={refetch} />;
  }

  return (
    <>
      <div className="space-y-4">
        {error && <p role="status" className="text-port-warning">Process status unavailable; showing the last known state.</p>}
        <div className="flex justify-between items-center">
          <p className="text-gray-500 text-sm">{filteredProcesses.length} process{filteredProcesses.length !== 1 ? 'es' : ''}</p>
          <button
            onClick={refetch}
            className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg transition-colors text-sm"
          >
            Refresh
          </button>
        </div>

        <div className="@container bg-port-card border border-port-border rounded-xl overflow-hidden overflow-x-auto">
          <table className="w-full min-w-[700px]" aria-label={PROCESS_COPY.backgroundProcessesPm2}>
            <thead className="bg-port-border/50">
              <tr>
                <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400 w-8">
                  <span className="sr-only">Details</span>
                </th>
                <th scope="col" className={`px-4 py-3 text-left text-sm font-medium text-gray-400 ${NAME_CELL_STICKY}`}>Name</th>
                <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">Status</th>
                <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">PID</th>
                <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">CPU</th>
                <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">Memory</th>
                <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">Uptime</th>
                <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">Restarts</th>
                <th scope="col" className="px-4 py-3 text-right text-sm font-medium text-gray-400">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-port-border">
              {filteredProcesses.map(proc => (
                <Fragment key={proc.pm_id}>
                  <tr className="hover:bg-port-border/20">
                    <td className="px-1 py-3 sm:px-4">
                      <button
                        onClick={() => toggleExpand(proc.name)}
                        aria-expanded={expandedProcess === proc.name}
                        aria-controls={expandedProcess === proc.name ? logsPanelId : undefined}
                        aria-label={`${expandedProcess === proc.name ? 'Collapse' : 'Expand'} details for ${proc.name}`}
                        className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 text-gray-400 hover:text-white transition-transform"
                      >
                        <span className={`inline-block transition-transform ${expandedProcess === proc.name ? 'rotate-90' : ''}`} aria-hidden="true">▶</span>
                      </button>
                    </td>
                    <th scope="row" className={`px-4 py-3 text-left font-medium text-white ${NAME_CELL_STICKY}`}>
                      {/* A width on the cell is only a hint, and wrapping anywhere would let it shrink to one letter. */}
                      <span className="max-sm:block max-sm:w-28 max-sm:wrap-anywhere">{proc.name}</span>
                    </th>
                    <td className="px-4 py-3">
                      {(() => { const sc = getStatusClasses(proc.status); return (
                        <span className={`inline-flex items-center gap-2 px-2 py-1 rounded text-xs ${sc.badge}`}>
                          <span className={`w-2 h-2 rounded-full ${sc.dot}`} />
                          {proc.status}
                        </span>
                      ); })()}
                    </td>
                    <td className="px-4 py-3 text-gray-400 font-mono text-sm">{proc.pid || '-'}</td>
                    <td className="px-4 py-3 text-gray-400">{proc.cpu ? `${proc.cpu}%` : '-'}</td>
                    <td className="px-4 py-3 text-gray-400">{formatBytes(proc.memory)}</td>
                    <td className="px-4 py-3 text-gray-400">{proc.uptime ? formatDurationMs(proc.uptime) : '-'}</td>
                    <td className="px-4 py-3 text-gray-400">{proc.restarts}</td>
                    <td className="px-4 py-3 text-right">
                      <ProcessActions proc={proc} busy={restarting[proc.name]} onAction={pm2Action} onStop={requestStop} />
                    </td>
                  </tr>
                  {proc.status === 'online' && confirmingStop?.appId === appId && confirmingStop?.processName === proc.name && (
                    <tr>
                      <td colSpan={9} className="px-4 py-2">
                        {/* Keep both actions visible when the table is scrolled horizontally. */}
                        <InlineConfirmRow
                          className="sticky left-4 max-w-[calc(100cqw-2rem)]"
                          autoFocus
                          tone="warning"
                          question={PORTOS_STOP_WARNING}
                          confirmText={`Stop ${proc.name}`}
                          confirmDisabled={Boolean(restarting[proc.name])}
                          returnFocusRef={stopTriggerRef}
                          onConfirm={() => {
                            setConfirmingStop(null);
                            pm2Action('stop', proc.name);
                          }}
                          onCancel={() => setConfirmingStop(null)}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {filteredProcesses.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-12 text-center text-gray-500">
                    {PROCESS_COPY.noProcessesFound}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {logsShown && (
          <section id={logsPanelId} aria-labelledby={logsHeadingId} className="min-w-0 rounded-xl border border-port-border bg-port-bg">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-port-border">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id={logsHeadingId} className="text-xs text-gray-400 wrap-anywhere">Live logs for {expandedProcess}</h2>
                <LogStreamBadge status={status} />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <FormField className="flex items-center gap-2" label="Tail lines:" labelClassName="text-xs text-gray-500">
                  <select
                    value={tailLines}
                    onChange={(e) => setTailLines(Number(e.target.value))}
                    className="px-2 py-1 text-xs bg-port-card border border-port-border rounded text-white"
                  >
                    <option value={100}>100</option>
                    <option value={250}>250</option>
                    <option value={500}>500</option>
                    <option value={1000}>1000</option>
                    <option value={2000}>2000</option>
                  </select>
                </FormField>
                <span className="text-xs text-gray-600">{formatCount(logs.length)} lines</span>
                <button
                  onClick={clearLogs}
                  className="min-h-[44px] min-w-[44px] px-1 text-xs text-gray-500 hover:text-white"
                >
                  Clear
                </button>
                <button
                  onClick={copyLogs}
                  disabled={logs.length === 0}
                  className="min-h-[44px] min-w-[44px] px-1 text-xs text-gray-500 hover:text-white disabled:opacity-50 disabled:hover:text-gray-500"
                >
                  Copy logs
                </button>
                <button
                  ref={fullscreenButtonRef}
                  onClick={() => setFullscreen(true)}
                  className="min-h-[44px] px-1 text-xs text-gray-500 hover:text-white flex items-center gap-1"
                  title="Fullscreen"
                >
                  <Maximize2 size={12} />
                  Fullscreen
                </button>
              </div>
            </div>
            <div
              ref={logsRef}
              data-scroll-restore="off"
              className="h-[32rem] overflow-auto p-3 font-mono text-xs"
            >
              <ProcessLogLines logs={logs} status={status} statusDetail={statusDetail} onRetry={retry} showTimestamps />
            </div>
          </section>
        )}
      </div>

      {/* <Modal> portals to <body>: glass-theme card backdrop-filters would otherwise size a fixed overlay to the card (#4151). */}
      <Modal
        open={fullscreen && Boolean(expandedProcess)}
        onClose={() => setFullscreen(false)}
        usePortal
        size="none"
        align="none"
        backdropClassName="bg-port-bg"
        panelClassName="w-full h-dvh flex flex-col bg-port-bg overflow-hidden"
        ariaLabel={`Logs for ${expandedProcess}`}
      >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 sm:px-6 py-3 sm:py-4 border-b border-port-border bg-port-card">
            <div className="flex flex-wrap items-center gap-2 sm:gap-4">
              <span className="text-lg font-medium text-white">Logs: {expandedProcess}</span>
              <LogStreamBadge status={status} className="text-sm" />
            </div>
            <div data-testid="fullscreen-log-controls" className="flex flex-wrap items-center gap-2 sm:gap-4">
              <FormField className="flex items-center gap-2" label="Tail lines:" labelClassName="text-sm text-gray-500">
                <select
                  value={tailLines}
                  onChange={(e) => setTailLines(Number(e.target.value))}
                  className="px-2 py-1 text-sm bg-port-bg border border-port-border rounded text-white"
                >
                  <option value={100}>100</option>
                  <option value={250}>250</option>
                  <option value={500}>500</option>
                  <option value={1000}>1000</option>
                  <option value={2000}>2000</option>
                </select>
              </FormField>
              <span className="text-sm text-gray-400">{formatCount(logs.length)} lines</span>
              <button
                onClick={clearLogs}
                className="min-h-[44px] min-w-[44px] px-1 text-sm text-gray-500 hover:text-white"
              >
                Clear
              </button>
              <button
                onClick={copyLogs}
                disabled={logs.length === 0}
                className="min-h-[44px] min-w-[44px] px-1 text-sm text-gray-500 hover:text-white disabled:opacity-50 disabled:hover:text-gray-500"
              >
                Copy logs
              </button>
              <button
                onClick={() => setFullscreen(false)}
                className="min-h-[44px] min-w-[44px] p-2 text-gray-400 hover:text-white flex items-center justify-center"
                title="Exit fullscreen" aria-label="Exit fullscreen"
              >
                <X size={20} />
              </button>
            </div>
          </div>
          <div
            ref={fullscreenLogsRef}
            data-scroll-restore="off"
            className="flex-1 overflow-auto p-4 font-mono text-sm"
          >
            <ProcessLogLines logs={logs} status={status} statusDetail={statusDetail} onRetry={retry} showTimestamps timestampGap="mr-3" />
          </div>
      </Modal>
    </>
  );
}
