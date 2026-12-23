import { useMemo, useState } from 'react';
import { AlertTriangle, Box, Download, HardDrive, RefreshCw } from '../icons';
import { Link } from '../../lib/router/index.js';
import DuplicateModelWeights from './DuplicateModelWeights.jsx';
import MemoryManagement from '../settings/MemoryManagement.jsx';
import Banner from '../ui/Banner.jsx';
import CleanupControl from '../system-resources/CleanupControl.jsx';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import { formatBytes, formatCount, timeAgo } from '../../lib/formatters.js';
import { LOCAL_RUNTIME_LABELS } from '../../../../server/lib/modelPinMembership.js';

const BACKEND_LABEL = {
  huggingface: 'Hugging Face',
  lora: 'LoRA',
  ollama: LOCAL_RUNTIME_LABELS.ollama,
  lmstudio: LOCAL_RUNTIME_LABELS.lmstudio,
  mtplx: LOCAL_RUNTIME_LABELS.mtplx,
  hy3dgen: 'Hunyuan3D',
  'hf-xet-cache': 'HF xet cache',
  'pixie-forge': 'Pixie Forge',
  slotstream: LOCAL_RUNTIME_LABELS.slotstream,
  'fastvideo-mlx': 'FastVideo MLX',
  'auk-ckpts': 'AuK voice',
  'portos-models': 'Manual download',
  'repo-models': 'llama-server',
  'legacy-runtime': 'Retired runtime',
};

/**
 * When these weights arrived, phrased honestly about how PortOS knows.
 *
 * A row PortOS installed itself carries the real moment it landed. A row a scan
 * ADOPTED — weights pulled by another tool, or by an install predating the
 * manifest — only knows when PortOS first looked at the disk, so it must not
 * claim a year-old model was installed this afternoon. `source` is what
 * distinguishes them; a scan-built row carries neither field and says nothing.
 */
const provenanceLabel = (model) => {
  if (!model.installedAt) return null;
  return model.source === 'scan'
    ? `tracked since ${timeAgo(model.installedAt)}`
    : `installed ${timeAgo(model.installedAt)}`;
};

const normalizeLmStudioRepo = (value) => String(value || '')
  .split('/').pop()
  .trim()
  .toLowerCase()
  .replace(/[-.]gguf$/i, '')
  .replace(/[-.]mlx[-.].*$/i, '');

function InventoryEmpty({ loading, onRun }) {
  return (
    <section className="rounded-2xl border border-dashed border-port-accent/40 bg-port-accent/5 px-5 py-7 text-center" role={loading ? 'status' : undefined}>
      <Download className="mx-auto mb-3 text-port-accent" size={25} />
      <h2 className="font-semibold text-port-text">{loading ? 'Checking disk for downloaded models' : 'The disk check did not finish'}</h2>
      <p className="mx-auto mt-2 max-w-xl text-sm text-port-text-muted">
        {loading
          ? 'PortOS is reading the model folders on this machine. On a large library this can take a few minutes. You can leave the page.'
          : 'PortOS does not know yet which models are on this machine.'}
      </p>
      {!loading && (
        <button type="button" onClick={onRun} className="port-btn port-btn-primary mt-4">
          <RefreshCw size={14} /> Check disk again
        </button>
      )}
    </section>
  );
}

const labelsOf = (backends) => backends.map((backend) => BACKEND_LABEL[backend] || backend).join(', ');

const plural = (count, noun) => `${formatCount(count)} ${noun}${count === 1 ? '' : 's'}`;

/**
 * Residency above, the downloaded-model inventory below.
 *
 * `report` is either a live disk scan or the manifest-backed record of it
 * (`inventorySource`), which the server shapes identically on purpose — the rows,
 * their cleanup candidates and their delete actions are built by the same server
 * helpers either way, so this component never needs to know which it is holding
 * beyond the one provenance line it prints. `initializing` covers the brief read
 * of that record, and `loadError` replaces the inventory when that read failed.
 *
 * The count and total never pass for the whole machine while something is missing
 * from them: an unverified record, a folder PortOS could not read and a row of
 * unknown size are each named next to the number.
 */
