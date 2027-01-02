import ExecutionOptionsAttribution from '../../providers/ExecutionOptionsAttribution.jsx';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from '../../../lib/router/index.js';
import { Copy, Trash2, RotateCcw, ScrollText, Square } from '../../icons';
import {
  getRuns,
  getRun,
  deleteRun,
  stopRun,
  getRunPrompt,
  getRunOutput,
  deleteFailedRuns,
} from '../../../services/apiRuns.js';
import { TABS } from '../constants';
import { agentPath, taskPath } from '../crossLinks.js';
import { usePagedCollection } from '../../../hooks/usePagedCollection';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { formatCount, formatTime, formatRuntime, formatBytes, formatDateTime } from '../../../lib/formatters';
import BrailleSpinner from '../../BrailleSpinner';
import Banner from '../../ui/Banner';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import useConfirmDelete from '../../../hooks/useConfirmDelete';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter';
import ListLoadError from '../../ui/ListLoadError';
import ProcessLogModal from '../../ui/ProcessLogModal';
import { copyToClipboard } from '../../../lib/clipboard';
import { taskTopicLabel } from '../../../lib/agentTaskLabel';

const RUN_EVENTS = ['system:activity'];
const RUN_PAGE_SIZE = 100;
const RUN_SOURCES = [
  { value: 'all', label: 'All' },
  { value: 'devtools', label: 'DevTools' },
  { value: 'cos-agent', label: 'Chief of Staff' },
];
const RUN_STATUSES = [
  { value: 'all', label: 'All Status' },
  { value: 'success', label: 'Success' },
  { value: 'running', label: 'Running' },
  { value: 'failed', label: 'Failed' },
];
const CLEAR_FAILED = Symbol('clear failed runs');
const runEventsPath = TABS.find(({ id }) => id === 'run-events').to;

// Map an AI run's source to the PM2 process whose system log holds the full
// context for that run. CoS-agent runs are driven by the `portos-cos` process;
// everything else (DevTools runs) is driven by the main `portos-server`.
export function runLogProcessName(source) {
  return source === 'cos-agent' ? 'portos-cos' : 'portos-server';
}

// A run marked waiting ended in a wait on GitHub: `success: false` on it is not a failure.
const isWaiting = run => run.outcome === 'waiting';
const isFailed = run => run.success === false && !isWaiting(run);
const runStatus = run => isWaiting(run) ? { label: 'Waiting for GitHub', text: 'text-gray-400', dot: 'bg-gray-500' }
  : run.success ? { label: 'Succeeded', detail: 'Success', text: 'text-port-success', dot: 'bg-port-success' }
    : run.success === false ? { label: 'Failed', text: 'text-port-error', dot: 'bg-port-error' }
      : { label: 'Running', text: 'text-port-warning', dot: 'bg-port-warning' };

