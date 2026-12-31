import { AlertTriangle, Download, HardDrive } from '../icons';
import Modal from '../ui/Modal';
import { formatBytes } from '../../lib/formatters';

const VERDICT_COPY = {
  ok: null,
  tight: 'This will fit, but it will leave little free disk afterward.',
  insufficient: 'There is not enough free disk for this download. Free space and try again.',
};

/** What a screen reader hears when the check starts and ends. The error and the low-disk alert speak for themselves. */
function checkStatus({ loading, error, assessment, size, free }) {
  if (loading) return 'Checking size and free disk';
  if (error || !assessment) return '';
  const next = assessment.alreadyDownloaded ? ' This file is already on disk.'
    : assessment.verdict === 'insufficient' ? ''
      : assessment.linking ? ' You can use the existing copy.' : ' The download can start.';
  return `Size: ${size}. Free disk: ${free}.${next}`;
}

/**
 * Confirm a multi-gigabyte weight download with the numbers in front of the
 * user: size, destination, and free disk. Confirm is disabled when the
 * preflight verdict is `insufficient` so a doomed transfer cannot start.
 */
export default function DownloadPreflightConfirm({
  open,
  title = 'Download model weights',
  loading = false,
  error = null,
  assessment = null,
  confirmLabel = 'Download',
  onConfirm,
  onCancel,
}) {
  const insufficient = assessment?.verdict === 'insufficient';
  const actionLabel = assessment?.linking ? 'Use existing copy' : confirmLabel;
  const warning = VERDICT_COPY[assessment?.verdict] || null;
  const sizeKnown = Number(assessment?.expectedBytes) > 0;
  const size = sizeKnown ? formatBytes(assessment.expectedBytes) : 'Unknown until the transfer starts';
  const free = Number.isFinite(assessment?.freeBytes) ? formatBytes(assessment.freeBytes) : 'Unavailable';
  // A leftover .partial credits its own bytes toward the space this download
  // still needs, so `requiredBytes` (+ headroom) can read well under the full
  // `expectedBytes` size shown above — without calling that out, "Size 20 GB
  // / Free disk 4 GB" with Confirm enabled reads as a broken check rather
  // than a resume that only needs a few GB more.
  const requiredBytes = Number(assessment?.requiredBytes) || 0;
  const headroomBytes = Number(assessment?.headroomBytes) || 0;
  const resuming = sizeKnown && requiredBytes > 0 && requiredBytes < (assessment.expectedBytes + headroomBytes);

  return (
    <Modal
      open={open}
      onClose={onCancel}
      size="sm"
      ariaLabel={title}
      usePortal
    >
      <div className="rounded-xl border border-port-border bg-port-card p-4 sm:p-5 space-y-4">
        <p role="status" className="sr-only">{checkStatus({ loading, error, assessment, size, free })}</p>
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-port-accent/10 p-2 text-port-accent shrink-0">
            <HardDrive size={18} />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-port-text">{title}</h2>
            <p className="mt-1 text-xs text-port-text-muted">
              Check the size, destination, and free disk before the transfer starts.
            </p>
          </div>
        </div>

        {loading && (
          <p className="text-sm text-port-text-muted">Checking size and free disk…</p>
        )}

        {error && (
          <p className="text-sm text-port-error" role="alert">{error}</p>
        )}

        {!loading && !error && assessment && (
          <dl className="grid grid-cols-1 gap-2 text-sm">
            {assessment.provider && (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-port-text-muted">Provider</dt>
                <dd className="font-medium text-port-text text-right">{assessment.provider}</dd>
              </div>
            )}
            {assessment.model && (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-port-text-muted">Model</dt>
                <dd className="font-medium text-port-text break-all text-right">{assessment.model}</dd>
              </div>
            )}
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-port-text-muted">Size</dt>
              <dd className="font-medium tabular-nums text-port-text">
                {size}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-port-text-muted">Destination</dt>
              <dd className="font-medium text-port-text break-all text-right">{assessment.destPath || '—'}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-port-text-muted">Free disk</dt>
              <dd className="font-medium tabular-nums text-port-text">
                {free}
              </dd>
            </div>
            {resuming && (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-port-text-muted">Still needed</dt>
                <dd className="font-medium tabular-nums text-port-text">{formatBytes(requiredBytes)}</dd>
              </div>
            )}
          </dl>
        )}

        {resuming && (
          <p className="text-xs text-port-text-muted">Resuming — part of this download is already on disk.</p>
        )}

        {warning && (
          <p role={insufficient ? 'alert' : 'status'} className={`flex items-start gap-2 text-xs ${insufficient ? 'text-port-error' : 'text-port-warning'}`}>
            <AlertTriangle size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
            <span>{warning}</span>
          </p>
        )}

        {assessment?.reuseNote && (
          <p className="text-xs text-port-text-muted">{assessment.reuseNote}</p>
        )}

        {assessment?.alreadyDownloaded && (
          <p className="text-xs text-port-success">This file is already on disk.</p>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[36px] rounded-lg border border-port-border px-3 py-1.5 text-sm text-port-text hover:bg-port-border/40"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={loading || Boolean(error) || insufficient || assessment?.alreadyDownloaded}
            className="port-btn port-btn-primary min-h-[36px] gap-1.5"
          >
            <Download size={14} />
            {actionLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
