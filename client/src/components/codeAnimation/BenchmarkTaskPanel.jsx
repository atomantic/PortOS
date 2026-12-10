import { useEffect, useRef, useState } from 'react';
import { Clapperboard } from '../icons';
import { useSocketResource } from '../../hooks/useSocketResource';
import toast from '../ui/Toast';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';
import { listCodeAnimationTasks, startCodeAnimationTask } from '../../services/apiCodeAnimation.js';
import { getHtmlPageRun, listHtmlPageRuns } from '../../services/apiHtmlPages.js';
import { isActiveRun } from '../htmlPages/RunStatusChip';
import BenchmarkRunStatus from './BenchmarkRunStatus';
import { buttonPrimary, buttonSecondary, inputClass, labelClass } from './codeAnimationFields';

const RUN_EVENTS = ['html-page-run:changed'];
const FALLBACK_DURATIONS = [30, 60, 90, 150];

// The row needs no generated HTML, plans or prompts.
const summarizeRun = ({ id, status, modelId, route, storyChallenge, pageCount, progress, detail, error, createdAt, startedAt, finishedAt }) => (
  { id, status, modelId, route, storyChallenge, pageCount, progress, detail, error, createdAt, startedAt, finishedAt }
);
const isNotFound = (error) => error?.status === 404 || error?.code === 'NOT_FOUND';

/**
 * Story-challenge runs (the benchmark, whether queued here or from HTML Pages) that are still
 * working, plus runs queued from this panel. The run list is read once (and on reconnect); a
 * change event re-reads only that run, so the full HTML Pages history is not re-read per page.
 */
const readBenchmarkRuns = (queuedIds, shown) => async ({ reconcile, events, signal }) => {
  if (reconcile) {
    const runs = await listHtmlPageRuns({ silent: true, signal });
    return runs.filter((run) => queuedIds.current.has(run.id) || (run.storyChallenge && isActiveRun(run))).map(summarizeRun);
  }
  const ids = [...new Set(events.map(({ payload }) => payload?.id))];
  const fresh = await Promise.all(ids.map((id) => getHtmlPageRun(id, { silent: true, signal })
    .then(summarizeRun, (error) => { if (isNotFound(error)) return { id, removed: true }; throw error; })));
  const byId = new Map(fresh.map((run) => [run.id, run]));
  return shown.current.map((run) => byId.get(run.id) || run).filter((run) => !run.removed);
};

/**
 * Starts The Last Resort benchmark without retyping the brief, and sets the
 * install-wide creative provider policy. The benchmark may use music tools. Picture stays procedural.
 */
