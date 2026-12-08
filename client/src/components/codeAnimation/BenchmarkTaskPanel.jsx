import { useEffect, useState } from 'react';
import { Clapperboard } from '../icons';
import toast from '../ui/Toast';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';
import { listCodeAnimationTasks, startCodeAnimationTask } from '../../services/apiCodeAnimation.js';
import { buttonPrimary, buttonSecondary, inputClass, labelClass } from './codeAnimationFields';

/**
 * Starts The Last Resort benchmark without retyping the brief, and sets the
 * install-wide creative provider policy. The fixed benchmark stays pure code.
 */
export default function BenchmarkTaskPanel({ providerId, model, effort }) {
  const [catalog, setCatalog] = useState(null);
  const [taskId, setTaskId] = useState('story-baseline-v2');
  const [runPolicy, setRunPolicy] = useState('');
  const [seed, setSeed] = useState('');
  const [starting, setStarting] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);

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
    toast.success(`Queued ${started.runs?.length || 1} ${started.task?.label || 'benchmark'} run${started.runs?.length === 1 ? '' : 's'}`);
  };

  return (
    <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-labelledby="ca-benchmark-heading">
      <h2 id="ca-benchmark-heading" className="flex items-center gap-2 text-sm font-semibold text-white">
        <Clapperboard className="h-4 w-4 text-port-accent" /> Benchmark task
      </h2>
      <p className="text-xs text-gray-400">
        The Last Resort fixed benchmark and its variations are selectable tasks. Both stay pure code: one offline document, no music, catalog items, or generated pictures. Creative mode, used by Generate animation, may call those tools. Provider policy is enforced on the server.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="ca-benchmark-task" className={labelClass}>Task</label>
          <select id="ca-benchmark-task" className={inputClass} value={task?.id || taskId} onChange={(event) => setTaskId(event.target.value)}>
            {(catalog?.tasks || [{ id: 'story-baseline-v2', label: 'The Last Resort: fixed benchmark' }]).map((item) => (
              <option key={item.id} value={item.id}>{item.label}</option>
            ))}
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
      {!providerId && <p className="text-xs text-gray-500">Choose the code provider below. That model is the benchmark route.</p>}
    </section>
  );
}
