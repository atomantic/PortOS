import { useMemo, useState } from 'react';
import { AlertTriangle, Box, Download, HardDrive, RefreshCw } from 'lucide-react';
import { Link } from '../../lib/router/index.js';
import DuplicateModelWeights from './DuplicateModelWeights.jsx';
import MemoryManagement from '../settings/MemoryManagement.jsx';
import Banner from '../ui/Banner.jsx';
import CleanupControl from '../system-resources/CleanupControl.jsx';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import { formatBytes, timeAgo } from '../../utils/formatters.js';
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
    <section className="rounded-2xl border border-dashed border-port-accent/40 bg-port-accent/5 px-5 py-7 text-center">
      <Download className="mx-auto mb-3 text-port-accent" size={25} />
      <h3 className="font-semibold text-white">Inventory downloaded models</h3>
      <p className="mx-auto mt-2 max-w-xl text-sm text-gray-400">
        Nothing has been tracked yet. Scan Hugging Face, LoRA, Ollama, and LM Studio storage once — after that PortOS keeps the list current as you install and remove models.
      </p>
      <button
        type="button"
        onClick={onRun}
        disabled={loading}
        className="mt-4 inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-port-accent px-4 py-2 text-sm font-medium text-white hover:bg-port-accent/80 disabled:opacity-50"
      >
        <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
        {loading ? 'Scanning…' : 'Run model inventory'}
      </button>
    </section>
  );
}

/**
 * Residency above, the downloaded-model inventory below.
 *
 * `report` is either a live disk scan or the manifest-backed record of it
 * (`inventorySource`), which the server shapes identically on purpose — the rows,
 * their cleanup candidates and their delete actions are built by the same server
 * helpers either way, so this component never needs to know which it is holding
 * beyond the one provenance line it prints. `initializing` covers the brief read
 * of that record: without it the run-the-inventory prompt flashes on every visit
 * to an install that has one.
 */
export default function ModelsPanel({ report, loading, initializing = false, onRunReport, cleanup }) {
  const fromManifest = report?.inventorySource === 'manifest';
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
  const modelSourceErrors = (report?.sourceErrors || []).filter((source) => (
    source.startsWith('ollama')
    || source.startsWith('lmstudio')
    || source === 'huggingface'
    || source === 'loras'
  ) && ![...disabledSources].some((backend) => source === backend || source.startsWith(`${backend}-`)));

  return (
    <div className="space-y-4">
      <MemoryManagement onLoadedModelsChange={setResidency} />

      <DuplicateModelWeights key={report?.generatedAt} duplicates={report?.modelDuplicates} locked={loading || cleanup.locked} onRefresh={onRunReport} />

      {!report ? (initializing ? (
        <section className="rounded-2xl border border-port-border bg-port-card px-5 py-7 text-center text-sm text-gray-500" role="status">
          Loading tracked model inventory…
        </section>
      ) : <InventoryEmpty loading={loading} onRun={onRunReport} />) : (
        <section className="rounded-2xl border border-port-border bg-port-card p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex items-center gap-2">
                <HardDrive size={17} className="text-port-accent" />
                <h3 className="font-semibold text-white">Downloaded model inventory</h3>
              </div>
              <p className="mt-1 text-xs text-gray-500">
                {report.models.downloaded.length} item{report.models.downloaded.length === 1 ? '' : 's'} · {Number.isFinite(report.models.totals.all) ? formatBytes(report.models.totals.all) : 'size unavailable'}
                {' · '}
                {fromManifest
                  // A manifest with no `reconciledAt` is the reachable state where
                  // PortOS recorded installs but no scan has ever corroborated them
                  // against the disk. "last verified never" is accurate but reads
                  // like a defect; name the state instead.
                  ? (report.reconciledAt ? `tracked, last verified ${timeAgo(report.reconciledAt)}` : 'tracked, not yet verified against disk')
                  : `scanned ${timeAgo(report.generatedAt)}`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link to="/models/media" className="min-h-[36px] rounded-lg border border-port-border px-3 py-2 text-xs text-gray-300 hover:bg-port-border/40">Media models</Link>
              <Link to="/models/llms" className="min-h-[36px] rounded-lg border border-port-border px-3 py-2 text-xs text-gray-300 hover:bg-port-border/40">Manage LLMs</Link>
              <button
                type="button"
                onClick={onRunReport}
                disabled={loading || cleanup.locked}
                title="Rescan the model stores on disk and reconcile the tracked list — picks up models installed or deleted outside PortOS"
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-xs text-gray-300 hover:bg-port-border/40 disabled:opacity-50"
              >
                <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> {loading ? 'Rescanning…' : 'Rescan disk'}
              </button>
            </div>
          </div>

          {modelSourceErrors.length > 0 && (
            <Banner className="mt-4" tone="warning" icon={AlertTriangle}>
              Some model sources are unavailable: {modelSourceErrors.join(', ')}. Visible rows may be partial, and uncertain models cannot be removed.
            </Banner>
          )}

          <div className="mt-4 space-y-2">
            {report.models.downloaded.length === 0 ? (
              <p className="rounded-xl bg-port-bg/40 p-4 text-sm text-gray-500">
                {modelSourceErrors.length > 0
                  ? 'No model inventory is available from the sources that responded.'
                  : 'No downloaded models were found in the known stores.'}
              </p>
            ) : report.models.downloaded.map((model) => {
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
                  <div className="rounded-lg bg-port-accent/10 p-2 text-port-accent"><Box size={16} /></div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-gray-200">{model.name}</span>
                      <span className="rounded bg-port-border px-1.5 py-0.5 text-[10px] uppercase text-gray-400">{BACKEND_LABEL[model.backend] || model.backend}</span>
                      {effectiveLoaded && <span className="rounded bg-purple-500/10 px-1.5 py-0.5 text-[10px] uppercase text-purple-300">loaded</span>}
                      {residencyUnknown && <span className="rounded bg-port-warning/10 px-1.5 py-0.5 text-[10px] uppercase text-port-warning">status unknown</span>}
                      {model.unmanaged && <span className="rounded bg-port-warning/10 px-1.5 py-0.5 text-[10px] uppercase text-port-warning" title="Large weights outside the Hugging Face cache; PortOS cannot re-download, move or track them">unmanaged</span>}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-gray-500">
                      {[model.detail, provenanceLabel(model)].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <div className="text-sm font-semibold tabular-nums text-white">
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
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-border px-2.5 py-1.5 text-xs text-gray-200 transition-colors hover:bg-port-border/40 disabled:opacity-50"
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
              );
            })}
          </div>
          <p className="mt-3 text-[11px] text-gray-600">≈ Size is an upper-bound estimate when model tags may share underlying layers.</p>
        </section>
      )}
    </div>
  );
}
