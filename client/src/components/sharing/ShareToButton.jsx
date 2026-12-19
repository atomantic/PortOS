import { Link } from '../../lib/router/index.js';
/**
 * ShareToButton — dropdown of registered buckets that toggles subscriptions
 * for series + universes, and does one-shot sharing for media items.
 *
 * Subscription kinds (series, universe):
 *   Each bucket row shows a filled CheckCircle when the (recordKind, recordId)
 *   is currently subscribed to that bucket, or an empty Circle otherwise.
 *   Clicking a checked row UNSUBSCRIBES; clicking an unchecked row SUBSCRIBES
 *   (which kicks off the initial export and then auto-re-exports on every
 *   subsequent local edit, debounced).
 *
 * Media kind:
 *   One-shot — clicking a bucket exports the selected items into that bucket
 *   as a manifest. No checked-state tracking because media doesn't mutate
 *   after creation; repeated clicks are repeated shares.
 *
 * Props:
 *   kind: 'series' | 'universe' | 'media'
 *   ids?: string[]            // for series / universe (uses ids[0] as the subject)
 *   items?: [{ kind, ref }]   // for media
 *   label?: string
 *   compact?: boolean
 */

import { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Share2, Check, Circle, CheckCircle2, Loader2 } from '../icons';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import useListResource from '../../hooks/useListResource.js';
import useClickOutside from '../../hooks/useClickOutside.js';
import { useEscLayer } from '../../hooks/useEscLayer.js';
import useFocusTrap, { useFocusTrapPortalRef } from '../../hooks/useFocusTrap.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../../hooks/usePopoverPosition.js';
import {
  listShareBuckets,
  exportToShareBucket,
  listShareSubscriptions,
  subscribeToShareBucket,
  unsubscribeFromShareBucket,
} from '../../services/apiSharing.js';

const SUBSCRIBABLE_KINDS = new Set(['series', 'universe']);
const MENU_WIDTH = 288; // w-72

const fetchBuckets = () => listShareBuckets({ silent: true }).then((r) => r?.buckets || []);

function renderRowIcon({ busy, subscribable, subscribed }) {
  if (busy) return <Loader2 size={14} className="animate-spin text-port-accent" aria-hidden="true" />;
  if (!subscribable) return <Check size={14} className="text-gray-600" aria-hidden="true" />;
  return subscribed
    ? <CheckCircle2 size={14} className="text-port-success" aria-hidden="true" />
    : <Circle size={14} className="text-gray-600" aria-hidden="true" />;
}

