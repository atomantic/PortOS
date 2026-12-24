// Low-space recovery: one click clears rebuildable caches, and larger items wait for a separate decision.

import { useState } from 'react';
import { HardDrive, RefreshCw } from '../icons';
import { Link } from '../../lib/router/index.js';
import CleanupControl from './CleanupControl.jsx';
import ListLoadError from '../ui/ListLoadError.jsx';
import toast from '../ui/Toast.jsx';
import { removeForAction } from '../../hooks/useSystemResourceReport.js';
import { useConfirmDelete } from '../../hooks/useConfirmDelete.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { getSpaceRecovery, recoverSpace, scanSpaceRecovery } from '../../services/apiSystem.js';
import { formatBytes, formatDateTime } from '../../lib/formatters.js';
import { reportRecovery } from '../../lib/spaceRecoverySummary.js';

const RECOVERY_EVENTS = ['cos:space-recovery:changed', 'cos:health:check'];
const LEVEL_TEXT = {
  ok: ['Enough free space', 'text-port-success'],
  low: ['Low disk space', 'text-port-warning'],
  critical: ['Disk almost full', 'text-port-error'],
};

const sizeText = (bytes) => (Number.isFinite(bytes) ? formatBytes(bytes) : 'Size unknown');

function ItemRow({ item, children }) {
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-lg bg-port-bg/50 p-3">
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="break-words text-sm font-medium text-port-text">{item.label}</span>
          <span className="text-sm tabular-nums text-port-text-muted">{sizeText(item.estimatedBytes)}</span>
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-port-text-muted">{item.reason}</p>
      </div>
      {children}
    </li>
  );
}

export default function SpaceRecoveryPanel() {
  const { data, loading, error, refetch, updateData } = useSocketResource(
    () => getSpaceRecovery({ silent: true }),
    { namespace: 'cos', events: RECOVERY_EVENTS },
  );
  // 'scan', 'recover', or the id of the single item being removed.
  const [busy, setBusy] = useState(null);
  const [excluded, setExcluded] = useState(() => new Set());
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const run = async (name, action) => {
    if (busy) return;
    setBusy(name);
    await action().catch((err) => toast.error(err?.message || 'Space recovery failed'));
    setBusy(null);
  };

  const scan = () => run('scan', async () => updateData(await scanSpaceRecovery({ silent: true })));

  const plan = data?.plan ?? null;
  const selected = plan ? plan.recommended.filter((item) => !excluded.has(item.id)) : [];
  const selectedBytes = selected.reduce((sum, item) => sum + (item.estimatedBytes ?? 0), 0);

  const recover = () => run('recover', async () => {
    const result = await recoverSpace(selected.map((item) => item.id), { silent: true });
    updateData(result.state);
    reportRecovery(result.recovery);
  });

  const removeItem = (item) => run(item.id, async () => {
    const removal = removeForAction(item.action);
    if (!removal) throw new Error(`Open ${item.label} to remove it.`);
    await removal;
    toast.success(`${item.label} removed`);
    updateData(await scanSpaceRecovery({ silent: true }));
  });

  const toggle = (id) => setExcluded((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const [levelText, levelTone] = LEVEL_TEXT[data?.level] ?? ['Not checked yet', 'text-port-text-muted'];

  return (
    <section aria-labelledby="space-recovery-title" className="rounded-2xl border border-port-border bg-port-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id="space-recovery-title" className="flex items-center gap-2 font-semibold text-port-text">
            <HardDrive size={17} className="text-port-accent" aria-hidden="true" />
            Recover space
          </h3>
          <p className="mt-1 text-xs text-port-text-muted">
            <span className={`font-medium ${levelTone}`}>{levelText}</span>
            {Number.isFinite(data?.freeBytes) && ` · ${formatBytes(data.freeBytes)} free of ${formatBytes(data.totalBytes)}`}
            {plan && ` · Scanned ${formatDateTime(plan.generatedAt)}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={scan} disabled={Boolean(busy) || loading} className="port-btn port-btn-secondary min-h-[40px] gap-2">
            <RefreshCw size={14} className={busy === 'scan' ? 'animate-spin' : ''} aria-hidden="true" />
            {busy === 'scan' ? 'Scanning…' : plan ? 'Scan again' : 'Find space to recover'}
          </button>
          {selected.length > 0 && (
            <button type="button" onClick={recover} disabled={Boolean(busy)} className="port-btn port-btn-primary min-h-[40px]">
              {busy === 'recover' ? 'Recovering…' : selectedBytes > 0 ? `Recover ${formatBytes(selectedBytes)}` : 'Clear caches'}
            </button>
          )}
        </div>
      </div>

      {error && !data && <ListLoadError what="space recovery" onRetry={refetch} className="mt-4" />}

      {plan && (
        <div className="mt-4 space-y-5">
          <div>
            <h4 className="text-sm font-medium text-port-text">Rebuildable caches</h4>
            <p className="mt-0.5 text-xs text-port-text-muted">
              Cleared together by the button above. Chief of Staff can also clear them on its own when space runs low.{' '}
              <Link to="/cos/config" className="text-port-accent hover:underline">Change this in Chief of Staff → Config</Link>
            </p>
            {plan.recommended.length === 0 && plan.inUse.length === 0 && (
              <p className="mt-2 text-sm text-port-text-muted">
                {plan.unavailable.includes('caches') ? 'Caches could not be read. Scan again to retry.' : 'No large caches found.'}
              </p>
            )}
            <ul className="mt-2 space-y-2">
              {plan.recommended.map((item) => (
                <ItemRow key={item.id} item={item}>
                  <label className="inline-flex min-h-11 min-w-11 items-center justify-center">
                    <input
                      type="checkbox"
                      checked={!excluded.has(item.id)}
                      onChange={() => toggle(item.id)}
                      disabled={Boolean(busy)}
                      aria-label={`Include ${item.label}`}
                      className="h-4 w-4 accent-port-accent"
                    />
                  </label>
                </ItemRow>
              ))}
              {plan.inUse.map((item) => (
                <ItemRow key={item.id} item={item}>
                  <span className="text-xs text-port-warning">Its tool may be running</span>
                </ItemRow>
              ))}
            </ul>
          </div>

          <div>
            <h4 className="text-sm font-medium text-port-text">Needs your decision</h4>
            <p className="mt-0.5 text-xs text-port-text-muted">These are never removed automatically, because getting them back takes a large download or loses test data.</p>
            {plan.review.length === 0 && (
              <p className="mt-2 text-sm text-port-text-muted">
                {plan.unavailable.length > 0 ? 'Some storage could not be read. Scan again to retry.' : 'Nothing large to review.'}
              </p>
            )}
            <ul className="mt-2 space-y-2">
              {plan.review.map((item) => (
                <ItemRow key={item.id} item={item}>
                  <CleanupControl
                    candidate={item}
                    busy={busy === item.id}
                    disabled={Boolean(busy)}
                    confirming={isConfirming(item.id)}
                    onRequest={() => requestDelete(item.id)}
                    onCancel={cancelDelete}
                    onConfirm={() => confirmDelete(() => removeItem(item))}
                  />
                </ItemRow>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
