import { useEffect, useState } from 'react';
import { HardDrive, RefreshCw, Save, Square, Download, Terminal, X } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ProgressBar from '../ui/ProgressBar';
import { formatBytes } from '../../lib/formatters';
import { PORTS } from '../../lib/ports.js';
import RuntimeLogDisclosure from './RuntimeLogDisclosure.jsx';

/**
 * Slotstream launcher — the same shape as the MTPLX launcher above it: a PM2
 * process (`portos-slotstream`) PortOS starts, stops, logs, and can idle-stop.
 *
 * Weights are a later, explicit user action. A start never fetches them — but
 * the download IS in the app, from the picker below, because the alternative
 * was telling the user to hand-assemble a 100 GB+ checkpoint directory in the
 * middle of a lifecycle PortOS manages end to end. The memory plan (target /
 * peak / warm decode) is shown here rather than hidden, and an explicit
 * memory-cap override is saved onto the launch line an on-demand start replays.
 */

const btnClass = 'flex items-center gap-1.5 px-2.5 py-1.5 pointer-coarse:min-h-11 text-xs font-medium rounded-lg transition-colors disabled:opacity-50';

/**
 * A download reports byte counters as soon as the first shard moves; the
 * resolving pass before that has none, which is the shared bar's indeterminate
 * case rather than a misleading 0%.
 */
function DownloadProgress({ download, onCancel, cancelling }) {
  const { received = 0, total = 0, message } = download;
  const pct = total > 0 ? (received / total) * 100 : null;
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">
          <ProgressBar percent={pct} track="border" label={`Downloading ${download.model || 'checkpoint'}`} />
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            disabled={cancelling}
            className={`${btnClass} bg-port-warning/20 hover:bg-port-warning/30 text-port-warning shrink-0`}
            title="Stop this transfer — what has landed is kept, so downloading again resumes"
          >
            {cancelling ? <BrailleSpinner /> : <X size={13} />}
            Cancel
          </button>
        )}
      </div>
      <p className="text-[11px] text-gray-500">
        {pct === null
          ? (message || 'Downloading…')
          : `${formatBytes(received)} of ${formatBytes(total)} (${Math.round(pct)}%)`}
      </p>
    </div>
  );
}

