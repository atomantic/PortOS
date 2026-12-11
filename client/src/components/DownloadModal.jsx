// Displays download progress, errors, and file actions with download, progress, onSave, and onClose.

import Modal from './ui/Modal.jsx';
import ProgressBar from './ui/ProgressBar.jsx';
import { SHARE_SHEET_MAX_BYTES, assetDownloadUrl } from '../lib/standaloneDownload.js';
import { formatBytes } from '../lib/formatters.js';

export default function DownloadModal({ download, file, error, sharing, progress, tooLarge, onClose, onSave }) {
  const preparing = !file && !error && !tooLarge;
  const percent = progress?.total ? (progress.received / progress.total) * 100 : null;
  const progressText = progress?.received > 0
    ? (progress.total ? `${formatBytes(progress.received)} of ${formatBytes(progress.total)}` : `${formatBytes(progress.received)} loaded`)
    : undefined;
  const statusText = file ? 'Ready. Tap Save, then choose Save Video or Save to Files.'
    : tooLarge ? `This file is ${tooLarge.bytes ? formatBytes(tooLarge.bytes) : `over ${formatBytes(SHARE_SHEET_MAX_BYTES)}`}, too big for the phone's save sheet. Tap Browser download to save it directly.`
    : error ? 'Use the browser download or close and try again.'
    : `Loading the file onto this device${percent == null ? '…' : ` (${Math.floor(percent)}%)`}`;

  return (
    <Modal open onClose={onClose} ariaLabel="Save download" size="sm" usePortal zIndexClassName="z-[60]"
      panelClassName="bg-port-card border border-port-border rounded-xl p-4 space-y-3">
      <h2 className="text-lg font-semibold">Save download</h2>
      <p className="text-sm break-all">{download.filename}</p>
      <p role="status" className="text-sm text-port-text-muted">{statusText}</p>
      {preparing && (
        <div className="space-y-1">
          <ProgressBar percent={percent} label="Download progress" valueText={progressText} />
          {progress?.received > 0 && <p className="text-xs text-port-text-muted">{progressText}</p>}
        </div>
      )}
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        {!tooLarge && (
          <button type="button" disabled={!file || sharing} onClick={onSave}
            className="min-h-[44px] rounded bg-port-accent text-port-bg px-4 disabled:opacity-50">
            {sharing ? 'Saving…' : 'Save'}
          </button>
        )}
        <button type="button" onClick={onClose} className="min-h-[44px] px-3">Close</button>
        <a href={assetDownloadUrl(download.url)} download={download.filename} data-native-download onClick={onClose}
          target="_blank" rel="noopener noreferrer"
          className={tooLarge ? 'min-h-[44px] inline-flex items-center rounded bg-port-accent text-port-bg px-4' : 'min-h-[44px] inline-flex items-center text-sm text-port-accent'}>
          Browser download
        </a>
      </div>
    </Modal>
  );
}
