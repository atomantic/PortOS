import { useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { deleteApp, getAppRemovalPreview } from '../../services/apiApps.js';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';

const UNKNOWN_INVENTORY = { remainingCount: 0, inventoryUnavailable: true };

export default function AppRemovalConfirm({ app, onRemoved, onCancel, returnFocusRef }) {
  const [preview, setPreview] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const inFlight = useRef(false);
  const appId = app.id;

  useEffect(() => {
    const controller = new AbortController();
    getAppRemovalPreview(appId, { signal: controller.signal, silent: true })
      .then(result => {
        if (controller.signal.aborted) return;
        setPreview(Number.isInteger(result?.remainingCount) && result.remainingCount >= 0
          && typeof result.inventoryUnavailable === 'boolean' ? result : UNKNOWN_INVENTORY);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview(UNKNOWN_INVENTORY);
      });
    return () => controller.abort();
  }, [appId, refresh]);

  const warning = preview && (preview.remainingCount > 0 || preview.inventoryUnavailable);
  const reconcileUrl = `/apps/${encodeURIComponent(appId)}/automation`;
  const confirm = async () => {
    if (!preview || inFlight.current) return;
    inFlight.current = true;
    setDeleting(true);
    try {
      await deleteApp(appId, { acknowledgeWorktrees: Boolean(warning), silent: true });
    } catch (error) {
      if (error.code === 'APP_REMOVAL_WORKTREES_PENDING') {
        setPreview(null);
        setRefresh(value => value + 1);
      } else if (!error.toasted && error.code !== 'AUTH_REQUIRED') {
        toast.error(error.message);
      }
      return;
    } finally {
      inFlight.current = false;
      setDeleting(false);
    }
    toast.success(`${app.name} removed from PortOS — files kept on disk`);
    onRemoved();
  };

  return (
    <InlineConfirmRow
      className="mt-3"
      autoFocus
      returnFocusRef={returnFocusRef}
      aria-label={`Confirm removal of ${app.name} from PortOS`}
      question={(
        <>
          Remove {app.name} from PortOS? Its repository and worktrees will stay on disk.
          <span className="block" aria-live="polite">
            {!preview && 'Checking for unfinished worktrees…'}
            {warning && (
              <>
                {preview.remainingCount > 0 && (
                  <span className="block">
                    {preview.remainingCount === 1 ? '1 branch or worktree still needs reconciliation.' : `${preview.remainingCount} branches or worktrees still need reconciliation.`}
                  </span>
                )}
                {preview.inventoryUnavailable && <span className="block">PortOS could not verify the full worktree inventory.</span>}
                <Link to={reconcileUrl} className="text-port-accent underline">
                  Reconcile first in Automation
                </Link>
              </>
            )}
          </span>
        </>
      )}
      confirmText={deleting ? 'Removing…' : warning ? 'Remove anyway' : 'Remove'}
      confirmDisabled={!preview || deleting}
      cancelText="Keep"
      cancelDisabled={deleting}
      onConfirm={confirm}
      onCancel={onCancel}
    />
  );
}