export default function SlotstreamServerCard({
  status,
  loading,
  busy,
  actionInProgress,
  onRefresh,
  onSaveLaunch,
  onStart,
  onStop,
  onInstall,
  onUninstall,
  onDownloadModel,
  onCancelDownload,
  cancelling,
  onRemoveModel,
  download,
}) {
  const [model, setModel] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [exiting, setExiting] = useState(null);
  const [downloadModel, setDownloadModel] = useState('');
  const [port, setPort] = useState('');
  const [memoryGb, setMemoryGb] = useState('');
  const [seeded, setSeeded] = useState(false);

  // Seed the form from the saved launch line ONCE the status arrives.
  // Without this the memory cap the user saved is invisible on the next visit,
  // and re-saving after any other edit silently drops it — `launchPayload`
  // omits an empty field. Guarded by `seeded` rather than keyed on `status`, so
  // a refresh mid-edit does not overwrite what the user is typing.
  const launch = status?.launch;
  useEffect(() => {
    if (seeded || !launch) return;
    setModel(launch.model || '');
    setPort(launch.port == null ? '' : String(launch.port));
    setMemoryGb(launch.memoryGb == null ? '' : String(launch.memoryGb));
    setSeeded(true);
  }, [launch, seeded]);

  const cached = status?.cachedModels || [];
  const checkpointRows = [...(status?.cachedModelRows || [])];
  if (exiting && !checkpointRows.some((row) => row.id === exiting.row.id)) {
    checkpointRows.splice(exiting.index, 0, exiting.row);
  }
  const selectedModel = model;
  const portError = port && Number(port) === 11434
    ? 'Port 11434 is reserved for Ollama. Choose another port.'
    : '';
  const emptyCache = Boolean(status?.installed) && cached.length === 0 && !status?.cacheError;
  const external = status?.running && status?.managed === false;
  const plan = status?.memoryPlan;
  const catalog = status?.catalog || [];
  const downloading = Boolean(download);
  const selectedEntry = catalog.find((entry) => entry.id === downloadModel) || null;
  // Mirrors the server's 409 guard: re-downloading rewrites the directory
  // Slotstream is serving. An unknown served model (no config) is treated as
  // possibly the selected one, as the Remove button does.
  const downloadServed = Boolean(
    status?.running && selectedEntry
      && (!status.config?.model || status.config.model === selectedEntry.repo.replace('/', '__')),
  );

  const launchPayload = () => ({
    model: selectedModel || null,
    ...(port ? { port: Number(port) } : {}),
    ...(memoryGb ? { memoryGb: Number(memoryGb) } : {}),
  });

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <HardDrive size={16} className="text-port-accent" />
          <h2 className="text-sm font-medium text-gray-300">Slotstream (SSD-streaming MoE)</h2>
        </div>
        <button
          onClick={onRefresh}
          disabled={loading}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-white transition-colors"
          title="Refresh Slotstream status"
          aria-label="Refresh Slotstream status"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      <p className="text-xs text-gray-400 leading-relaxed">
        Slotstream runs a mixture-of-experts checkpoint larger than this Mac&apos;s RAM by keeping a small dense trunk resident and streaming experts from SSD into a fixed cache. Cache size trades speed against memory and never changes output. PortOS manages it as a PM2 process on a dedicated loopback port — never 11434, which is a PortOS-managed Ollama.
      </p>

      {plan && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs bg-port-bg border border-port-border rounded-lg px-3 py-2">
          <p><span className="text-gray-500">Target</span> <span className="text-white">{plan.targetGb} GB{plan.auto ? ' (auto)' : ''}</span></p>
          <p><span className="text-gray-500">Expected peak</span> <span className="text-white">{plan.expectedPeakGb} GB</span></p>
          <p><span className="text-gray-500">Warm decode</span> <span className="text-white">~{plan.expectedWarmDecodeToks} tok/s</span></p>
        </div>
      )}

      {!status ? (
        <p className="text-xs text-gray-500">Checking for Slotstream…</p>
      ) : status.supported === false ? (
        <p className="text-xs text-gray-500">{status.unsupportedReason || 'Slotstream runs only on macOS with Apple Silicon.'}</p>
      ) : !status.installed ? (
        <div className="bg-port-warning/10 border border-port-warning/30 rounded-lg p-3 text-xs text-port-warning flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="font-semibold">Slotstream was not detected on this machine.</p>
            <p className="text-gray-300">Installs the Apple Silicon release into ~/.slotstream/bin. Does not download model weights.</p>
          </div>
          <button onClick={onInstall} disabled={busy} className={`${btnClass} bg-port-accent/20 hover:bg-port-accent/30 text-port-accent shrink-0`}>
            {actionInProgress === 'runtime-install-slotstream' ? <BrailleSpinner /> : <Download size={13} />}
            Install Slotstream
          </button>
        </div>
      ) : status.running ? (
        <div className="bg-port-bg border border-port-success/30 rounded-lg p-3 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="text-xs text-gray-300 space-y-1">
              <p><span className="text-gray-500">Endpoint:</span> <code className="text-port-success">{status.endpoint}</code></p>
              {status.config?.model && (
                <p><span className="text-gray-500">Model:</span> <code className="text-gray-300">{status.config.model}</code></p>
              )}
              {status.config?.memoryGb && (
                <p><span className="text-gray-500">Memory cap:</span> <code className="text-gray-300">{status.config.memoryGb} GB</code></p>
              )}
              {external && (
                <p className="text-blue-300">Started outside PortOS — stop it where you started it.</p>
              )}
            </div>
            {!external && (
              <button onClick={onStop} disabled={busy} className={`${btnClass} bg-port-warning/20 hover:bg-port-warning/30 text-port-warning shrink-0`}>
                {actionInProgress === 'runtime-stop-slotstream' ? <BrailleSpinner /> : <Square size={13} />}
                Stop Slotstream
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="bg-port-bg border border-port-border rounded-lg p-3 space-y-3">
          {emptyCache ? (
            <p className="text-xs text-port-warning">
              No checkpoint is ready to serve. Choose one below and select Download checkpoint.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label htmlFor="slotstream-model" className="block text-xs text-gray-400">Checkpoint</label>
                <select
                  id="slotstream-model"
                  value={selectedModel}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full bg-port-card border border-port-border rounded px-2 py-1.5 text-xs text-white"
                >
                  <option value="">Auto — first checkpoint in the cache</option>
                  {model && !cached.includes(model) && <option value={model}>{model} (saved)</option>}
                  {cached.map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="slotstream-port" className="block text-xs text-gray-400">Port</label>
                <input
                  id="slotstream-port"
                  aria-describedby="slotstream-port-help"
                  aria-invalid={Boolean(portError)}
                  type="number"
                  value={port}
                  placeholder={String(status?.port ?? PORTS.SLOTSTREAM)}
                  onChange={(e) => setPort(e.target.value)}
                  className="w-full bg-port-card border border-port-border rounded px-2 py-1.5 text-xs text-white"
                />
                <p id="slotstream-port-help" className={`text-[11px] ${portError ? 'text-port-warning' : 'text-gray-500'}`}>
                  {portError || 'Dedicated loopback port. Never 11434.'}
                </p>
              </div>
              <div className="space-y-1">
                <label htmlFor="slotstream-memory" className="block text-xs text-gray-400">Memory cap (GB)</label>
                <input
                  id="slotstream-memory"
                  aria-describedby="slotstream-memory-help"
                  type="number"
                  min="6"
                  value={memoryGb}
                  placeholder={plan ? String(plan.targetGb) : 'auto'}
                  onChange={(e) => setMemoryGb(e.target.value)}
                  className="w-full bg-port-card border border-port-border rounded px-2 py-1.5 text-xs text-white"
                />
                <p id="slotstream-memory-help" className="text-[11px] text-gray-500">Empty = auto-size from this Mac&apos;s RAM.</p>
              </div>
            </div>
          )}
          {status?.cacheError && (
            <p role="status" className="text-xs text-gray-500">Couldn&apos;t read Slotstream&apos;s model cache ({status.cacheError}).</p>
          )}
          <p className="text-[11px] text-gray-500">
            Slotstream starts on demand when a request needs it. You can also start it now with a cached checkpoint; its idle window (set under Local Runtime Servers) stops it again. Neither path downloads weights.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {!emptyCache && onStart && (
              <button
                type="button"
                onClick={() => onStart(launchPayload())}
                disabled={busy || Boolean(portError)}
                className={`${btnClass} bg-port-success/20 hover:bg-port-success/30 text-port-success`}
                title="Start Slotstream with the cached checkpoint; no weights are downloaded"
              >
                {actionInProgress === 'runtime-start-slotstream' ? <BrailleSpinner /> : <Terminal size={13} />}
                Start Slotstream
              </button>
            )}
            <button
              type="button"
              onClick={() => onSaveLaunch(launchPayload())}
              disabled={busy || emptyCache || Boolean(portError)}
              className={`${btnClass} bg-port-accent/20 hover:bg-port-accent/30 text-port-accent`}
              title={emptyCache ? 'Add a checkpoint first — a start never fetches weights' : 'Remember these options for the next on-demand start'}
            >
              {actionInProgress === 'runtime-save-slotstream-launch' ? <BrailleSpinner /> : <Save size={13} />}
              Save configuration
            </button>
          </div>
        </div>
      )}

      {status?.canUninstall && onUninstall && (
        <button type="button" onClick={onUninstall} disabled={busy} className={`${btnClass} border border-port-border text-port-warning`}>
          Uninstall Slotstream
        </button>
      )}

      {checkpointRows.length > 0 && (
        <div className="space-y-2" tabIndex={-1}>
          <h3 className="text-xs font-medium text-gray-300">Cached checkpoints</h3>
          <div role="list">
            {checkpointRows.map((row, index) => {
              const serving = status?.running && (!status.config?.model || status.config.model === row.id);
              const removing = exiting?.row.id === row.id;
              const disabled = busy || downloading || serving || Boolean(exiting);
              return (
                <CollapsibleListItem key={row.id} role="listitem" removing={removing} onExited={() => setExiting(null)}>
                  <div className="bg-port-bg border border-port-border rounded-lg px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs text-white break-all">{row.id}</p>
                        <p className="text-[11px] text-gray-400">
                          {row.sizeBytes == null ? 'Size unavailable' : formatBytes(row.sizeBytes)}
                          {row.linked ? ' · Linked checkpoint' : ''}
                          {!cached.includes(row.id) ? ' · Incomplete' : ''}
                        </p>
                      </div>
                      {onRemoveModel && (
                        <button
                          type="button"
                          onClick={() => setConfirmRemove(row.id)}
                          disabled={disabled}
                          className={`${btnClass} border border-port-error/30 text-port-error hover:bg-port-error/10`}
                          aria-label={`Remove ${row.id}`}
                          title={serving ? 'Stop Slotstream before removing this checkpoint' : undefined}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                    {confirmRemove === row.id && (
                      <InlineConfirmRow
                        className="mt-2"
                        question={row.linked ? 'Remove this link and keep the original files?' : 'Delete these checkpoint files from disk?'}
                        confirmText="Remove checkpoint"
                        confirmDisabled={disabled}
                        onCancel={() => setConfirmRemove(null)}
                        onConfirm={() => onRemoveModel(row.id, () => {
                          setExiting({ row, index });
                          setConfirmRemove(null);
                        })}
                      />
                    )}
                  </div>
                </CollapsibleListItem>
              );
            })}
          </div>
        </div>
      )}

      {status?.installed && status?.supported !== false && catalog.length > 0 && onDownloadModel && (
        <div className="bg-port-bg border border-port-border rounded-lg p-3 space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2 sm:items-end">
            <div className="space-y-1">
              <label htmlFor="slotstream-download" className="block text-xs text-gray-400">Add a checkpoint</label>
              <select
                id="slotstream-download"
                value={downloadModel}
                onChange={(e) => setDownloadModel(e.target.value)}
                className="w-full bg-port-card border border-port-border rounded px-2 py-1.5 text-xs text-white"
              >
                <option value="">Choose a mixture-of-experts checkpoint…</option>
                {catalog.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label} — {entry.params}, ~{formatBytes(entry.approxBytes)}
                  </option>
                ))}
              </select>
            </div>
            <button
              onClick={() => onDownloadModel(downloadModel)}
              disabled={busy || downloading || !downloadModel || downloadServed}
              className={`${btnClass} bg-port-accent/20 hover:bg-port-accent/30 text-port-accent shrink-0`}
              title={downloadServed
                ? 'Stop Slotstream before re-downloading the checkpoint it is serving'
                : 'Check the size and free disk, then download this checkpoint'}
            >
              {actionInProgress === 'slotstream-download' ? <BrailleSpinner /> : <Download size={13} />}
              Download checkpoint
            </button>
          </div>
          {selectedEntry && (
            <p className="text-[11px] text-gray-500">{selectedEntry.note}</p>
          )}
          <p className="text-[11px] text-gray-500">
            Streaming only pays off on a mixture-of-experts checkpoint, where a few experts per token are read from SSD — so this is a curated list, not a Hugging Face search. PortOS shows the size and free disk before the transfer starts.
          </p>
          {download && (
            <DownloadProgress
              download={download}
              onCancel={onCancelDownload ? () => onCancelDownload(download.model) : null}
              cancelling={cancelling}
            />
          )}
        </div>
      )}

      <RuntimeLogDisclosure logs={status?.recentLogs} />
    </div>
  );
}