export default function ShareToButton({ kind, ids, items, label = 'Share', compact = false, className = '' }) {
  const [open, setOpen] = useState(false);
  const [busyBucketId, setBusyBucketId] = useState(null);
  const wrapperRef = useRef(null);
  const isSubscribable = SUBSCRIBABLE_KINDS.has(kind);
  const recordId = isSubscribable && Array.isArray(ids) && ids.length > 0 ? ids[0] : null;
  // Buckets + subscriptions reload on every open. Subscriptions are scoped to
  // the (kind, recordId) being viewed so the "checked" indicator reflects this
  // record specifically, not the bucket's universe of subscriptions. A failed
  // read of either is an error row, never "no buckets" / "not subscribed" —
  // an unchecked row would let a click create a duplicate subscription.
  const fetchSubscriptions = useCallback(
    () => (isSubscribable && recordId
      ? listShareSubscriptions({ recordKind: kind, recordId }, { silent: true }).then((r) => r?.subscriptions || [])
      : Promise.resolve([])),
    [isSubscribable, kind, recordId],
  );
  const bucketsList = useListResource(fetchBuckets, { enabled: open });
  const subscriptionsList = useListResource(fetchSubscriptions, { enabled: open });
  const buckets = bucketsList.items;
  const subscriptions = subscriptionsList.items;
  const setSubscriptions = subscriptionsList.setItems;
  const loading = bucketsList.state === 'loading' || subscriptionsList.state === 'loading';
  const loadFailed = bucketsList.state === 'error' ? bucketsList : subscriptionsList.state === 'error' ? subscriptionsList : null;
  const retryLoad = () => {
    if (bucketsList.state === 'error') bucketsList.retry();
    if (subscriptionsList.state === 'error') subscriptionsList.retry();
  };
  // Portal the dropdown to <body> so it escapes each card's stacking context
  // (an in-card `absolute z-30` popover is otherwise painted under the next
  // card). `usePopoverPosition` owns the fixed placement: it anchors to the
  // trigger's viewport rect, clamps into the viewport, flips above the trigger
  // when there is no room below, and re-flows on capture-phase scroll. The
  // bucket list changes the menu's height as it loads, so it re-measures via
  // contentDeps.
  const { triggerRef, popoverRef, style: menuStyle } = usePopoverPosition({
    open,
    width: MENU_WIDTH,
    minWidth: 220,
    gap: 4,
    position: 'below',
    contentDeps: [loading, loadFailed, buckets.length, subscriptions.length]
  });

  // Close on Escape and return focus to the trigger so keyboard users don't
  // have to Tab back through the popover content.
  useEscLayer(open, () => {
    setOpen(false);
    triggerRef.current?.focus();
  });
  // Focus enters the portaled dialog (it sits at the end of <body>, so without
  // this Tab from the trigger walks the page behind it) and returns to the
  // trigger on every close path. Gated on menuStyle so the first focusable is
  // measured/visible rather than inside the hidden pre-position render.
  const dialogRef = useFocusTrapPortalRef(triggerRef, popoverRef);
  useFocusTrap(open && Boolean(menuStyle), popoverRef);

  // Both refs: the menu lives outside the trigger's subtree once portaled, so a
  // trigger-only containment check would read clicks on the menu as outside.
  useClickOutside([wrapperRef, popoverRef], open, () => setOpen(false));

  const subscriptionForBucket = (bucketId) =>
    subscriptions.find((s) => s.bucketId === bucketId) || null;

  // Subscribable path — toggle on click.
  const handleToggleSubscription = async (bucket) => {
    if (!recordId) return;
    setBusyBucketId(bucket.id);
    const existing = subscriptionForBucket(bucket.id);
    if (existing) {
      const ok = await unsubscribeFromShareBucket(existing.id, { silent: true }).catch((err) => {
        toast.error(err.message || `Unshare from ${bucket.name} failed`);
        return null;
      });
      if (ok) {
        setSubscriptions((prev) => prev.filter((s) => s.id !== existing.id));
        toast.success(`Unshared from ${bucket.name}`);
      }
    } else {
      const result = await subscribeToShareBucket({
        bucketId: bucket.id,
        recordKind: kind,
        recordId,
      }, { silent: true }).catch((err) => {
        toast.error(err.message || `Share to ${bucket.name} failed`);
        return null;
      });
      if (result?.subscription) {
        setSubscriptions((prev) => [...prev, result.subscription]);
        toast.success(`Sharing to ${bucket.name} — updates will sync automatically`);
      }
    }
    setBusyBucketId(null);
  };

  // Media one-shot path — click to send a fresh manifest.
  const handleOneShotShare = async (bucket) => {
    setBusyBucketId(bucket.id);
    const result = await exportToShareBucket(bucket.id, { kind, items: items || [] }, { silent: true }).catch((err) => {
      toast.error(err.message || `Share to ${bucket.name} failed`);
      return null;
    });
    setBusyBucketId(null);
    if (!result) return;
    const totals = (result.exports || []).reduce(
      (acc, e) => ({ records: acc.records + (e.recordCount || 0), assets: acc.assets + (e.assetCount || 0) }),
      { records: 0, assets: 0 },
    );
    toast.success(`Shared to ${bucket.name} — ${totals.records} record${totals.records === 1 ? '' : 's'}, ${totals.assets} asset${totals.assets === 1 ? '' : 's'}`);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const nothingToShare = isSubscribable
    ? !recordId
    : !(Array.isArray(items) && items.length > 0);

  return (
    <div ref={wrapperRef} className={`relative inline-block ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={nothingToShare}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={compact ? label : undefined}
        className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 px-2.5 py-1.5 rounded text-xs border border-port-border hover:border-port-accent/40 text-gray-300 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 ${compact ? 'p-1.5 sm:px-2.5' : ''}`}
        title={nothingToShare ? 'Nothing selected to share' : 'Share to a bucket'}
      >
        <Share2 size={12} aria-hidden="true" />
        <span className={compact ? 'hidden sm:inline' : undefined}>{label}</span>
      </button>

      {open && createPortal(
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={isSubscribable ? 'Subscribe to bucket' : 'Share to bucket'}
          style={{
            position: 'fixed',
            left: menuStyle?.left ?? `${VIEWPORT_PADDING}px`,
            top: menuStyle?.top ?? `${VIEWPORT_PADDING}px`,
            width: menuStyle?.width ?? `${MENU_WIDTH}px`,
            visibility: menuStyle ? 'visible' : 'hidden'
          }}
          className="z-[100] max-w-[calc(100vw-1rem)] bg-port-card port-opaque-surface border border-port-border rounded-lg shadow-lg overflow-hidden"
        >
          <div className="px-3 py-2 text-[10px] uppercase tracking-wider text-gray-500 border-b border-port-border">
            {isSubscribable ? 'Subscribe to bucket' : 'Share to bucket'}
          </div>
          {loading ? (
            <div role="status" className="px-3 py-3 text-xs text-gray-500 flex items-center gap-2">
              <Loader2 size={12} className="animate-spin" aria-hidden="true" /> Loading buckets…
            </div>
          ) : loadFailed ? (
            <ListLoadError what={loadFailed === bucketsList ? 'buckets' : 'subscriptions'} error={loadFailed.error} onRetry={retryLoad} className="m-2" />
          ) : buckets.length === 0 ? (
            <div className="px-3 py-3 text-xs text-gray-500">
              No buckets yet. <Link to="/sharing" className="text-port-accent hover:underline">Add one</Link>.
            </div>
          ) : (
            <ul className="max-h-72 overflow-y-auto">
              {buckets.map((b) => {
                const subscribed = isSubscribable && !!subscriptionForBucket(b.id);
                const busy = busyBucketId === b.id;
                const click = isSubscribable ? () => handleToggleSubscription(b) : () => handleOneShotShare(b);
                return (
                  <li key={b.id}>
                    <button
                      type="button"
                      onClick={click}
                      aria-pressed={isSubscribable ? subscribed : undefined}
                      disabled={busy}
                      className="w-full text-left px-3 py-2 hover:bg-port-bg disabled:opacity-50 flex items-start gap-2"
                    >
                      <span className="mt-0.5 shrink-0">
                        {renderRowIcon({ busy, subscribable: isSubscribable, subscribed })}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm text-white truncate">{b.name}</div>
                        <div className="text-[10px] text-gray-500 truncate">
                          {b.mode === 'auto-merge' ? 'auto-merge' : 'inbox'} · {b.path}
                        </div>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {isSubscribable && subscriptions.length > 0 && (
            <div className="px-3 py-2 text-[10px] text-gray-500 border-t border-port-border">
              Subscribed buckets receive your edits automatically as you save.
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