export default function BenchmarkTaskPanel({ providerId, model, effort }) {
  const [catalog, setCatalog] = useState(null);
  const [taskId, setTaskId] = useState('story-baseline-v4');
  const [durationSec, setDurationSec] = useState(30);
  const [runPolicy, setRunPolicy] = useState('');
  const [seed, setSeed] = useState('');
  const [starting, setStarting] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  // Runs queued here stay listed after they finish so the result is visible on this page.
  const queuedIds = useRef(new Set());
  const shown = useRef([]);
  const { data: benchmarkRuns, updateData } = useSocketResource(readBenchmarkRuns(queuedIds, shown), {
    events: RUN_EVENTS,
    matchesEvent: (payload) => shown.current.some((run) => run.id === payload?.id),
    requestTimeoutMs: 30_000,
  });
  shown.current = benchmarkRuns || [];

  useEffect(() => {
    let cancelled = false;
    listCodeAnimationTasks({ silent: true }).then((next) => {
      if (!cancelled) setCatalog(next);
    }).catch(() => {
      if (!cancelled) toast.error('Could not load animation tasks');
    });
    return () => { cancelled = true; };
  }, []);

  const task = catalog?.tasks?.find((item) => item.id === taskId) || catalog?.tasks?.[0];
  const storedPolicy = catalog?.providerPolicy || 'local-free';
  const durations = task?.durations || FALLBACK_DURATIONS;

  const savePolicy = async (policy) => {
    setSavingPolicy(true);
    const saved = await patchSettingsSlice('creativeProviders', { policy }, { silent: true }).catch((error) => {
      toast.error(error.message || 'Could not save the provider policy');
      return null;
    });
    setSavingPolicy(false);
    if (!saved) return;
    setCatalog((current) => (current ? { ...current, providerPolicy: policy } : current));
    const fresh = await getSettings({ silent: true }).catch(() => null);
    if (fresh?.creativeProviders?.policy) {
      setCatalog((current) => (current ? { ...current, providerPolicy: fresh.creativeProviders.policy } : current));
    }
  };

  const start = async () => {
    if (!providerId || starting) return;
    setStarting(true);
    const body = {
      taskId: task?.id || taskId,
      durationSec,
      routes: [{ providerId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }],
      ...(runPolicy ? { providerPolicy: runPolicy } : {}),
      ...(task?.acceptsSeed && seed.trim() ? { seed: seed.trim() } : {}),
    };
    const started = await startCodeAnimationTask(body, { silent: true }).catch((error) => {
      toast.error(error.message || 'Could not start the benchmark');
      return null;
    });
    setStarting(false);
    if (!started) return;
    const created = (started.runs || []).map(summarizeRun);
    for (const run of created) queuedIds.current.add(run.id);
    updateData((prev) => [...created, ...(prev || []).filter((run) => !created.some(({ id }) => id === run.id))]);
    toast.success(`Queued ${created.length || 1} ${started.task?.label || 'benchmark'} run${created.length === 1 ? '' : 's'}`);
  };

  return (
    <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-labelledby="ca-benchmark-heading">
      <h2 id="ca-benchmark-heading" className="flex items-center gap-2 text-sm font-semibold text-white">
        <Clapperboard className="h-4 w-4 text-port-accent" /> Benchmark task
      </h2>
      <p className="text-xs text-gray-400">
        The Last Resort benchmark is written for 30, 60, 90 or 150 seconds. Every model in a comparison gets the same length. The model chooses the music. Picture stays drawn in the document. Music tools follow the provider policy. Catalog, image, and video tools stay off for this benchmark.
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor="ca-benchmark-task" className={labelClass}>Task</label>
          <select id="ca-benchmark-task" className={inputClass} value={task?.id || taskId} onChange={(event) => setTaskId(event.target.value)}>
            {(catalog?.tasks || [{ id: 'story-baseline-v4', label: 'The Last Resort: fixed benchmark' }]).map((item) => (
              <option key={item.id} value={item.id}>{item.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="ca-benchmark-length" className={labelClass}>Length</label>
          <select id="ca-benchmark-length" className={inputClass} value={durationSec} onChange={(event) => setDurationSec(Number(event.target.value))}>
            {durations.map((seconds) => <option key={seconds} value={seconds}>{seconds} seconds</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="ca-benchmark-policy" className={labelClass}>This run</label>
          <select id="ca-benchmark-policy" className={inputClass} value={runPolicy} onChange={(event) => setRunPolicy(event.target.value)}>
            <option value="">Install default ({storedPolicy === 'allow-paid' ? 'allow paid' : 'local and free'})</option>
            <option value="local-free">Local and free only</option>
            <option value="allow-paid">Allow paid providers</option>
          </select>
        </div>
      </div>
      {task?.summary && <p className="text-xs text-gray-300">{task.summary}</p>}
      {task?.acceptsSeed && (
        <div>
          <label htmlFor="ca-benchmark-seed" className={labelClass}>Variation seed <span className="text-gray-600">(optional — blank uses the shipped Last Resort seed)</span></label>
          <textarea id="ca-benchmark-seed" rows={3} value={seed} onChange={(event) => setSeed(event.target.value)} className={`${inputClass} resize-y`} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonPrimary} disabled={!providerId || starting} onClick={start}>
          {starting ? 'Queuing…' : 'Run benchmark'}
        </button>
        <button type="button" className={buttonSecondary} disabled={savingPolicy || storedPolicy === 'local-free'} onClick={() => savePolicy('local-free')}>
          Install: local and free
        </button>
        <button type="button" className={buttonSecondary} disabled={savingPolicy || storedPolicy === 'allow-paid'} onClick={() => savePolicy('allow-paid')}>
          Install: allow paid
        </button>
      </div>
      <BenchmarkRunStatus runs={benchmarkRuns || []} />
      {!providerId && <p className="text-xs text-gray-500">Choose a model in the default model widget. That model is the benchmark route.</p>}
    </section>
  );
}
