import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from '../../lib/router/index.js';
import { Check, Circle, CheckCircle2, Loader2 } from '../icons';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import useListResource from '../../hooks/useListResource.js';
import useClickOutside from '../../hooks/useClickOutside.js';
import { useEscLayer } from '../../hooks/useEscLayer.js';
import useFocusTrap, { useFocusTrapPortalRef } from '../../hooks/useFocusTrap.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../../hooks/usePopoverPosition.js';

const MENU_WIDTH = 288; // w-72
const EMPTY_SUBSCRIPTIONS = () => Promise.resolve([]);
const DEFAULT_GET_TARGET_ID = (target) => target.id;

/**
 * SubscriptionDropdown — shared portaled popover for toggling per-record
 * subscriptions (share buckets or federated PortOS peers) and running optional
 * one-shot target actions (such as media manifest export).
 */
export default function SubscriptionDropdown({
  label,
  Icon,
  compact = false,
  className = '',
  disabled = false,
  title,
  dialogTitle,
  loadingLabel,
  targetResourceLabel,
  emptyMessage,
  emptyLinkTo,
  emptyLinkLabel = 'Add one',
  footerText = null,
  subscribable = true,
  fetchTargets,
  fetchSubscriptions = EMPTY_SUBSCRIPTIONS,
  getTargetId = DEFAULT_GET_TARGET_ID,
  getSubscriptionTargetId,
  getRowMeta,
  onSubscribe,
  onUnsubscribe,
  onOneShot,
  getSubscribeSuccess,
  getSubscribeError,
  getUnsubscribeSuccess,
  getUnsubscribeError,
  getOneShotSuccess,
  getOneShotError,
}) {
  const [open, setOpen] = useState(false);
  const [busyTargetId, setBusyTargetId] = useState(null);
  const wrapperRef = useRef(null);

  // Targets + subscriptions reload on every open. A failed read of either is an
  // error row, never "empty" / "not subscribed" — an unchecked row would let a
  // click create a duplicate subscription.
  const targetsList = useListResource(fetchTargets, { enabled: open });
  const subscriptionsList = useListResource(fetchSubscriptions, { enabled: open });
  const targets = targetsList.items;
  const subscriptions = subscriptionsList.items;
  const setSubscriptions = subscriptionsList.setItems;
  const loading = targetsList.state === 'loading' || subscriptionsList.state === 'loading';
  const loadFailed = targetsList.state === 'error'
    ? targetsList
    : subscriptionsList.state === 'error'
      ? subscriptionsList
      : null;

  const retryLoad = () => {
    if (targetsList.state === 'error') targetsList.retry();
    if (subscriptionsList.state === 'error') subscriptionsList.retry();
  };

  // Portal the dropdown to <body> so it escapes each card's stacking context
  // (an in-card `absolute z-30` popover is otherwise painted under the next
  // card). `usePopoverPosition` owns the fixed placement: it anchors to the
  // trigger's viewport rect, clamps into the viewport, flips above the trigger
  // when there is no room below, and re-flows on capture-phase scroll.
  const { triggerRef, popoverRef, style: menuStyle } = usePopoverPosition({
    open,
    width: MENU_WIDTH,
    minWidth: 220,
    gap: 4,
    position: 'below',
    contentDeps: [loading, loadFailed, targets.length, subscriptions.length],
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

  const subscriptionForTarget = (targetId) =>
    (getSubscriptionTargetId
      ? subscriptions.find((s) => getSubscriptionTargetId(s) === targetId) || null
      : null);

  const handleToggleSubscription = async (target) => {
    const targetId = getTargetId(target);
    setBusyTargetId(targetId);
    const existing = subscriptionForTarget(targetId);
    try {
      if (existing) {
        const ok = await onUnsubscribe(target, existing);
        if (ok) {
          setSubscriptions((prev) => prev.filter((s) => s.id !== existing.id));
          toast.success(getUnsubscribeSuccess(target));
        }
      } else {
        const result = await onSubscribe(target);
        if (result?.subscription) {
          setSubscriptions((prev) => [...prev, result.subscription]);
          toast.success(getSubscribeSuccess(target));
        }
      }
    } catch (err) {
      toast.error(err.message || (existing ? getUnsubscribeError(target) : getSubscribeError(target)));
    } finally {
      setBusyTargetId(null);
    }
  };

  const handleOneShot = async (target) => {
    setBusyTargetId(getTargetId(target));
    let result = null;
    try {
      result = await onOneShot(target);
    } catch (err) {
      toast.error(err.message || getOneShotError(target));
    } finally {
      setBusyTargetId(null);
    }
    if (!result) return;
    const message = getOneShotSuccess?.(target, result);
    if (message) toast.success(message);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div ref={wrapperRef} className={`relative inline-block ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={compact ? label : undefined}
        className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 px-2.5 py-1.5 rounded text-xs border border-port-border hover:border-port-accent/40 text-gray-300 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 ${compact ? 'p-1.5 sm:px-2.5' : ''}`}
        title={title}
      >
        <Icon size={12} aria-hidden="true" />
        <span className={compact ? 'hidden sm:inline' : undefined}>{label}</span>
      </button>

      {open && createPortal(
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={dialogTitle}
          style={{
            position: 'fixed',
            left: menuStyle?.left ?? `${VIEWPORT_PADDING}px`,
            top: menuStyle?.top ?? `${VIEWPORT_PADDING}px`,
            width: menuStyle?.width ?? `${MENU_WIDTH}px`,
            visibility: menuStyle ? 'visible' : 'hidden',
          }}
          className="z-[100] max-w-[calc(100vw-1rem)] bg-port-card port-opaque-surface border border-port-border rounded-lg shadow-lg overflow-hidden"
        >
          <div className="px-3 py-2 text-[10px] uppercase tracking-wider text-gray-500 border-b border-port-border">
            {dialogTitle}
          </div>
          {loading ? (
            <div role="status" className="px-3 py-3 text-xs text-gray-500 flex items-center gap-2">
              <Loader2 size={12} className="animate-spin" aria-hidden="true" /> {loadingLabel}
            </div>
          ) : loadFailed ? (
            <ListLoadError
              what={loadFailed === targetsList ? targetResourceLabel : 'subscriptions'}
              error={loadFailed.error}
              onRetry={retryLoad}
              className="m-2"
            />
          ) : targets.length === 0 ? (
            <div className="px-3 py-3 text-xs text-gray-500">
              {emptyMessage} <Link to={emptyLinkTo} className="text-port-accent hover:underline">{emptyLinkLabel}</Link>.
            </div>
          ) : (
            <ul className="max-h-72 overflow-y-auto">
              {targets.map((target) => {
                const targetId = getTargetId(target);
                const subscribed = subscribable && !!subscriptionForTarget(targetId);
                const busy = busyTargetId === targetId;
                const row = getRowMeta(target, { subscribed });
                const rowDisabled = busy || Boolean(row.disabled);
                const onClick = subscribable
                  ? () => handleToggleSubscription(target)
                  : () => handleOneShot(target);
                return (
                  <li key={targetId}>
                    <button
                      type="button"
                      onClick={onClick}
                      aria-pressed={subscribable ? subscribed : undefined}
                      disabled={rowDisabled}
                      title={row.tooltip}
                      className="w-full text-left px-3 py-2 hover:bg-port-bg disabled:opacity-50 disabled:cursor-not-allowed flex items-start gap-2"
                    >
                      <span className="mt-0.5 shrink-0">
                        {busy
                          ? <Loader2 size={14} className="animate-spin text-port-accent" aria-hidden="true" />
                          : !subscribable
                            ? <Check size={14} className="text-gray-600" aria-hidden="true" />
                            : subscribed
                              ? <CheckCircle2 size={14} className="text-port-success" aria-hidden="true" />
                              : <Circle size={14} className="text-gray-600" aria-hidden="true" />}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm text-white truncate">{row.title}</div>
                        <div className="text-[10px] text-gray-500 truncate">{row.subtitle}</div>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {subscribable && footerText && subscriptions.length > 0 && (
            <div className="px-3 py-2 text-[10px] text-gray-500 border-t border-port-border">
              {footerText}
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
