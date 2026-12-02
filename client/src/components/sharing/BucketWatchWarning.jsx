import { useEffect, useState } from 'react';
import { AlertCircle } from '../icons';
import FullDiskAccessSteps from '../ui/FullDiskAccessSteps.jsx';
import { useAsyncAction } from '../../hooks/useAsyncAction.js';
import { getShareBucket, retryShareBucketWatch } from '../../services/apiSharing.js';
import { formatDateTime } from '../../utils/formatters.js';

const WATCH_REASONS = new Map([
  ['UNREADABLE_JSON_FILE', 'PortOS could not read the bucket metadata'],
  ['MACOS_ACCESS_DENIED', 'macOS denied access to the bucket'],
  ['EACCES', 'PortOS does not have permission to access the bucket'],
  ['EPERM', 'PortOS does not have permission to access the bucket'],
  ['ENOENT', 'the bucket folder or a required file is missing'],
  ['ENOTDIR', 'a required bucket folder is unavailable'],
]);

export default function BucketWatchWarning({ bucket: { id, watch }, onRetried }) {
  const macAccessDenied = watch.code === 'MACOS_ACCESS_DENIED';
  const [target, setTarget] = useState(null);
  useEffect(() => {
    if (!macAccessDenied) return undefined;
    let active = true;
    getShareBucket(id, { silent: true }).then((result) => {
      if (active) setTarget(result?.fullDiskAccess ?? null);
    }).catch(() => {});
    return () => { active = false; };
  }, [id, macAccessDenied]);

  const [retry, retrying] = useAsyncAction(async () => {
    const result = await retryShareBucketWatch(id, { silent: true });
    onRetried(id, watch, result.watch);
  }, { errorMessage: 'Could not retry the bucket watcher' });
  const reason = WATCH_REASONS.get(watch.code) ?? 'PortOS could not start the folder watcher';

  return (
    <div className="mb-3 p-3 space-y-2 rounded-lg border border-port-warning/30 bg-port-warning/10 text-sm">
      <p role="status" className="flex gap-2 items-start text-port-warning">
        <AlertCircle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
        <span>
          This bucket is not being watched ({reason}).
          {watch.nextRetryAt && <> Next retry {formatDateTime(watch.nextRetryAt)}.</>}
        </span>
      </p>
      {macAccessDenied && target ? (
        <FullDiskAccessSteps target={target} onRecheck={retry} rechecking={retrying} recheckLabel="Retry now" />
      ) : (
        <button
          type="button"
          onClick={() => retry()}
          disabled={retrying}
          className="min-h-10 rounded-lg px-3 border border-port-border bg-port-bg hover:border-port-accent disabled:opacity-50"
        >
          Retry now
        </button>
      )}
    </div>
  );
}
