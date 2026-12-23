import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Play, Terminal, X } from '../../icons';
import toast from '../../ui/Toast';
import BrailleSpinner from '../../BrailleSpinner';
import ListLoadError from '../../ui/ListLoadError';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../../hooks/useSocketEvent';
import { formatDateTime, formatDurationMs } from '../../../lib/formatters';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../../lib/safeStorage';
import { cancelOpenCodeAgentBenchmark, getCodingTrials, getMtplxServerStatus, getOpenCodeAgentBenchmarkStatus, runOpenCodeAgentBenchmark } from '../../../services/apiLocalLlm.js';
import { LOCAL_RUNTIME_MANAGE_URLS } from '../../../../../server/lib/modelPinMembership.js';
import { codingPresetDetails, modelKey } from './assessmentDetails';

const STORAGE = 'portos-agent-check-results-v1';
const readResults = () => {
  const saved = safeReadJsonStorage(STORAGE, {});
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
};
/** Store a result unless a newer one is there, and return them all. */
const keepResult = (target, { completed, elapsedMs, toolCalls, error, measuredAt = Date.now() }) => {
  const results = readResults();
  const key = modelKey(target);
  if (results[key]?.measuredAt >= measuredAt) return results;
  const next = { ...results, [key]: { completed, elapsedMs, toolCalls, error, measuredAt } };
  safeWriteJsonStorage(STORAGE, next);
  return next;
};
const linkClass = 'text-port-accent hover:underline';

function CheckResult({ result }) {
  if (!result) return <p className="text-xs text-port-text-muted">Not checked yet</p>;
  const { completed, elapsedMs, toolCalls, error, measuredAt } = result;
  return (
    <div className="space-y-0.5 text-xs">
      <p className={completed ? 'text-port-success' : 'break-words text-port-warning'}>
        {completed ? `Completed in ${formatDurationMs(elapsedMs)}` : (error || 'The task was not completed')}
      </p>
      <p className="text-port-text-muted">
        {Number.isInteger(toolCalls) && `${toolCalls} tool call${toolCalls === 1 ? '' : 's'} · `}{formatDateTime(measuredAt)}
      </p>
    </div>
  );
}