export default function RunsTab() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkRunId = searchParams.get('run');
  const [expandedId, setExpandedId] = useState(null);
  const [expandedDetails, setExpandedDetails] = useState({});
  const detailRequests = useRef(new Map());
  const runSettled = useRef(() => false);
  const sourceFilter = RUN_SOURCES.find(filter => filter.value === searchParams.get('source'))?.value ?? 'all';
  const statusFilter = RUN_STATUSES.find(filter => filter.value === searchParams.get('status'))?.value ?? 'all';
  const setFilter = (name, value) => setSearchParams(previous => {
    const next = new URLSearchParams(previous);
    if (value === 'all') next.delete(name);
    else next.set(name, value);
    return next;
  });
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [stoppingIds, setStoppingIds] = useState(() => new Set());
  // The failed run whose system logs are open in the log modal, or null.
  const [logModalRun, setLogModalRun] = useState(null);

  // Offset windows shift on run lifecycle changes. Refresh the loaded prefix
  // in bounded requests so rows can move or leave without losing older pages.
  const loadedWindow = useMemo(() => ({ size: RUN_PAGE_SIZE }), [sourceFilter, statusFilter]);
  const fetchRuns = useCallback(async ({ cursor, signal }) => {
    let offset = cursor ?? 0;
    const pages = cursor == null ? Math.ceil(loadedWindow.size / RUN_PAGE_SIZE) : 1;
    const items = [];
    let total = null;
    let hasMore = true;
    for (let page = 0; page < pages && hasMore; page++) {
      const result = await getRuns(RUN_PAGE_SIZE, offset, sourceFilter, { status: statusFilter, signal, silent: true });
      signal.throwIfAborted();
      items.push(...result.runs);
      offset += result.runs.length;
      total = result.total;
      hasMore = result.runs.length > 0 && offset < total;
    }
    loadedWindow.size = Math.max(loadedWindow.size, offset);
    return { items, total, nextCursor: hasMore ? offset : null };
  }, [sourceFilter, statusFilter, loadedWindow]);

  const page = usePagedCollection(fetchRuns, { replaceOnRefresh: true });
  // Every activity frame can carry a run transition because the server
  // coalesces activity from multiple sources into one invalidation.
  const { refetch: loadRuns } = useSocketResource(page.refreshFirst, {
    events: RUN_EVENTS, resourceKey: `${sourceFilter}|${statusFilter}`, immediate: false,
  });
  const runs = page.items;
  const totalRuns = page.total;
  const loading = !page.loaded && !page.error;
  const listReady = page.loaded;
  const removeRuns = (keep, count) => {
    page.setItems(previous => previous.filter(keep), {
      updateTotal: (total, previous) => {
        if (total === null || count === null) return null;
        const removed = count ?? previous.filter(run => !keep(run)).length;
        return Math.max(0, total - removed);
      },
    });
    if (page.hasMore) return loadRuns();
  };

  const handleDelete = async (id) => {
    const deleted = await deleteRun(id).catch(() => null);
    if (!deleted && deleted !== undefined) return;
    removeRuns(run => run.id !== id);
    if (expandedId === id) setExpandedId(null);
    if (pinned?.run?.id === id) dropPin();
  };

  const handleStop = async (id) => {
    setStoppingIds((prev) => new Set(prev).add(id));
    const stopped = await stopRun(id).then(() => true).catch(() => false);
    if (!stopped) {
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      return;
    }
    // Completion metadata lands asynchronously after the child process exits;
    // refresh once so the row transitions from Running to its terminal state.
    await Promise.all([loadRuns(), refreshPinned()]);
    setStoppingIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const loadRunDetails = useCallback((id, { force = false } = {}) => {
    const pending = detailRequests.current.get(id);
    if (pending) return pending;
    const cached = expandedDetails[id];
    // A CLI run's output file is empty until the run ends, so details read
    // while it was still running cannot serve once it has settled.
    if (cached && !force && (cached.settled || !runSettled.current(id))) return Promise.resolve(cached);

    const settled = runSettled.current(id);
    setExpandedDetails(prev => ({ ...prev, [id]: { status: 'loading' } }));
    const request = Promise.all([
      getRunPrompt(id, { silent: true }),
      getRunOutput(id, { silent: true }),
    ]).then(
      ([prompt, output]) => ({ status: 'ready', prompt, output, settled }),
      error => ({ status: 'error', error }),
    ).then(detail => {
      setExpandedDetails(prev => ({ ...prev, [id]: detail }));
      detailRequests.current.delete(id);
      return detail;
    });
    detailRequests.current.set(id, request);
    return request;
  }, [expandedDetails]);

  const expandRun = useCallback((id) => {
    setExpandedId(id);
    loadRunDetails(id);
  }, [loadRunDetails]);

  const toggleExpand = (id) => {
    if (expandedId === id) {
      setExpandedId(null);
      return;
    }
    expandRun(id);
  };

  // Open the run named by `?run=<id>` on entry — the Local LLM Playground links
  // straight at a run it just finished. One-shot: switching CoS tabs drops the
  // param, and the user stays free to collapse the row afterwards.
  const deepLinkOpened = useRef(null);
  useEffect(() => {
    if (deepLinkOpened.current === deepLinkRunId || !deepLinkRunId || loading) return;
    if (!runs.some(run => run.id === deepLinkRunId)) return;
    deepLinkOpened.current = deepLinkRunId;
    expandRun(deepLinkRunId);
  }, [deepLinkRunId, loading, runs, expandRun]);

  // A link can name a run older than the newest-100 page. Resolve it by id (one
  // GET, only on this miss) and pin it above the list; a 404 shows a notice, any
  // other failure a retryable error. The read is keyed by the linked id, so a
  // changed selection retires the pin and the read in flight for the previous one.
  const [dismissedPin, setDismissedPin] = useState(null);
  const pinExpanded = useRef(null);
  const needsPin = Boolean(deepLinkRunId) && listReady && dismissedPin !== deepLinkRunId
    && deepLinkOpened.current !== deepLinkRunId && !runs.some(run => run.id === deepLinkRunId);
  const fetchPinned = useCallback(
    () => getRun(deepLinkRunId, { silent: true }).then(
      run => ({ run: run?.id ? run : null }),
      err => {
        if (err?.status === 404) return { run: null };
        throw err;
      }
    ),
    [deepLinkRunId]
  );
  // Lifecycle invalidations and a Stop reach the pinned run too, so it cannot
  // keep showing Running after it ended.
  const { data: pinData, loading: pinLoading, error: pinError, refetch: refreshPinned } = useSocketResource(
    fetchPinned, { events: RUN_EVENTS, resourceKey: deepLinkRunId, enabled: needsPin }
  );
  let pinned = null;
  if (needsPin) {
    if (pinData) pinned = pinData.run ? { status: 'ready', run: pinData.run } : { status: 'missing' };
    else if (pinError) pinned = { status: 'error', message: pinError.message || 'request failed' };
    else if (pinLoading) pinned = { status: 'loading' };
  }
  const dropPin = () => setDismissedPin(deepLinkRunId);
  runSettled.current = id => (runs.find(run => run.id === id) ?? (pinned?.run?.id === id ? pinned.run : null))?.success != null;
  // Re-read the expanded run's details once it settles after they were read mid-run.
  const expandedStale = expandedId !== null && expandedDetails[expandedId]?.status === 'ready'
    && !expandedDetails[expandedId].settled && runSettled.current(expandedId);
  useEffect(() => {
    if (expandedStale) loadRunDetails(expandedId, { force: true });
  }, [expandedStale, expandedId, loadRunDetails]);
  useEffect(() => {
    if (pinned?.status !== 'ready' || pinExpanded.current === pinned.run.id) return;
    pinExpanded.current = pinned.run.id;
    expandRun(pinned.run.id);
  }, [pinned, expandRun]);
  // Any change of the ?run= selection re-arms both open-once markers.
  useEffect(() => () => {
    deepLinkOpened.current = null;
    pinExpanded.current = null;
  }, [deepLinkRunId]);

  // The runner page asks the server to assemble the continuation from the
  // stored run, so only the reference and display fields travel here.
  const handleResume = (run) => {
    navigate('/devtools/runner', {
      state: {
        continueFrom: {
          runId: run.id,
          providerId: run.providerId,
          providerName: run.providerName,
          model: run.model,
          workspacePath: run.workspacePath,
          success: isWaiting(run) ? null : run.success
        }
      }
    });
  };

  const getExitCodeInfo = (exitCode) => {
    const codeInfo = {
      1: { label: 'Error', description: 'Generic error - check the output for details' },
      2: { label: 'Misuse', description: 'Incorrect command usage or invalid arguments' },
      126: { label: 'Not Executable', description: 'Command found but not executable' },
      127: { label: 'Not Found', description: 'Command not found - check if CLI is installed' },
      128: { label: 'Invalid Exit', description: 'Invalid exit argument' },
      130: { label: 'Interrupted', description: 'Process interrupted (Ctrl+C / SIGINT)' },
      137: { label: 'Killed', description: 'Process killed (SIGKILL) - likely out of memory' },
      143: { label: 'Terminated', description: 'Process terminated (SIGTERM) - likely hit timeout' }
    };
    return codeInfo[exitCode] || { label: 'Unknown', description: `Exit code ${exitCode}` };
  };

  const hasFailedRuns = runs.some(isFailed);
  const logProc = logModalRun ? runLogProcessName(logModalRun.source) : '';

  const handleClearFailed = async () => {
    const result = await deleteFailedRuns().catch(() => null);
    if (result !== null) {
      const count = sourceFilter === 'all' && Number.isFinite(result?.deletedCount) ? result.deletedCount : null;
      removeRuns(r => !isFailed(r), statusFilter === 'running' || statusFilter === 'success' ? 0 : count);
      if (pinned?.run && isFailed(pinned.run)) dropPin();
      else if (pinned?.status === 'loading') refreshPinned();
    }
  };

  const renderRun = (run) => {
    const detail = expandedDetails[run.id];
    const expanded = expandedId === run.id;
    const detailsId = `run-details-${run.id}`;
    const runLabel = [run.providerName, run.model, `(${run.id})`].filter(Boolean).join(' ');
    const stopLabel = stoppingIds.has(run.id) ? 'Stopping run' : 'Stop run';
    const topic = taskTopicLabel(run.prompt);
    const status = runStatus(run);

    return <div key={run.id}>
      <div
        className="flex flex-wrap items-center gap-2 sm:gap-4 p-3 sm:p-4"
        data-testid={`run-row-${run.id}`}
      >
        <button
          type="button"
          className="flex items-center gap-3 flex-1 basis-64 min-w-0 min-h-11 rounded text-left hover:bg-port-border/20 focus-visible:outline-2 focus-visible:outline-port-accent"
          onClick={() => toggleExpand(run.id)}
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
        >
          <span className="sr-only">Run details for</span>
          <span aria-hidden="true" className={`shrink-0 text-gray-400 transition-transform ${expanded ? 'rotate-90' : ''}`}>▶</span>
          <span aria-hidden="true" className="text-xl shrink-0">🤖</span>
          <span className="flex-1 min-w-0">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere]">
              <span className="font-medium text-white">{run.providerName}</span>
              <span className="text-gray-500 text-sm">{run.model}</span>
              <ExecutionOptionsAttribution value={run.executionOptions} />
              {run.source === 'cos-agent' && (
                <span className="text-xs text-port-accent-2 bg-port-accent-2/10 px-2 py-0.5 rounded">
                  Chief of Staff
                </span>
              )}
              {run.workspaceName && (
                <span className="text-xs text-port-accent bg-port-accent/10 px-2 py-0.5 rounded">
                  {run.workspaceName}
                </span>
              )}
              {run.duration && (
                <span className="text-xs text-cyan-400 font-mono">{formatRuntime(run.duration)}</span>
              )}
            </span>
            <span className="block text-xs text-gray-500 font-mono truncate mt-1">
              {topic.substring(0, 100)}{topic.length > 100 ? '...' : ''}
            </span>
          </span>
        </button>
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <span className="inline-flex items-center gap-1.5 text-sm text-gray-400 shrink-0">
            <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${status.dot}`} />
            {status.label}
          </span>
          <span className="text-sm text-gray-500 shrink-0">{formatTime(run.startTime)}</span>
          {isConfirming(run.id) ? (
            <ConfirmButtonPair
              prompt={run.success === null ? 'Stop and delete?' : 'Delete?'}
              ariaLabel={`Confirm ${run.success === null ? 'stop and delete' : 'delete'} run ${runLabel}`}
              onConfirm={() => confirmDelete(() => handleDelete(run.id))}
              onCancel={cancelDelete}
              className="flex-wrap"
            />
          ) : (
            <>
              {isFailed(run) && (
                <button
                  type="button"
                  onClick={() => setLogModalRun(run)}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-accent transition-colors"
                  title="View system logs"
                  aria-label={`View system logs for run ${runLabel}`}
                  data-testid={`view-logs-${run.id}`}
                >
                  <ScrollText size={14} aria-hidden="true" />
                </button>
              )}
              {run.success !== null && (
                <button
                  type="button"
                  onClick={() => handleResume(run)}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-accent transition-colors"
                  title="Resume run" aria-label={`Resume run ${runLabel}`}
                  data-testid={`resume-run-${run.id}`}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                </button>
              )}
              {run.success === null && (
                <button
                  type="button"
                  onClick={() => handleStop(run.id)}
                  disabled={stoppingIds.has(run.id)}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error transition-colors disabled:opacity-40"
                  title={stopLabel}
                  aria-label={`${stopLabel} ${runLabel}`}
                  data-testid={`stop-run-${run.id}`}
                >
                  <Square size={14} aria-hidden="true" fill="currentColor" />
                </button>
              )}
              <button
                type="button"
                onClick={() => requestDelete(run.id)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error transition-colors"
                title="Delete run" aria-label={`Delete run ${runLabel}`}
                data-testid={`delete-run-${run.id}`}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      {run.claudeSignInExpiring === true && (
        <div className="px-3 pb-3 sm:px-4 sm:pb-4 min-w-0">
          <Banner tone="warning" size="md" title="Claude Code sign-in expires soon" srLabel={false} role="note">
            <p>Renew the sign-in with <code>claude auth login</code>. The CLI notice in the run output has the expiry window.</p>
          </Banner>
        </div>
      )}

      {/* Failure guidance stays visible; only execution diagnostics collapse. */}
      {!isWaiting(run) && (run.error || run.success === false) && (() => {
        const exitInfo = getExitCodeInfo(run.exitCode);
        const hasExitCode = run.exitCode !== undefined && run.exitCode !== null && run.exitCode !== 0;
        return (
          <div className="px-3 pb-3 sm:px-4 sm:pb-4 min-w-0">
            <Banner tone="error" size="md" title="Run failed" srLabel={false} role="note">
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                {run.error || (hasExitCode ? exitInfo.description : 'This run did not complete successfully.')}
              </p>
              {(run.errorAnalysis?.suggestedFix || run.suggestedFix) && (
                <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  <span className="font-medium">Suggested fix: </span>{run.errorAnalysis?.suggestedFix || run.suggestedFix}
                </p>
              )}
            </Banner>
          </div>
        );
      })()}

      {/* Expanded Details */}
      {expanded && (
        <div id={detailsId} className="px-4 pb-4 bg-port-bg border-t border-port-border">
          <div className="pt-4 space-y-4">
            {/* Execution ID */}
            <div className="mb-4">
              <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Execution ID</div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="text-xs text-gray-400 font-mono select-all [overflow-wrap:anywhere]">{run.id}</code>
                <button
                  type="button"
                  onClick={() => copyToClipboard(run.id, 'Execution ID copied to clipboard')}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-white transition-colors"
                  title="Copy execution ID"
                  aria-label="Copy execution ID"
                >
                  <Copy size={12} aria-hidden="true" />
                </button>
                {run.source === 'cos-agent' && (
                  <Link to={`${runEventsPath}?${new URLSearchParams({ run: run.id })}`}
                    className="inline-flex min-h-11 items-center px-2 text-xs text-port-accent hover:underline">
                    View run events
                  </Link>
                )}
                {run.source === 'cos-agent' && run.agentId && (
                  <Link to={agentPath(run.agentId)}
                    className="inline-flex min-h-11 items-center px-2 text-xs text-port-accent hover:underline">
                    View agent
                  </Link>
                )}
                {run.source === 'cos-agent' && run.taskId && (
                  <Link to={taskPath(run.taskId)}
                    className="inline-flex min-h-11 items-center px-2 text-xs text-port-accent hover:underline">
                    View task
                  </Link>
                )}
              </div>
            </div>

            {/* Metadata Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 text-sm">
              <div>
                <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Started</div>
                <div className="text-gray-300">{formatDateTime(run.startTime)}</div>
              </div>
              <div>
                <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Status</div>
                <div className={status.text}>
                  {status.detail ?? status.label}
                </div>
              </div>
              {run.duration && (
                <div>
                  <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Duration</div>
                  <div className="text-cyan-400 font-mono">{formatRuntime(run.duration)}</div>
                </div>
              )}
              {run.exitCode !== undefined && run.exitCode !== null && (
                <div>
                  <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Exit Code</div>
                  <div className={`font-mono ${run.exitCode === 0 ? 'text-port-success' : 'text-port-error'}`}>
                    {run.exitCode}
                  </div>
                </div>
              )}
              {run.errorCategory && run.errorCategory !== 'unknown' && (
                <div>
                  <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Failure category</div>
                  <div className="text-gray-300 [overflow-wrap:anywhere]">{run.errorCategory}</div>
                </div>
              )}
              {run.outputSize && (
                <div>
                  <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Output Size</div>
                  <div className="text-gray-300 font-mono">{formatBytes(run.outputSize)}</div>
                </div>
              )}
            </div>

            {run.errorDetails && run.errorDetails !== run.error && (
              <div>
                <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Additional error details</div>
                <pre className="text-xs text-port-error/80 font-mono whitespace-pre-wrap break-all">
                  {run.errorDetails}
                </pre>
              </div>
            )}

            {detail?.status === 'loading' && <BrailleSpinner text="Loading run details" />}
            {detail?.status === 'error' && (
              <ListLoadError
                what="run details"
                error={detail.error}
                onRetry={() => loadRunDetails(run.id, { force: true })}
              />
            )}
            {detail?.status === 'ready' && (
              <>
                <div>
                  <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Prompt</div>
                  <div className="bg-port-card border border-port-border rounded-lg p-3 max-h-48 overflow-auto">
                    <pre className="text-sm text-gray-300 font-mono whitespace-pre-wrap break-all">
                      {detail.prompt || '(no prompt)'}
                    </pre>
                  </div>
                </div>
                {run.success !== null && (
                  <div>
                    <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Output</div>
                    <div className="bg-port-card border border-port-border rounded-lg p-3 max-h-64 overflow-auto">
                      <pre className="text-xs text-gray-300 font-mono whitespace-pre-wrap break-all">
                        {detail.output || '(no output)'}
                      </pre>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>;
  };

  return (
    <div className="space-y-4 lg:space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <h2 className="text-lg sm:text-xl font-bold text-white">Recent Runs</h2>
        {hasFailedRuns && (
          <button
            type="button"
            onClick={() => requestDelete(CLEAR_FAILED)}
            className="flex items-center gap-2 px-3 py-1.5 text-sm bg-port-error/20 hover:bg-port-error/30 text-port-error rounded-lg transition-colors self-end sm:self-auto"
          >
            <Trash2 size={14} aria-hidden="true" />
            Clear Failed
          </button>
        )}
      </div>

      {isConfirming(CLEAR_FAILED) && (
        <InlineConfirmRow
          autoFocus
          question="Delete every failed run on this install? This removes their prompts and output."
          confirmText="Delete failed runs"
          onConfirm={() => confirmDelete(handleClearFailed)}
          onCancel={cancelDelete}
        />
      )}

      {/* Source Filter */}
      <div role="group" aria-label="Filter runs by source" className="flex flex-wrap gap-1.5 sm:gap-2">
        {RUN_SOURCES.map(filter => (
          <button
            key={filter.value}
            type="button"
            aria-pressed={sourceFilter === filter.value}
            onClick={() => setFilter('source', filter.value)}
            className={`px-3 py-1.5 sm:px-4 sm:py-2 rounded-lg text-xs sm:text-sm font-medium transition-colors ${
              sourceFilter === filter.value
                ? 'bg-port-accent text-port-on-accent'
                : 'bg-port-card text-gray-400 hover:text-white border border-port-border'
            }`}
          >
            {filter.label}
          </button>
        ))}
      </div>

      {/* Status Filter */}
      <div role="group" aria-label="Filter runs by status" className="flex flex-wrap gap-1.5 sm:gap-2">
        {RUN_STATUSES.map(filter => (
          <button
            key={filter.value}
            type="button"
            aria-pressed={statusFilter === filter.value}
            onClick={() => setFilter('status', filter.value)}
            className={`px-3 py-1.5 sm:px-4 sm:py-2 rounded-lg text-xs sm:text-sm font-medium transition-colors ${
              statusFilter === filter.value
                ? 'bg-port-accent text-port-on-accent'
                : 'bg-port-card text-gray-400 hover:text-white border border-port-border'
            }`}
          >
            {filter.label}
          </button>
        ))}
      </div>

      {totalRuns > runs.length && (
        <p className="text-xs text-gray-500">Showing the newest {formatCount(runs.length)} of {formatCount(totalRuns)} runs</p>
      )}
      {pinned?.status === 'missing' && (
        <Banner tone="info" size="md" srLabel={false} role="note">Run not found or deleted.</Banner>
      )}
      {pinned?.status === 'error' && (
        <Banner tone="error" size="md" srLabel={false} role="alert">
          Could not load run {deepLinkRunId} — {pinned.message}{' '}
          <button type="button" onClick={refreshPinned} className="min-h-11 underline">Retry</button>
        </Banner>
      )}
      {pinned?.status === 'ready' && !runs.some(run => run.id === pinned.run.id) && (
        <div className="bg-port-card border border-port-accent/40 rounded-lg sm:rounded-xl overflow-hidden" data-testid="pinned-run">
          {renderRun(pinned.run)}
        </div>
      )}

      {/* Runs List */}
      <div className="bg-port-card border border-port-border rounded-lg sm:rounded-xl overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <BrailleSpinner text="Loading runs" />
          </div>
        ) : page.error && !listReady ? (
          <ListLoadError what="runs" error={page.error} onRetry={page.loadMore} className="m-3" />
        ) : runs.length === 0 && !page.error ? (
          <div className="text-center py-12 text-gray-500">
            {sourceFilter === 'all' && statusFilter === 'all' ? 'No AI runs yet' : 'No runs match the selected filters'}
          </div>
        ) : (
          <div className="divide-y divide-port-border">
            {runs.map(renderRun)}
          </div>
        )}
        {listReady && (page.hasMore || page.loading || page.error) && (
          <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error}
            onLoadMore={page.loadMore} label="Load older runs" />
        )}
      </div>

      <ProcessLogModal
        open={!!logModalRun}
        onClose={() => setLogModalRun(null)}
        processName={logProc}
        title={logProc ? `System Logs — ${logProc}` : 'System Logs'}
      />
    </div>
  );
}
