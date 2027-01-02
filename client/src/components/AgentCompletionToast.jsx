/**
 * Agent-completion toast body, loaded on demand by useAgentCompletionToast.
 *
 * The socket hook stays eager; this UI (output fetch, linkifier) stays out of the cold-load bundle.
 */

import { Suspense, useState, useEffect } from 'react';
import toast from './ui/Toast';
import { AlertTriangle, Clock, X } from './icons';
import { Link } from '../lib/router/index.js';
import { isAwaitingGithubCi } from '../lib/agentOutcome';
import { getCosAgent } from '../services/apiAppShell.js';
import { lazyWithReload } from '../lib/lazyWithReload';
import { agentIssueLinkifier } from '../lib/issueRefs';
import { AUTO_DISMISS_MS } from './useAgentCompletionToast.jsx';
import InlineStatus from './ui/InlineStatus';

// OutputBlocks pulls in MarkdownOutput; load it only when a user expands an
// agent completion toast so the cold-load shell stays free of markdown rendering.
const OutputBlocks = lazyWithReload(() => import('./cos/OutputBlocks'));

/**
 * Toast content component with expandable output and smart auto-dismiss.
 * Collapsed, it auto-dismisses after 15s; expanded, it stays until closed.
 */
export default function AgentCompletionToast({ t, agentData }) {
  const [expanded, setExpanded] = useState(false);
  // null = not read yet; an empty array is a run that captured no output.
  const [output, setOutput] = useState(agentData?.output?.length ? agentData.output : null);
  const [outputFailed, setOutputFailed] = useState(false);

  const agentId = agentData?.id || agentData?.agentId;
  const taskDesc = agentData?.metadata?.taskDescription || agentData?.taskId || 'Task';
  const shortDesc = taskDesc.length > 50 ? taskDesc.substring(0, 50) + '...' : taskDesc;
  const success = agentData?.result?.success;
  // A run waiting for GitHub CI reports `success: false` but is not a failure.
  const waiting = isAwaitingGithubCi(agentData);
  const warnings = agentData?.result?.warnings;

  // Auto-dismiss timer: active when collapsed, cleared when expanded
  useEffect(() => {
    if (expanded) return undefined;
    const timer = setTimeout(() => toast.dismiss(t.id), AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [expanded, t.id]);

  // Read the output on expand; a failed read is retried by hiding and showing again.
  useEffect(() => {
    if (!(expanded && output === null && agentId)) return;
    let active = true;
    setOutputFailed(false);
    getCosAgent(agentId, { silent: true })
      .then(data => { if (active) setOutput(data?.output || []); })
      .catch(() => { if (active) setOutputFailed(true); });
    return () => { active = false; };
  }, [expanded, output, agentId]);

  const loadingOutput = (
    <InlineStatus as="div" iconSize={12} className="flex items-center gap-2 text-port-text-muted text-xs">Loading output...</InlineStatus>
  );

  return (
    <div className={`flex flex-col gap-2 transition-all ${expanded ? 'w-full sm:w-[480px] max-w-[calc(100vw-2rem)]' : 'max-w-xs'}`}>
      {/* Header */}
      <div className="flex items-center gap-2">
        {waiting ? <Clock size={14} aria-hidden="true" className="text-port-text-muted" /> : (
          <span aria-hidden="true" className={success ? 'text-port-success' : 'text-port-error'}>
            {success ? '✓' : '✗'}
          </span>
        )}
        <span className="font-medium text-port-text text-sm flex-1">
          {waiting ? 'Waiting for GitHub' : `Agent ${success ? 'succeeded' : 'failed'}`}
        </span>
        <button
          type="button"
          onClick={() => toast.dismiss(t.id)}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded text-port-text-muted hover:text-port-text transition-colors"
          title="Dismiss"
          aria-label="Dismiss notification"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      {/* Task description */}
      <p className={`text-xs text-port-text-muted ${expanded ? '' : 'truncate'}`} title={taskDesc}>
        {expanded ? taskDesc : shortDesc}
      </p>

      {/* Cleanup warnings */}
      {warnings?.length > 0 && (
        <div className="flex items-start gap-1.5 text-port-warning text-xs bg-port-warning/10 rounded px-2 py-1.5">
          <AlertTriangle size={12} className="shrink-0 mt-0.5" />
          <div>{warnings.map((w, i) => <p key={i}>{w}</p>)}</div>
        </div>
      )}

      {/* Expanded output */}
      {expanded && (
        <div className="border-t border-port-border/30 pt-2 max-h-[400px] overflow-y-auto">
          {outputFailed ? (
            <div role="alert" className="text-xs text-port-warning">Could not load the output.</div>
          ) : output === null ? (
            loadingOutput
          ) : output.length > 0 ? (
            <Suspense fallback={loadingOutput}>
              <OutputBlocks output={output} linkifyText={agentIssueLinkifier(agentData)} />
            </Suspense>
          ) : (
            <div className="text-xs text-port-text-muted">No output captured</div>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-1 border-t border-port-border/30">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          className="min-h-[44px] text-xs text-port-text-muted hover:text-port-text transition-colors"
        >
          {expanded ? 'Hide output' : 'Show output'}
        </button>
        <Link
          to={`/cos/agents/${encodeURIComponent(agentId)}`}
          onClick={() => toast.dismiss(t.id)}
          className="min-h-[44px] inline-flex items-center text-xs text-port-accent hover:underline"
        >
          View run
        </Link>
      </div>
    </div>
  );
}