export default function AgentBenchmarkPanel({ active, disabled }) {
  const [results, setResults] = useState(readResults);
  const [activeTargetKey, setActiveTargetKey] = useState(null);
  const [runAgentBenchmark, agentBenchmarkRunning] = useAsyncAction(async (target) => {
    const result = await runOpenCodeAgentBenchmark({ backend: target.backend, modelId: target.modelId }, { silent: true });
    if (result?.cancelled) {
      toast.success('Agent task check cancelled');
      return result;
    }
    if (!result) return result;
    // Stored here and not in an effect: a check takes minutes, and the page may be closed when it ends.
    setResults(keepResult(target, result));
    if (result.completed) {
      toast.success(`${target.modelId}: agent task completed`);
    } else {
      toast.warning(`${target.modelId}: ${result.error || 'agent task did not complete'}`);
    }
    return result;
  }, { errorMessage: 'The agent task check failed' });

  const [cancelBenchmark, cancelling] = useAsyncAction(
    () => cancelOpenCodeAgentBenchmark({ silent: true }),
    { errorMessage: 'Could not cancel the agent task check' },
  );
  // The server's view, for a check that another visit to this page started.
  const [serverRun, setServerRun] = useState(null);
  const statusRead = useRef(0);
  const running = agentBenchmarkRunning || cancelling || disabled || serverRun !== null;
  const runningKey = activeTargetKey ?? (serverRun && modelKey(serverRun));
  const stopping = cancelling || serverRun?.cancelling;

  useEffect(() => {
    if (!active) return;
    const apply = (status) => {
      statusRead.current += 1;
      setServerRun(status.active);
      if (status.lastResult) setResults(keepResult(status.lastResult, status.lastResult));
    };
    const read = () => {
      const id = ++statusRead.current;
      getOpenCodeAgentBenchmarkStatus({ silent: true })
        .then((status) => { if (id === statusRead.current) apply(status); })
        .catch(() => {});
    };
    const stopEvents = subscribeSocketEvent('localLlm:agent-benchmark:changed', apply);
    const stopReconcile = subscribeSocketReconcile(read);
    read();
    return () => { statusRead.current += 1; stopEvents(); stopReconcile(); };
  }, [active]);

  const runTarget = async (target) => {
    setActiveTargetKey(modelKey(target));
    try {
      await runAgentBenchmark(target);
    } finally {
      setActiveTargetKey(null);
    }
  };

  const [candidates, setCandidates] = useState(null);
  const [candidatesError, setCandidatesError] = useState(null);
  const [mtplxStatus, setMtplxStatus] = useState(null);
  const [cacheError, setCacheError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [request, setRequest] = useState(0);
  const retry = useCallback(() => setRequest((value) => value + 1), []);

  useEffect(() => {
    if (!active) return;
    let current = true;
    setLoading(true);
    Promise.all([
      getCodingTrials({ silent: true })
        .then((report) => { if (current) { setCandidates(report.candidates); setCandidatesError(null); } })
        .catch((error) => { if (current) setCandidatesError(error); }),
      getMtplxServerStatus({ silent: true })
        .then((status) => {
          if (!current) return;
          setCacheError(status.cacheError);
          if (!status.cacheError) setMtplxStatus(status);
        })
        .catch((error) => { if (current) setCacheError(error?.message || 'The runtime did not answer'); }),
    ]).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [active, request]);

  const presets = (candidates ?? []).map((candidate) => ({
    backend: candidate.id, modelId: candidate.model, label: candidate.label, details: codingPresetDetails(candidate),
  }));
  const checkpoints = [...new Set((mtplxStatus?.cachedModelRows || [])
    .filter((row) => row.valid && typeof row.repo === 'string')
    .map((row) => row.repo))]
    .map((modelId) => ({ backend: 'mtplx', modelId, label: 'MTPLX checkpoint on disk', details: 'MTPLX · OpenCode · loads this checkpoint first' }));
  const targets = [...presets, ...checkpoints.filter((checkpoint) => !presets.some((preset) => modelKey(preset) === modelKey(checkpoint)))];
  const completed = targets
    .map((target) => ({ target, result: results[modelKey(target)] }))
    .filter(({ result }) => result?.completed && Number.isFinite(result.elapsedMs))
    .sort((a, b) => a.result.elapsedMs - b.result.elapsedMs);
  const [leader] = completed;

  return (
    <section className="bg-port-card border border-port-border rounded-xl p-4 space-y-3" aria-labelledby="agent-checks-heading">
      <div className="flex items-center gap-2">
        <Terminal size={16} className="shrink-0 text-port-accent" aria-hidden="true" />
        <h2 id="agent-checks-heading" className="font-semibold text-port-text">Agent task check</h2>
      </div>
      <p className="max-w-3xl text-sm text-port-text-muted">
        A check asks one local coding preset to create a small file with its tools and read it back. It shows whether the model can work as an agent. The time includes starting the agent, so it is not a speed measurement. To compare patches on real fixtures, use <Link className={linkClass} to="/models/performance/coding-trials">Coding trials</Link>.
      </p>
      {completed.length > 1 && (
        <p className="rounded border border-port-accent/30 px-3 py-2 text-sm text-port-text">
          Fastest completed check: <span className="font-medium break-words">{leader.target.modelId}</span> ({leader.target.details}) in {formatDurationMs(leader.result.elapsedMs)}, {formatDateTime(leader.result.measuredAt)}
        </p>
      )}
      {loading && !candidates && <BrailleSpinner text="Loading local coding presets" />}
      {candidatesError && <ListLoadError what="local coding presets" error={candidatesError} onRetry={retry} retrying={loading} />}
      {cacheError && <ListLoadError what="MTPLX checkpoints" error={{ message: cacheError }} onRetry={retry} retrying={loading} />}
      {candidates?.length === 0 && (
        <p className="text-sm text-port-text-muted">
          No local coding preset is ready. Set up a runtime under <Link className={linkClass} to="/models/llms-runtimes">Runtimes</Link>, then enable its coding preset under <Link className={linkClass} to="/ai/presets">Providers</Link>.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {targets.map((target) => {
          const key = modelKey(target);
          return (
            <article key={key} aria-label={`${target.modelId}, ${target.details}`} className="flex min-w-0 flex-col gap-2 rounded-lg border border-port-border bg-port-bg p-3">
              <div>
                <h3 className="text-sm font-medium break-words text-port-text">{target.modelId}</h3>
                <p className="text-xs text-port-text-muted">{target.label}</p>
                <p className="text-xs text-port-text-muted">{target.details}</p>
              </div>
              <CheckResult result={results[key]} />
              <div className="mt-auto flex flex-wrap gap-2">
                <button type="button" onClick={() => runTarget(target)} disabled={running} className="port-btn port-btn-secondary flex-1">
                  <Play size={14} aria-hidden="true" /> {runningKey === key ? 'Running…' : 'Run task check'}
                </button>
                {runningKey === key && (
                  <button type="button" disabled={stopping} onClick={cancelBenchmark} className="port-btn port-btn-secondary">
                    <X size={14} aria-hidden="true" /> {stopping ? 'Cancelling…' : 'Cancel task check'}
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {!loading && !cacheError && mtplxStatus?.supported !== false && checkpoints.length === 0 && targets.length > 0 && (
        <p className="text-xs text-port-text-muted">
          MTPLX checkpoints on disk also appear here. Add one on the <Link className={linkClass} to={LOCAL_RUNTIME_MANAGE_URLS.mtplx}>MTPLX runtime page</Link>.
        </p>
      )}
    </section>
  );
}
