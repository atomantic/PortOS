/**
 * Toast that says an agent run finished.
 *
 * Use when: Tell the user a run they started has completed.
 */

import { Suspense, useEffect, useRef } from 'react';
import toast from './ui/Toast';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import { useSocketSubscription } from '../hooks/useSocketSubscription';
import { lazyWithReload } from '../lib/lazyWithReload';
import { isAgentFeedbackEligible } from '../lib/cosAgentFeedback';

// The toast body loads on demand once a completion event arrives; the subscription stays eager.
const AgentCompletionToast = lazyWithReload(() => import('./AgentCompletionToast.jsx'));

export const AUTO_DISMISS_MS = 15000;

/** Hook that shows a toast when a user's agent run completes. */
export function useAgentCompletionToast() {
  // Track which agents we've shown toasts for to avoid duplicates
  const shownFor = useRef(new Set());

  // Refcounted with the other cos:* consumers and re-emitted on every reconnect
  // (the server clears its subscriber Set on disconnect); a bare emit here only
  // worked while a sibling Layout hook happened to re-subscribe the same socket.
  useSocketSubscription('cos');

  useEffect(() => {
    const handleAgentCompleted = (data) => {
      const agentId = data?.id || data?.agentId;

      // Completed manual user runs only: autonomous, system and Resume/Relaunch
      // handoff runs stay silent (the continuation raises its own toast).
      if (!agentId || !isAgentFeedbackEligible(data) || shownFor.current.has(agentId)) {
        return;
      }

      shownFor.current.add(agentId);

      toast(
        (t) => (
          <Suspense fallback={null}>
            <AgentCompletionToast t={t} agentData={data} />
          </Suspense>
        ),
        {
          id: `agent-completed-${agentId}`,
          duration: Infinity, // Component manages its own auto-dismiss
          label: 'Agent finished',
          // The card's bound lives in AUTO_DISMISS_MS, not in `duration`, so
          // the toast layer has to be told about it or its shorter default
          // folds the card away mid-life. Still folds once the card is
          // expanded: that clears the dismiss timer, and an unbounded 480px
          // card in the corner is exactly what eats clicks.
          collapseAfter: AUTO_DISMISS_MS,
          style: {
            background: 'rgb(var(--port-card))',
            border: '1px solid rgb(var(--port-border))',
            padding: '12px 16px',
            borderRadius: '8px',
            maxWidth: '520px'
          }
        }
      );
    };

    return subscribeSocketEvent('cos:agent:completed', handleAgentCompleted);
  }, []);

  // Clean up old entries periodically (keep last 50)
  useEffect(() => {
    // biome-ignore lint/plugin/lint-no-view-interval: Trims an in-memory shown-toast set every minute; no I/O.
    const cleanup = setInterval(() => {
      const entries = Array.from(shownFor.current);
      if (entries.length > 50) {
        shownFor.current = new Set(entries.slice(-50));
      }
    }, 60000); // Every minute

    return () => clearInterval(cleanup);
  }, []);
}
