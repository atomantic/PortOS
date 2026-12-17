/**
 * Agent completion toast with thumbs-up/down UI.
 *
 * Use when: Show actionable agent-run completion feedback.
 */

import { Suspense, useEffect, useCallback, useRef } from 'react';
import toast from './ui/Toast';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import { useSocketSubscription } from '../hooks/useSocketSubscription';
import { submitCosAgentFeedback } from '../services/apiAppShell.js';
import { lazyWithReload } from '../lib/lazyWithReload';
import { isAgentFeedbackEligible } from '../lib/cosAgentFeedback';

// The toast body loads on demand once a completion event arrives; the subscription stays eager.
const AgentFeedbackToast = lazyWithReload(() => import('./AgentFeedbackToast.jsx'));

export const AUTO_DISMISS_MS = 15000;

/**
 * Hook that shows proactive feedback toast when agents complete tasks.
 * Prompts users for quick feedback directly in the toast notification,
 * with expandable output view reusing shared OutputBlocks component.
 */
export function useAgentFeedbackToast() {
  // Track which agents we've shown feedback toasts for to avoid duplicates
  const shownFeedbackFor = useRef(new Set());

  // Submit feedback for an agent
  const submitFeedback = useCallback(async (agentId, rating, toastId) => {
    const result = await submitCosAgentFeedback(agentId, { rating }).catch(() => null);

    // Dismiss the feedback toast
    toast.dismiss(toastId);

    if (result?.success) {
      const emoji = rating === 'positive' ? '👍' : rating === 'negative' ? '👎' : '💬';
      toast(`Feedback recorded ${emoji}`, { duration: 2000 });
    }
  }, []);

  // Refcounted with the other cos:* consumers and re-emitted on every reconnect
  // (the server clears its subscriber Set on disconnect); a bare emit here only
  // worked while a sibling Layout hook happened to re-subscribe the same socket.
  useSocketSubscription('cos');

  useEffect(() => {
    // Handle agent completion events
    const handleAgentCompleted = (data) => {
      const agentId = data?.id || data?.agentId;

      // Only offer a rating the server will accept: the same shared predicate
      // gates submitAgentFeedback, so an autonomous run (a scheduled claim-issue
      // task, an improvement task) no longer pops a card whose thumbs answer
      // "Can only submit feedback for completed agents". It also skips system
      // agents and Resume/Relaunch handoffs — the run the task was handed to
      // raises this toast itself when it actually finishes.
      if (!agentId || !isAgentFeedbackEligible(data) || shownFeedbackFor.current.has(agentId)) {
        return;
      }

      // Mark as shown to prevent duplicates
      shownFeedbackFor.current.add(agentId);

      // Generate unique toast ID
      const toastId = `feedback-${agentId}`;

      // Show custom toast with inline feedback and expandable output
      toast(
        (t) => (
          <Suspense fallback={null}>
            <AgentFeedbackToast
              t={t}
              agentData={data}
              onFeedback={submitFeedback}
            />
          </Suspense>
        ),
        {
          id: toastId,
          duration: Infinity, // Component manages its own auto-dismiss
          label: 'Agent finished — rate the result',
          // The card's bound lives in AUTO_DISMISS_MS, not in `duration`, so
          // the toast layer has to be told about it or its shorter default
          // folds the rating buttons away mid-life. Still folds once the card
          // is expanded: that clears the dismiss timer above, and an unbounded
          // 480px card in the corner is exactly what eats clicks.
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

    // Register handler
    const stopAgentCompleted = subscribeSocketEvent('cos:agent:completed', handleAgentCompleted);

    return () => {
      stopAgentCompleted();
    };
  }, [submitFeedback]);

  // Clean up old entries periodically (keep last 50)
  useEffect(() => {
    // biome-ignore lint/plugin/lint-no-view-interval: Trims an in-memory shown-feedback set every minute; no I/O.
    const cleanup = setInterval(() => {
      const entries = Array.from(shownFeedbackFor.current);
      if (entries.length > 50) {
        shownFeedbackFor.current = new Set(entries.slice(-50));
      }
    }, 60000); // Every minute

    return () => clearInterval(cleanup);
  }, []);
}
