import { X } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import ProgressBar from '../ui/ProgressBar';
import { formatBytes } from '../../lib/formatters';
import { PM2_CARD_BTN_CLASS } from './Pm2ServerCard.jsx';

/**
 * A download reports byte counters as soon as the first shard moves; the
 * resolving pass before that has none, which is the shared bar's indeterminate
 * case rather than a misleading 0%.
 */
export default function CheckpointDownloadProgress({ download, onCancel, cancelling }) {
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
