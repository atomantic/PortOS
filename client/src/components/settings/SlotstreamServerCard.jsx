import { useState } from 'react';
import { HardDrive, Download, X } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ProgressBar from '../ui/ProgressBar';
import { formatBytes } from '../../lib/formatters';
import { PORTS } from '../../lib/ports.js';
import Pm2ServerCard, { PM2_CARD_BTN_CLASS } from './Pm2ServerCard.jsx';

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

const validateSlotstreamPort = (port) => (
  port === 11434 ? 'Port 11434 is reserved for Ollama. Choose another port.' : ''
);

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
            className={`${PM2_CARD_BTN_CLASS} bg-port-warning/20 hover:bg-port-warning/30 text-port-warning shrink-0`}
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
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [exiting, setExiting] = useState(null);
  const [downloadModel, setDownloadModel] = useState('');
  const [memoryGb, setMemoryGb] = useState('');
  const [badMemoryInput, setBadMemoryInput] = useState(false);

  const cached = status?.cachedModels || [];
  const checkpointRows = [...(status?.cachedModelRows || [])];
  if (exiting && !checkpointRows.some((row) => row.id === exiting.row.id)) {
    checkpointRows.splice(exiting.index, 0, exiting.row);
  }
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

  const trimmedMemoryGb = memoryGb.trim();
  const parsedMemoryGb = trimmedMemoryGb === '' ? null : Number(trimmedMemoryGb);
  const invalidMemory = badMemoryInput || (
    parsedMemoryGb !== null
    && (!Number.isFinite(parsedMemoryGb) || parsedMemoryGb < 6 || parsedMemoryGb > 512)
  );
  const memoryError = invalidMemory
    ? 'Enter a number from 6 to 512 GB, or leave blank to auto-size.'
    : '';

  const buildLaunchPayload = ({ model, port }) => ({
    model: model || null,
    ...(port !== null ? { port } : {}),
    ...(!invalidMemory && parsedMemoryGb !== null ? { memoryGb: parsedMemoryGb } : {}),
  });

  return (
    <Pm2ServerCard
      runtimeId="slotstream"
      runtimeName="Slotstream"
      icon={HardDrive}
      title="Slotstream (SSD-streaming MoE)"
      description="Slotstream runs a mixture-of-experts checkpoint larger than this Mac's RAM by keeping a small dense trunk resident and streaming experts from SSD into a fixed cache. Cache size trades speed against memory and never changes output. PortOS runs it as a managed background service on a dedicated local port (never 11434, which is reserved for Ollama)."
      banner={plan && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs bg-port-bg border border-port-border rounded-lg px-3 py-2">
          <p><span className="text-gray-500">Target</span> <span className="text-white">{plan.targetGb} GB{plan.auto ? ' (auto)' : ''}</span></p>
          <p><span className="text-gray-500">Expected peak</span> <span className="text-white">{plan.expectedPeakGb} GB</span></p>
          <p><span className="text-gray-500">Warm decode</span> <span className="text-white">~{plan.expectedWarmDecodeToks} tok/s</span></p>
        </div>
      )}
      status={status}
      loading={loading}
      busy={busy}
      actionInProgress={actionInProgress}
      defaultPort={PORTS.SLOTSTREAM}
      notInstalledTitle="Slotstream was not detected on this machine."
      notInstalledDescription="Installs the Apple Silicon release managed by PortOS. Model weights download only on request."
      runningDetails={status?.config?.memoryGb && (
        <p><span className="text-gray-500">Memory cap:</span> <code className="text-gray-300">{status.config.memoryGb} GB</code></p>
      )}
      emptyCacheMessage="No checkpoint is ready to serve. Choose one below and select Download checkpoint."
      autoCheckpointLabel="Auto — first checkpoint in the cache"
      portHelp="Dedicated loopback port. Never 11434."
      validatePort={validateSlotstreamPort}
      extraLaunchInvalid={invalidMemory}
      extraLaunchFields={(
        <div className="space-y-1">
          <label htmlFor="slotstream-memory" className="block text-xs text-gray-400">Memory cap (GB)</label>
          <input
            id="slotstream-memory"
            aria-describedby="slotstream-memory-help"
            aria-invalid={invalidMemory}
            type="number"
            min={6}
            max={512}
            step="any"
            value={memoryGb}
            placeholder={plan ? String(plan.targetGb) : 'auto'}
            onChange={(e) => setMemoryGb(e.target.value)}
            onInput={(e) => setBadMemoryInput(e.currentTarget.validity.badInput)}
            className="w-full bg-port-card border border-port-border rounded px-2 py-1.5 text-xs text-white"
          />
          <p id="slotstream-memory-help" className={`text-[11px] ${invalidMemory ? 'text-port-warning' : 'text-gray-500'}`}>
            {memoryError || "Empty = auto-size from this Mac's RAM."}
          </p>
        </div>
      )}
      formatCacheError={(err) => `Couldn't read Slotstream's model cache (${err}).`}
      launchNote="Slotstream starts on demand when a request needs it. You can also start it now with a cached checkpoint; its idle window (set under Local Runtime Servers) stops it again. Neither path downloads weights."
      emptyCacheSaveTitle="Add a checkpoint first — a start never fetches weights"
      onSeedLaunch={(launch) => {
        setMemoryGb(launch.memoryGb == null ? '' : String(launch.memoryGb));
        setBadMemoryInput(false);
      }}
      buildStartPayload={buildLaunchPayload}
      buildSavePayload={buildLaunchPayload}
      onRefresh={onRefresh}
      onSaveLaunch={onSaveLaunch}
      onStart={onStart}
      onStop={onStop}
      onInstall={onInstall}
      onUninstall={onUninstall}
    >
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
                          className={`${PM2_CARD_BTN_CLASS} border border-port-error/30 text-port-error hover:bg-port-error/10`}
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
              className={`port-btn port-btn-tint ${PM2_CARD_BTN_CLASS} shrink-0`}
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
    </Pm2ServerCard>
  );
}
