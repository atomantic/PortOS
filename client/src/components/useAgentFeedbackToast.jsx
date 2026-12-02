/**
 * Agent completion toast with thumbs-up/down UI.
 *
 * Use when: Show actionable agent-run completion feedback.
 */

import { Suspense, useState, useEffect, useCallback, useRef } from 'react';
import toast from './ui/Toast';
import { ThumbsUp, ThumbsDown, Loader2, AlertTriangle } from './icons';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import { useSocketSubscription } from '../hooks/useSocketSubscription';
import { getCosAgent, submitCosAgentFeedback } from '../services/apiAppShell.js';
import { lazyWithReload } from '../utils/lazyWithReload';
import { isAgentFeedbackEligible } from '../lib/cosAgentFeedback';
import { agentIssueLinkifier } from '../lib/issueRefs';

// OutputBlocks pulls in MarkdownOutput; load it only when a user expands an
// agent completion toast so the cold-load shell stays free of markdown rendering.
const OutputBlocks = lazyWithReload(() => import('./cos/OutputBlocks'));

const AUTO_DISMISS_MS = 15000;

/**
 * Toast content component with expandable output and smart auto-dismiss.
 * When collapsed: auto-dismisses after 15s, shows dismiss button.
 * When expanded: no auto-dismiss, no dismiss — must give feedback or collapse first.
 */
function AgentFeedbackToast({ t, agentData, onFeedback }) {
  const [expanded, setExpanded] = useState(false);
  const [output, setOutput] = useState(agentData?.output || []);
  const [loadingOutput, setLoadingOutput] = useState(false);
  const dismissTimer = useRef(null);
  // Supersession token for the agent-output read below.
  const outputRequestRef = useRef(0);

  const agentId = agentData?.id || agentData?.agentId;
  const taskDesc = agentData?.metadata?.taskDescription || agentData?.taskId || 'Task';
  const shortDesc = taskDesc.length > 50 ? taskDesc.substring(0, 50) + '...' : taskDesc;
  const success = agentData?.result?.success;
  const warnings = agentData?.result?.warnings;

  // Auto-dismiss timer: active when collapsed, cleared when expanded
  useEffect(() => {
    if (dismissTimer.current) clearTimeout(dismissTimer.current);
    if (!expanded) {
      dismissTimer.current = setTimeout(() => toast.dismiss(t.id), AUTO_DISMISS_MS);
    }
    return () => {
      if (dismissTimer.current) clearTimeout(dismissTimer.current);
    };
  }, [expanded, t.id]);

  // Fetch output on expand if not already loaded
  useEffect(() => {
    if (!(expanded && output.length === 0 && !loadingOutput && agentId)) return;
    // A request-generation ref, not a `let active` flag: `loadingOutput` is in this
    // effect's own dependency array, so the write below re-runs the effect
    // immediately and a lifetime-scoped flag would be flipped by its own
    // cleanup before the response landed. The re-run early-returns without
    // bumping, so the in-flight request stays current and only a genuinely
    // newer one supersedes it.
    const req = ++outputRequestRef.current;
    const current = () => req === outputRequestRef.current;
    setLoadingOutput(true);
    getCosAgent(agentId, { silent: true })
      .then(data => { if (current()) setOutput(data?.output || []); })
      .catch(err => console.warn('fetch agent output:', err?.message ?? String(err)))
      .finally(() => { if (current()) setLoadingOutput(false); });
  }, [expanded, output.length, loadingOutput, agentId]);

  return (
    <div className={`flex flex-col gap-2 transition-all ${expanded ? 'w-full sm:w-[480px] max-w-[calc(100vw-2rem)]' : 'max-w-xs'}`}>
      {/* Header */}
      <div className="flex items-center gap-2">
        <span className={success ? 'text-green-500' : 'text-red-500'}>
          {success ? '✓' : '✗'}
        </span>
        <span className="font-medium text-white text-sm flex-1">Agent completed</span>
        <button
          onClick={() => setExpanded(!expanded)}
          className="text-xs text-gray-500 hover:text-white transition-colors"
        >
          {expanded ? 'Hide' : 'Show'}
        </button>
      </div>

      {/* Task description */}
      <p className={`text-xs text-gray-400 ${expanded ? '' : 'truncate'}`} title={taskDesc}>
        {expanded ? taskDesc : shortDesc}
      </p>

      {/* Cleanup warnings */}
      {warnings?.length > 0 && (
        <div className="flex items-start gap-1.5 text-yellow-400 text-xs bg-yellow-500/10 rounded px-2 py-1.5">
          <AlertTriangle size={12} className="shrink-0 mt-0.5" />
          <div>{warnings.map((w, i) => <p key={i}>{w}</p>)}</div>
        </div>
      )}

      {/* Expanded output */}
      {expanded && (
        <div className="border-t border-port-border/30 pt-2 max-h-[400px] overflow-y-auto">
          {loadingOutput ? (
            <div className="flex items-center gap-2 text-gray-500 text-xs">
              <Loader2 size={12} className="animate-spin" />
              Loading output...
            </div>
          ) : output.length > 0 ? (
            <Suspense fallback={<div className="flex items-center gap-2 text-gray-500 text-xs"><Loader2 size={12} className="animate-spin" />Loading output...</div>}>
              <OutputBlocks output={output} linkifyText={agentIssueLinkifier(agentData)} />
            </Suspense>
          ) : (
            <div className="text-xs text-gray-500">No output captured</div>
          )}
        </div>
      )}

      {/* Feedback buttons */}
      <div className="flex items-center gap-2 pt-1 border-t border-port-border/30">
        <span className="text-xs text-gray-500">Was this helpful?</span>
        <div className="flex gap-2 ml-auto">
          <button
            onClick={() => onFeedback(agentId, 'positive', t.id)}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded bg-green-500/20 hover:bg-green-500/30 text-green-400 transition-colors"
            title="Helpful"
            aria-label="Mark as helpful"
          >
            <ThumbsUp size={16} />
          </button>
          <button
            onClick={() => onFeedback(agentId, 'negative', t.id)}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded bg-red-500/20 hover:bg-red-500/30 text-red-400 transition-colors"
            title="Not helpful"
            aria-label="Mark as not helpful"
          >
            <ThumbsDown size={16} />
          </button>
          {!expanded && (
            <button
              onClick={() => toast.dismiss(t.id)}
              className="p-1.5 rounded text-gray-500 hover:text-gray-300 transition-colors"
              title="Dismiss"
              aria-label="Dismiss notification"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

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
          <AgentFeedbackToast
            t={t}
            agentData={data}
            onFeedback={submitFeedback}
          />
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
