import { useCallback, useEffect, useRef, useState } from 'react';
import { ScanEye, ChevronDown } from '../icons';
import { Link } from '../../lib/router/index.js';
import ProviderModelSelector from '../ProviderModelSelector';
import ProgressBar from '../ui/ProgressBar.jsx';
import { JobStage } from '../ui/JobProgress.jsx';
import ListLoadError from '../ui/ListLoadError';
import { useSocketResource } from '../../hooks/useSocketResource';
import useProviderModels from '../../hooks/useProviderModels';
import useVisionModelIds from '../../hooks/useVisionModelIds';
import { isVisionCapableCliProvider, visionLocalModelFilter, pickDefaultLocalVisionProvider } from '../../lib/localModelHeuristics';
import { safeReadStorage, safeWriteStorage } from '../../lib/safeStorage';
import { formatCount } from '../../lib/formatters';
import { getCollectionPromptAnalysis, startCollectionPromptAnalysis, cancelCollectionPromptAnalysis } from '../../services/apiMediaCollectionAnalysis.js';

const SELECTION_KEY = 'portos:collectionPromptAnalysisSelection';
const savedSelection = () => {
  try { return JSON.parse(safeReadStorage(SELECTION_KEY) || 'null') || {}; } catch { return {}; }
};
const storedOrDefault = () => {
  const saved = savedSelection();
  return saved.providerId ? saved : {
    providerId: safeReadStorage('portos_prompt_from_media_provider'),
    model: safeReadStorage('portos_prompt_from_media_model'),
    effort: safeReadStorage('portos_prompt_from_media_effort'),
  };
};
const EVENTS = ['media-collection:analysis'];
const visionProvider = provider => provider.enabled && (provider.type === 'api' || isVisionCapableCliProvider(provider));

