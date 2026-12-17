/**
 * Rendered body of the agent-completion feedback toast. Loaded on demand by
 * useAgentFeedbackToast so the socket hook stays eager while this UI (output
 * fetch, linkifier, rating buttons) stays out of the cold-load bundle.
 */

import { Suspense, useState, useEffect, useRef } from 'react';
import toast from './ui/Toast';
import { ThumbsUp, ThumbsDown, Loader2, AlertTriangle } from './icons';
import { getCosAgent } from '../services/apiAppShell.js';
import { lazyWithReload } from '../lib/lazyWithReload';
import { agentIssueLinkifier } from '../lib/issueRefs';
import { AUTO_DISMISS_MS } from './useAgentFeedbackToast.jsx';

// OutputBlocks pulls in MarkdownOutput; load it only when a user expands an
// agent completion toast so the cold-load shell stays free of markdown rendering.
const OutputBlocks = lazyWithReload(() => import('./cos/OutputBlocks'));

/**
 * Toast content component with expandable output and smart auto-dismiss.
 * When collapsed: auto-dismisses after 15s, shows dismiss button.
 * When expanded: no auto-dismiss, no dismiss — must give feedback or collapse first.
 */
export default function AgentFeedbackToast({ t, agentData, onFeedback }) {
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
