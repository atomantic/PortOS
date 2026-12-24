/**
 * Shows explicitly opted-in POST reminders only after a durable server delivery claim.
 *
 * Use when: Wire once high in the tree; reloads and tabs share the same occurrence/generation marker.
 */

import { useEffect, useState } from 'react';
import { Link, useLocation } from '../lib/router/index.js';
import toast from './ui/Toast';
import { updateInstanceFeature } from '../services/apiAppShell.js';
import { claimReviewQueueDelivery } from '../services/apiReview.js';
import { useActionQueue } from '../hooks/useActionQueue';
import { actionSelectionLink } from '../lib/actionQueueMeta';
import { buildPostLauncherLink } from '../lib/returnPath.js';
import { INSTANCE_FEATURES_CHANGED } from '../constants/events.js';

function ReminderToast({ t, action }) {
  const { pathname, search } = useLocation();
  const [disabling, setDisabling] = useState(false);
  const canDisable = typeof action.featureId === 'string' && action.featureId.length > 0;

  const handleDisable = async () => {
    if (!canDisable || disabling) return;
    setDisabling(true);
    const result = await updateInstanceFeature(action.featureId, false, { silent: true }).catch((error) => {
      toast.error(error.message || 'Could not disable this feature on the instance');
      return null;
    });
    if (!result) {
      setDisabling(false);
      return;
    }
    toast.dismiss(t.id);
    window.dispatchEvent(new CustomEvent(INSTANCE_FEATURES_CHANGED, {
      detail: { featureId: action.featureId, enabled: false },
    }));
    toast.success(`${action.featureLabel || action.featureId} disabled on this instance`);
  };

  return (
    <div className="flex flex-col gap-2 max-w-[min(480px,calc(100vw-4rem))]">
      <div className="flex items-start gap-2">
        <span className="text-port-warning" aria-hidden="true">⚠️</span>
        <span className="font-medium text-port-text text-sm flex-1">{action.title}</span>
      </div>
      <p className="text-xs text-port-text-muted">{action.reason || action.summary}</p>
      <div className="flex items-center gap-2 pt-1 border-t border-port-border/30">
        <Link
          to={action.id === 'product:daily-post'
            ? buildPostLauncherLink({ from: 'reminder', returnTo: `${pathname}${search}` })
            : actionSelectionLink(action.id)}
          onClick={() => toast.dismiss(t.id)}
          className="inline-flex items-center justify-center min-h-[44px] px-3 rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 text-xs font-medium"
        >
          Open action
        </Link>
        {canDisable && (
          <button
            type="button"
            onClick={handleDisable}
            disabled={disabling}
            className="inline-flex items-center justify-center min-h-[44px] px-3 text-xs text-port-warning hover:text-port-warning/80 disabled:opacity-50"
          >
            {disabling ? 'Disabling…' : 'Disable on this instance'}
          </button>
        )}
        <button
          type="button"
          onClick={() => toast.dismiss(t.id)}
          className="inline-flex items-center justify-center min-h-[44px] px-3 text-xs text-port-text-muted hover:text-port-text"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

const claimedOccurrences = new Set();

/** Reset module-level claim tracking (tests only). */
export function __resetClaimedOccurrences() {
  claimedOccurrences.clear();
}

/**
 * Delivery requires an explicit scheduled reminder, one of the bell's `notifications`, and a durable server claim.
 * A claim is good for one toast, so its answer shows the toast also after the page rendered again.
 */
export function useEngagementReminderToast(notifications) {
  const { data, error } = useActionQueue();
  useEffect(() => {
    if (!error && document.visibilityState !== 'hidden') {
      for (const action of data?.items || []) {
        if (action.id !== 'product:daily-post' || !notifications.some(({ type, metadata }) => (
          type === 'daily_post_reminder' && metadata?.occurrence === action.occurrence))) continue;
        const key = `${action.id}:${action.occurrence}`;
        if (claimedOccurrences.has(key)) continue;
        claimedOccurrences.add(key);
        claimReviewQueueDelivery(action.id, { silent: true }).then((result) => {
          if (!result.claimed) return;
          toast((t) => <ReminderToast t={t} action={action} />, {
            id: `engagement-reminder-${action.id}:${action.occurrence}:${result.generation}`,
            duration: 12000, icon: null, label: action.title,
          });
        }).catch(() => {
          claimedOccurrences.delete(key);
        });
      }
    }
  }, [data, error, notifications]);
}