export default function ModelsPanel({ report, loading, initializing = false, loadError = null, onRunReport, cleanup }) {
  const unverified = report?.inventorySource === 'manifest' && !report.reconciledAt;
  const [source, setSource] = useState(null);
  const [residency, setResidency] = useState(null);
  const candidates = new Map((report?.cleanupCandidates || []).map((item) => [item.id, item]));
  const loaded = useMemo(() => ({
    ollama: new Set((residency?.ollama || []).flatMap((model) => [model.id, model.name]).filter(Boolean)),
    lmstudio: new Set((residency?.lmstudio || []).flatMap((model) => [
      model.id,
      normalizeLmStudioRepo(model.id),
    ]).filter(Boolean)),
  }), [residency]);
  const disabledSources = new Set(report?.disabledSources || []);
  const downloaded = report?.models.downloaded || [];
  const unlisted = report?.models.unlisted || [];
  const unknownSizes = downloaded.filter((model) => !Number.isFinite(model.sizeBytes)).length;
  const totalBytes = report?.models.totals.all;
  const partialTotal = unverified || unlisted.length > 0 || unknownSizes > 0;
  // Counted per store, so the same number can be found on that store's own page.
  const counts = new Map();
  for (const model of downloaded) counts.set(model.backend, (counts.get(model.backend) || 0) + 1);
  const sources = [...counts].sort((a, b) => b[1] - a[1]);
  const activeSource = counts.has(source) ? source : null;
  const stopped = ['ollama', 'lmstudio'].filter((backend) => counts.has(backend)
    && !disabledSources.has(backend)
    && ['backend', 'residency'].some((probe) => report.sourceErrors?.includes(`${backend}-${probe}`)));

  return (
    <div className="space-y-4">
      <MemoryManagement onLoadedModelsChange={setResidency} />

      <DuplicateModelWeights key={report?.generatedAt} duplicates={report?.modelDuplicates} locked={loading || cleanup.locked} onRefresh={onRunReport} />

      {!report ? (loadError || (initializing ? (
        <section className="rounded-2xl border border-port-border bg-port-card px-5 py-7 text-center text-sm text-port-text-muted" role="status">
          Loading the list of downloaded models…
        </section>
      ) : <InventoryEmpty loading={loading} onRun={onRunReport} />)) : (
        <section className="rounded-2xl border border-port-border bg-port-card p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <div className="flex items-center gap-2">
                <HardDrive size={17} className="text-port-accent" />
                <h2 className="font-semibold text-port-text">Downloaded models</h2>
              </div>
              <p className="mt-1 text-sm text-port-text">
                {[
                  plural(downloaded.length, 'item'),
                  Number.isFinite(totalBytes) ? `${partialTotal ? 'at least ' : ''}${formatBytes(totalBytes)}` : 'size unknown',
                  Number.isFinite(totalBytes) && unknownSizes > 0 ? `${formatCount(unknownSizes)} of unknown size` : null,
                ].filter(Boolean).join(' · ')}
              </p>
              {!unverified && (
                <p className="mt-0.5 text-xs text-port-text-muted">Disk checked {timeAgo(report.reconciledAt || report.generatedAt)}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link to="/models/media" className="port-btn port-btn-secondary no-underline">Media models</Link>
              <Link to="/models/llms" className="port-btn port-btn-secondary no-underline">Manage LLMs</Link>
              <button
                type="button"
                onClick={onRunReport}
                disabled={loading || cleanup.locked}
                title="Read the model folders again. Finds models that were installed or deleted outside PortOS."
                className="port-btn port-btn-secondary"
              >
                <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> {loading ? 'Rescanning…' : 'Rescan disk'}
              </button>
            </div>
          </div>

          {unverified && (loading ? (
            <Banner className="mt-4" tone="info" icon={RefreshCw}>
              Checking disk. This list only has models PortOS downloaded until the check finishes.
            </Banner>
          ) : (
            <Banner className="mt-4" tone="warning" icon={AlertTriangle}>
              This list is incomplete: the disk check did not finish, so it only has models PortOS downloaded. Press Rescan disk to try again.
            </Banner>
          ))}
          {unlisted.length > 0 && (
            <Banner className="mt-4" tone="warning" icon={AlertTriangle}>
              PortOS could not read {labelsOf(unlisted)}. Models stored there may be missing from this list and from the total. If the folder is on an external drive, connect it and rescan.
            </Banner>
          )}
          {stopped.length > 0 && (
            <Banner className="mt-4" tone="warning" icon={AlertTriangle}>
              {labelsOf(stopped)} did not answer, so {stopped.length === 1 ? 'its' : 'their'} models cannot be removed from here. <Link to="/models/llms-runtimes" className="underline">Open Runtimes</Link>
            </Banner>
          )}

          {sources.length > 1 && (
            <div role="group" aria-label="Show models from" className="mt-4 flex flex-wrap gap-1.5 pointer-coarse:gap-2">
              {[[null, downloaded.length], ...sources].map(([backend, count]) => (
                <button
                  key={backend || 'all'}
                  type="button"
                  aria-pressed={activeSource === backend}
                  onClick={() => setSource(backend)}
                  className={`rounded px-2.5 py-1 text-xs transition-colors pointer-coarse:min-h-11 ${activeSource === backend ? 'bg-port-accent/20 text-port-accent' : 'bg-port-bg text-port-text-muted hover:text-port-text'}`}
                >
                  {backend ? (BACKEND_LABEL[backend] || backend) : 'All'} ({formatCount(count)})
                </button>
              ))}
            </div>
          )}

          <div className="mt-4 space-y-2">
            {downloaded.length === 0 ? (
              <p className="rounded-xl bg-port-bg/40 p-4 text-sm text-port-text-muted">
                {unlisted.length > 0
                  ? 'No downloaded models were found in the folders PortOS could read.'
                  : 'No downloaded models were found on this machine.'}
              </p>
            ) : downloaded.filter((model) => !activeSource || model.backend === activeSource).map((model) => {
              const reportCandidate = candidates.get(model.id) || {
                ...model,
                label: model.name,
                estimatedBytes: model.sizeBytes,
                action: null,
                manualOnly: true,
              };
              const isLocal = model.backend === 'ollama' || model.backend === 'lmstudio';
              const sourceUnknown = isLocal && residency?.sourceErrors?.includes(model.backend);
              const liveKnown = isLocal && residency != null && !sourceUnknown;
              const liveLoaded = model.backend === 'ollama'
                ? loaded.ollama.has(model.action?.modelId || model.id.replace(/^ollama:/, ''))
                : loaded.lmstudio.has(model.action?.modelId || model.id.replace(/^lmstudio:/, ''))
                  || loaded.lmstudio.has(normalizeLmStudioRepo(model.action?.modelId || model.id));
              const effectiveLoaded = liveKnown ? liveLoaded : Boolean(model.loaded);
              const residencyUnknown = sourceUnknown || (!liveKnown && Boolean(model.residencyUnknown));
              const action = isLocal
                ? (!effectiveLoaded && !residencyUnknown && !model.inventoryUnknown
                    ? (liveKnown ? (model.action || reportCandidate.action) : reportCandidate.action)
                    : null)
                : reportCandidate.action;
              const candidate = isLocal ? {
                ...reportCandidate,
                loaded: effectiveLoaded,
                busy: effectiveLoaded || residencyUnknown,
                manualOnly: !action,
                action,
              } : reportCandidate;
              return (
                <div key={model.id} className="flex flex-col gap-3 rounded-xl bg-port-bg/40 p-3 sm:flex-row sm:items-center">
                  <div className="hidden rounded-lg bg-port-accent/10 p-2 text-port-accent sm:block"><Box size={16} /></div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-gray-200">{model.name}</span>
                      <span className="rounded bg-port-border px-1.5 py-0.5 text-[10px] uppercase text-gray-400">{BACKEND_LABEL[model.backend] || model.backend}</span>
                      {effectiveLoaded && <span className="rounded bg-purple-500/10 px-1.5 py-0.5 text-[10px] uppercase text-purple-300">loaded</span>}
                      {residencyUnknown && <span className="rounded bg-port-warning/10 px-1.5 py-0.5 text-[10px] uppercase text-port-warning">status unknown</span>}
                      {model.unmanaged && <span className="rounded bg-port-warning/10 px-1.5 py-0.5 text-[10px] uppercase text-port-warning" title="Large weights outside the Hugging Face cache; PortOS cannot re-download, move or track them">unmanaged</span>}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-gray-500">
                      {[model.detail === model.name ? null : model.detail, provenanceLabel(model)].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="mr-auto text-sm font-semibold tabular-nums text-port-text">
                      {Number.isFinite(model.sizeBytes) ? `${model.sizeIsEstimate ? '≈' : ''}${formatBytes(model.sizeBytes)}` : 'Size unavailable'}
                    </div>
                    {model.sourcePrune && (
                      cleanup.isPruneConfirming?.(model.id) ? (
                        <ConfirmButtonPair
                          prompt="Prune source?"
                          confirmText="Prune source"
                          busyText="Pruning"
                          busy={cleanup.busyId === `${model.id}:source` || cleanup.locked}
                          ariaLabel={`Confirm prune of source weights for ${model.name}`}
                          onConfirm={() => cleanup.confirmPrune(model)}
                          onCancel={cleanup.cancel}
                        />
                      ) : (
                        <button
                          type="button"
                          onClick={() => cleanup.requestPrune(model.id)}
                          disabled={cleanup.locked}
                          className="inline-flex min-h-[36px] pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-port-border px-2.5 py-1.5 text-xs text-gray-200 transition-colors hover:bg-port-border/40 disabled:opacity-50"
                        >
                          Prune source
                        </button>
                      )
                    )}
                    <CleanupControl
                      candidate={candidate}
                      busy={cleanup.busyId === candidate.id}
                      disabled={cleanup.locked}
                      confirming={cleanup.isConfirming(candidate.id)}
                      onRequest={() => cleanup.request(candidate.id)}
                      onCancel={cleanup.cancel}
                      onConfirm={() => cleanup.confirm(candidate)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <p className="mt-3 text-[11px] text-gray-600">≈ Size is an upper-bound estimate when model tags may share underlying layers.</p>
        </section>
      )}
    </div>
  );
}