export default function CollectionPromptAnalysis({ collectionId, onProgress }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [preference] = useState(storedOrDefault);
  const [effort, setEffort] = useState('');
  const restored = useRef(false);
  const { data: job, loading, error, refetch, updateData } = useSocketResource(
    ({ signal }) => getCollectionPromptAnalysis(collectionId, { silent: true, signal }),
    { resourceKey: collectionId, events: EVENTS, matchesEvent: payload => payload?.id === collectionId },
  );
  const running = job?.status === 'running';
  const { idsByProvider, defaultBackend, loaded: visionLoaded } = useVisionModelIds(open);
  const modelFilter = useCallback((id, provider) => visionLocalModelFilter(id, provider, idsByProvider), [idsByProvider]);
  const preferInitialProvider = useCallback((list, ctx) => list.find(provider => provider.id === preference.providerId) || pickDefaultLocalVisionProvider(list, { ...ctx, defaultBackend }), [defaultBackend, preference.providerId]);
  const {
    providers, selectedProviderId, selectedModel, availableModels, setSelectedProviderId, setSelectedModel,
    loading: providersLoading, error: providersError, retry: retryProviders,
  } = useProviderModels({ enabled: open, filter: visionProvider, modelFilter, preferInitialProvider, silent: true, withEffort: true });

  useEffect(() => {
    if (restored.current || !open || providersLoading || !selectedProviderId || !providers.length) return;
    restored.current = true;
    if (selectedProviderId === preference.providerId) {
      if (preference.model && availableModels.includes(preference.model)) setSelectedModel(preference.model);
      setEffort(preference.effort || '');
    }
  }, [open, providersLoading, providers.length, selectedProviderId, availableModels, preference, setSelectedModel]);

  useEffect(() => {
    if (job?.saved || job?.status === 'done') onProgress?.();
  }, [job?.saved, job?.status, onProgress]);

  const run = async (cancel = false) => {
    setBusy(true);
    setActionError(null);
    try {
      const next = cancel
        ? await cancelCollectionPromptAnalysis(collectionId, { silent: true })
        : await startCollectionPromptAnalysis(collectionId, {
          providerId: selectedProviderId, model: selectedModel || undefined, effort: effort || undefined,
        }, { silent: true });
      if (!cancel) safeWriteStorage(SELECTION_KEY, JSON.stringify({ providerId: selectedProviderId, model: selectedModel, effort }));
      updateData(() => next, { reconcilePending: true });
      await refetch();
    } catch (err) {
      setActionError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const done = job?.done || 0;
  const total = job?.total || 0;
  const pct = total > 0 ? Math.round(100 * done / total) : job?.status === 'done' ? 100 : 0;
  return (
    <section className="rounded-lg border border-port-border bg-port-card px-3 py-2 space-y-2" aria-label="Collection prompt analysis">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
          className="port-btn port-btn-tint min-h-[40px] gap-2">
          <ScanEye className="w-4 h-4" aria-hidden="true" /> Analyze missing prompts <ChevronDown className="w-4 h-4" aria-hidden="true" />
        </button>
        {running && <button type="button" className="port-btn port-btn-tint min-h-[40px]" disabled={busy || job.cancelRequested} onClick={() => run(true)}>
          {job.cancelRequested ? 'Stopping after current item…' : 'Stop after current item'}
        </button>}
      </div>
      {error && <ListLoadError what="prompt analysis status" error={error} onRetry={refetch} />}
      {job && (
        <div className="space-y-1 text-xs text-port-text-muted">
          {running && job.providerId && <p>{job.providerId}{job.model ? ` · ${job.model}` : ''}</p>}
          {running && <JobStage label={job.phase === 'queued' ? 'Waiting for another collection' : job.phase === 'preparing' ? 'Checking collection prompts' : `Analyzing ${formatCount(Math.min(done + 1, total))} of ${formatCount(total)}`} />}
          {total > 0 && <ProgressBar percent={pct} label="Collection prompt analysis progress" />}
          <p>{formatCount(job.saved)} saved · {formatCount(job.existing)} already had prompts
            {job.skipped > 0 ? ` · ${formatCount(job.skipped)} skipped` : ''}
            {job.failures > 0 ? ` · ${formatCount(job.failures)} failed (retry missing prompts)` : ''}
            {job.unavailable > 0 ? ` · ${formatCount(job.unavailable)} unavailable (copy local or restore)` : ''}
          </p>
          {job.status === 'cancelled' && <p role="status">Stopped. Saved prompts are kept.</p>}
          {job.status === 'failed' && <p role="alert" className="text-port-warning">{job.error} Saved prompts are kept.</p>}
          {job.status === 'done' && <p role="status" className={job.failures || job.unavailable || job.skipped ? 'text-port-warning' : 'text-port-success'}>{job.failures || job.unavailable || job.skipped ? 'Analysis ended. Review any remaining items.' : 'Analysis complete.'}</p>}
        </div>
      )}
      {open && (
        <div className="space-y-2">
          <p className="text-xs text-port-text-muted">Analyze images and video frames one at a time, only if their gallery prompt is missing. Existing prompts stay unchanged. The run continues if you leave this page.</p>
          <ProviderModelSelector providers={providers} selectedProviderId={selectedProviderId} selectedModel={selectedModel}
            availableModels={availableModels} onProviderChange={id => { setSelectedProviderId(id); setEffort(''); }} onModelChange={setSelectedModel}
            effort={effort} onEffortChange={setEffort} disabled={running || busy || providersLoading} />
          {providersError && <ListLoadError what="AI providers" error={providersError} onRetry={retryProviders} />}
          {!providersLoading && selectedProviderId && !selectedModel && (
            <p role="status" className="text-xs text-port-text-muted">
              {visionLoaded ? <>No image-capable model is available for this provider. Choose another provider or check <Link className="text-port-accent underline" to="/models/llms-runtimes">local runtimes</Link>.</> : 'Checking image-capable models…'}
            </p>
          )}
          {actionError && <p role="alert" className="text-xs text-port-warning">{actionError}</p>}
          <button type="button" className="port-btn port-btn-primary min-h-[40px]"
            disabled={loading || running || busy || providersLoading || !selectedProviderId || !selectedModel}
            onClick={() => run()}>Start analysis</button>
        </div>
      )}
    </section>
  );
}
