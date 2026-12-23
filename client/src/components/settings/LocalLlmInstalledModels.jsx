import { useMemo } from 'react';
import { Link } from '../../lib/router/index.js';
import { AlertTriangle, ArrowRightLeft, FlaskConical, RefreshCw, Trash2 } from '../icons';
import { localLlmBackendLabel } from '../../lib/localLlmBackends.js';
import { localLlmTargetKey } from '../../lib/localLlmTargetKey.js';
import { formatBytes, formatContextLength } from '../../lib/formatters.js';
import BrailleSpinner from '../BrailleSpinner.jsx';
import CapabilityBadges from '../models/CapabilityBadges.jsx';
import ModelScanBadge from '../models/ModelScanBadge.jsx';
import { scanTargetFromModelId } from '../../lib/modelScanKey.js';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';

const redownloadInstallId = (model, backend) => {
  if (backend !== 'lmstudio') return model.id;
  if (/@/.test(model.id || '')) return model.id;
  return model?.quantization ? `${model.id}@${model.quantization}` : null;
};

export default function LocalLlmInstalledModels({
  actionInProgress,
  backend,
  busy,
  cancelDelete,
  compareTargets,
  confirmDelete,
  install,
  isConfirmingDelete,
  models,
  onCompare,
  onToggleCompare,
  remove,
  requestDelete,
}) {
  const compareTargetKeys = useMemo(
    () => new Set(compareTargets.map(localLlmTargetKey)),
    [compareTargets],
  );

  const knownBytes = models.reduce((sum, model) => sum + (Number.isFinite(model.size) ? model.size : 0), 0);
  const total = `${models.every((model) => Number.isFinite(model.size)) ? '' : 'at least '}${formatBytes(knownBytes)}`;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h3 className="text-xs font-medium text-port-text-muted">Installed on {localLlmBackendLabel(backend)} ({models.length}){knownBytes > 0 ? ` · ${total}` : ''}</h3>
        {compareTargets.length === 0 && models.length > 1 && (
          <span className="text-xs text-port-text-muted">Tick models to compare them</span>
        )}
        {compareTargets.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-500">{compareTargets.length} selected</span>
            <button
              onClick={onCompare}
              disabled={compareTargets.length < 2}
              className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded disabled:opacity-50 flex items-center gap-1"
            >
              <ArrowRightLeft size={12} />
              Compare selected
            </button>
          </div>
        )}
      </div>
      {models.length === 0 ? (
        <p className="text-sm text-port-text-muted">No models installed yet. <Link to="/models/llms?source=recommended" className="text-port-accent hover:underline">See what PortOS recommends for this machine</Link></p>
      ) : models.map((model) => {
        const redownloadId = redownloadInstallId(model, backend);
        return (
          <div key={model.id} className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 bg-port-bg border border-port-border rounded-lg p-3">
            <div className="flex items-start gap-3 min-w-0 flex-1">
              <label className="shrink-0 flex items-center justify-center pt-0.5 pointer-coarse:pt-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11" title={`Include ${model.name || model.id} in a comparison`}>
                <input
                  type="checkbox"
                  checked={compareTargetKeys.has(localLlmTargetKey({ backend, modelId: model.id }))}
                  onChange={() => onToggleCompare(backend, model.id)}
                  className="h-4 w-4 accent-port-accent"
                  aria-label={`Select ${model.name || model.id} for comparison`}
                />
              </label>
              <div className="min-w-0 flex-1">
                <div className="text-sm text-white break-all">{model.name}</div>
                {model.reducedSafeguards && (
                  <p className="flex gap-1 text-xs text-port-warning" role="note"><AlertTriangle size={14} className="shrink-0" aria-hidden="true" />{model.warning}</p>
                )}
                <div className="text-xs text-gray-500 break-words">
                  {[
                    model.params,
                    model.quantization,
                    model.family,
                    formatContextLength(model.contextLength),
                    model.size != null ? formatBytes(model.size) : null,
                  ].filter(Boolean).join(' · ')}
                </div>
                {(model.capabilities || []).length > 0 && (
                  <div className="flex items-center gap-1 flex-wrap mt-1">
                    <CapabilityBadges capabilities={model.capabilities} showLabels />
                  </div>
                )}
                <div className="mt-1 flex">
                  <ModelScanBadge target={scanTargetFromModelId(backend, model.id)} request={{ backend, modelId: model.id }} />
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0 justify-end flex-wrap">
              {!(model.capabilities?.length === 1 && model.capabilities[0] === 'embeddings') && <Link
                to={`/local-llm/playground?backend=${encodeURIComponent(backend)}&model=${encodeURIComponent(model.id)}`}
                className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs bg-port-accent-2/15 hover:bg-port-accent-2/25 text-port-accent-2 rounded flex items-center gap-1 shrink-0 no-underline"
                title={`Chat with ${model.name || model.id}`}
              >
                <FlaskConical size={12} />
                Chat
              </Link>}
              {redownloadId && (
                <button
                  onClick={() => install(redownloadId, { force: true })}
                  disabled={busy}
                  title="Pull this build again. Updated GGUF files keep the same name, so an existing install will not refresh until you redownload."
                  className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded disabled:opacity-50 flex items-center gap-1 shrink-0"
                  aria-label={`Redownload ${model.name || model.id}`}
                >
                  {actionInProgress === `install-${redownloadId}` ? <BrailleSpinner /> : <RefreshCw size={12} />}
                  Redownload
                </button>
              )}
              {isConfirmingDelete(model.id) ? (
                <ConfirmButtonPair
                  prompt="Delete?"
                  confirmIcon={Trash2}
                  busy={busy}
                  className="shrink-0"
                  onConfirm={() => confirmDelete(() => remove(model.id))}
                  onCancel={cancelDelete}
                />
              ) : (
                <button
                  onClick={() => requestDelete(model.id)}
                  disabled={busy}
                  className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs bg-port-error/20 hover:bg-port-error/40 text-port-error rounded disabled:opacity-50 flex items-center gap-1 shrink-0"
                  aria-label={`Delete ${model.name}`}
                >
                  {actionInProgress === `delete-${model.id}` ? <BrailleSpinner /> : <Trash2 size={12} />}
                  Delete
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
