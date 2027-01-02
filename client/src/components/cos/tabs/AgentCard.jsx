import { memo, useCallback, useMemo, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { AlertTriangle, ExternalLink, Skull, Target } from '../../icons';
import { hydrateCosAgentDescription } from '../../../services/apiAgents.js';
import { normalizeBrainScanReportPath } from '../../../services/apiBrain.js';
import MarkdownOutput from '../MarkdownOutput';
import CollapsibleText from '../../ui/CollapsibleText';
import { isSystemAgent as isSystemAgentRecord } from '../../../lib/cosAgentFeedback';
import AgentResultLine, { SecurityScanEvidence } from '../AgentResultLine';
import DeliveryStatus from '../DeliveryStatus';
import AuditSourceEvidence from '../AuditSourceEvidence';
import { isSafeHref } from '../../../lib/isSafeHref.js';
import { AgentProgress, AgentRuntimeStatus } from './AgentRuntimeStatus';
import AgentMemoriesUsed from './AgentMemoriesUsed';
import { agentIssueLinkifier } from '../../../lib/issueRefs';
import AgentCardHeader from './AgentCardHeader.jsx';
import AgentConfigurationBadges from './AgentConfigurationBadges.jsx';
import AgentTranscriptPanel from './AgentTranscriptPanel.jsx';
import AgentPromptDrawer from './AgentPromptDrawer.jsx';
import AgentFeedbackForm from './AgentFeedbackForm.jsx';
import AgentCardBtw from './AgentCardBtw.jsx';
import { useAgentCardState } from './useAgentCardState.js';
import { useAgentLiveOutput } from '../cosLiveStore';
import { taskPath } from '../crossLinks.js';

// Pre-compiled regexes for normalizeDescriptionToMarkdown
// Avoid lookbehind to support older Safari/iOS runtimes
const RE_NUMBERED_LIST = /([.!?:]) (\d+)\. /g;
const RE_DASH_LIST = /([.!?:]) - /g;
const RE_SECTION_LABELS = / (Expected output|Steps|Success criteria|Actionable focus|Focus|Suggestions?|Notes?|Context|Requirements?|Constraints?|Result|Output|Summary|Details)([: ])/gi;

// Normalize raw task description text into markdown for readable rendering.
// Descriptions often arrive as a single long line with embedded numbered lists,
// bullet points, and section headers. This splits them onto separate lines so
// ReactMarkdown can format them properly.
function normalizeDescriptionToMarkdown(text) {
  if (!text) return '';
  return text
    .replace(RE_NUMBERED_LIST, '$1\n$2. ')
    .replace(RE_DASH_LIST, '$1\n- ')
    .replace(RE_SECTION_LABELS, '\n\n**$1**$2')
    .trim();
}

// Markdown-rendered task description, height-clamped behind a Show more toggle.
// `line-clamp` can't clamp this — MarkdownOutput emits block children — so it
// uses CollapsibleText's max-height variant, which measures the real overflow
// instead of guessing from a character count.
// The listing bounds `metadata.taskDescription` (server/lib/cos/cosAgentListProjection.js),
// which is exactly what the clamped preview needs and 68% less to download. The
// rest arrives only if the reader opens it — `onExpand` fires once per mount, so
// collapsing and re-opening never re-fetches.
function TaskDescription({ agent, remote }) {
  const preview = agent.metadata?.taskDescription || agent.taskId;
  const [hydrated, setHydrated] = useState(null);
  const text = hydrated ?? preview;
  const md = useMemo(() => normalizeDescriptionToMarkdown(text), [text]);
  const linkifyIssues = useMemo(() => agentIssueLinkifier(agent), [agent]);
  // `!remote` for the same reason the transcript fetch below carries it: a peer's
  // agent id means nothing to THIS instance's /cos/agents/:id, so hydrating it
  // would either 404 or read a local run that happens to share the id.
  const clipped = Boolean(agent.metadata?.taskDescriptionTruncated) && !remote;

  const hydrate = useCallback(async () => {
    const full = await hydrateCosAgentDescription(agent);
    setHydrated(full.metadata?.taskDescription ?? null);
  }, [agent]);

  if (!text) return null;

  return (
    <div className="mb-2">
      {/* `forceToggle` because a clipped preview is LOSSY, not merely clamped:
          the toggle is the only route to text the browser never received, so it
          must not depend on the preview happening to overflow its height cap. */}
      <CollapsibleText
        id={`agent-desc-${agent.id}`}
        className="text-sm"
        forceToggle={clipped}
        onExpand={clipped ? hydrate : null}
      >
        <MarkdownOutput content={md} linkifyText={linkifyIssues} />
      </CollapsibleText>
    </div>
  );
}

// Goal-fidelity record of an older run: did it build what the task asked for?
// The review was removed (#25527) and no new run is judged, but runs recorded
// before that (or synced from a peer on an older version) still carry
// `result.goalFidelity`, so the card renders what it says.
//
// `missing` / `unrequested` are model-authored text derived from an untrusted
// diff, so they render as plain list items — never a link, path, or command.
const GOAL_FIDELITY_TONE = {
  ship: { border: 'border-port-success/30', text: 'text-port-success', label: 'Delivers the objective' },
  'fix-first': { border: 'border-port-warning/30', text: 'text-port-warning', label: 'Delivers it, with gaps' },
  rethink: { border: 'border-port-error/40', text: 'text-port-error', label: 'Does not deliver the objective' }
};

const GOAL_FIDELITY_NO_VERDICT_LABEL = {
  'reviewer-timeout': 'reviewer timed out',
  'reviewer-error': 'reviewer failed',
  'reviewer-output-limit': "the reviewer's reply was cut at the output limit",
  'input-too-large': 'input was too large',
};

function GoalFidelityPanel({ review }) {
  if (review.notJudged) {
    const reason = GOAL_FIDELITY_NO_VERDICT_LABEL[review.reason];
    return (
      <div className="mt-2 flex flex-wrap items-center gap-1 text-[11px] text-gray-400">
        <Target size={10} aria-hidden="true" />
        <span>Goal fidelity: not judged{reason ? ` (${reason})` : ''}</span>
      </div>
    );
  }
  const tone = GOAL_FIDELITY_TONE[review?.verdict];
  if (!tone) return null;
  const overturned = review.overturned;
  const presentation = overturned
    ? { border: 'border-port-success/30', text: 'text-port-success', label: 'Overturned' }
    : tone;
  return (
    <div className={`mt-2 bg-port-bg/50 border rounded p-2.5 ${presentation.border}`}>
      <div className={`text-[11px] flex flex-wrap items-center gap-1 ${presentation.text}`}>
        <Target size={10} aria-hidden="true" />
        Goal fidelity: {presentation.label}
        <span className="min-w-0 [overflow-wrap:anywhere] text-gray-500">
          {/* A forge-established verdict has no reviewer model and read no diff —
              say where it came from rather than leaving the reader to assume a
              local model produced it. */}
          ({review.verdict}{review.source === 'forge-outcome' ? ' · forge-verified' : ''}
          {review.model ? ` · ${review.model}` : ''}{review.diffTruncated ? ' · partial diff' : ''})
        </span>
      </div>
      {overturned && (
        <p className="mt-1.5 text-xs text-gray-400">
          Overturned after investigation · context gap: {overturned.gap}
        </p>
      )}
      {review.missing?.length > 0 && (
        <div className="mt-1.5 text-xs text-gray-400">
          <span className="text-gray-500">Asked for but missing:</span>
          <ul className="list-disc list-inside">
            {review.missing.map((item, i) => <li key={i}>{item}</li>)}
          </ul>
        </div>
      )}
      {review.unrequested?.length > 0 && (
        <div className="mt-1.5 text-xs text-gray-400">
          <span className="text-gray-500">Not asked for:</span>
          <ul className="list-disc list-inside">
            {review.unrequested.map((item, i) => <li key={i}>{item}</li>)}
          </ul>
        </div>
      )}
      {review.evidence && <p className="mt-1.5 text-xs text-gray-400">{review.evidence}</p>}
      <GoalFidelityFollowUp followUp={review.followUp} />
    </div>
  );
}

// What the automatic follow-up (since removed) did with this finding: the issue
// it filed or reused, and the task it queued. Runs recorded before the removal
// still carry it, so the card keeps rendering it.
function GoalFidelityFollowUp({ followUp }) {
  if (!followUp) return null;
  const { issue, issueError, taskId, taskApprovalRequired, taskDuplicate, taskError } = followUp;
  const issueLabel = issue?.url && `${issue.duplicate ? 'Already tracked as' : 'Filed as'} ${issue.number ? `#${issue.number}` : 'an issue'}`;
  // "Queued" is wrong for a task the loop policy held for the user and wrong
  // for one that folded into an existing investigation — both exist, but only
  // one of the three is going to run on its own.
  const taskLabel = taskApprovalRequired
    ? 'Follow-up task awaiting your approval'
    : taskDuplicate
      ? 'Folded into the follow-up task already open'
      : 'View the queued follow-up task';
  return (
    <div className="mt-1.5 text-xs text-gray-400 flex flex-col gap-0.5">
      {isSafeHref(issue?.url) ? (
        <a href={issue.url} target="_blank" rel="noreferrer" className="text-port-accent hover:underline w-fit">
          {issueLabel}
        </a>
      ) : issueLabel && <span>{issueLabel}</span>}
      {/* `status`, not `alert`: these report a background follow-up the user
          did not trigger, so they are passive news, not a response to an action. */}
      {issueError && <span role="status" className="text-port-warning">No issue filed: {issueError}</span>}
      {taskId && (
        <Link className="text-port-accent hover:underline w-fit" to={`/cos/tasks?task=${encodeURIComponent(taskId)}&source=internal`}>
          {taskLabel}
        </Link>
      )}
      {taskError && <span role="status" className="text-port-warning">No follow-up queued: {taskError}</span>}
    </div>
  );
}

const AgentCard = memo(function AgentCard({ agent, providers, pendingPermission = null, onPause, onKill, onDelete, onResume, onRelaunch, completed, paused = false, liveOutput, durations, onFeedbackChange, remote, peerName, initiallyExpanded = false }) {
  // Every surface of this card that renders the agent's own prose resolves a
  // bare `#7640` against the run's tracker through the one resolver.
  const linkifyIssues = useMemo(() => agentIssueLinkifier(agent), [agent]);
  // Retired by Resume/Relaunch: this run handed its task to a continuation
  // instead of reaching a verdict, so it is neither a success nor a failure.
  const isSystemAgent = isSystemAgentRecord(agent);
  const inactive = completed || paused;
  const resolvedLiveOutput = useAgentLiveOutput(inactive ? null : agent.id, liveOutput);
  const { transcript, runtime, prompt } = useAgentCardState({ agent, completed, inactive, initiallyExpanded, liveOutput: resolvedLiveOutput, remote, durations });
  const { expanded, setExpanded, output } = transcript;
  const { durationEstimate, duration, remainingTime, processStats, noShellReason, prefillReason, prefillLabel, progress } = runtime;
  const cleanupTracked = Boolean(agent.metadata?.cleanupOutcome);

  return (
    <div role="group" aria-label={`Agent ${agent.id}`} className={`min-w-0 bg-port-card border rounded-lg overflow-hidden ${completed && expanded ? 'col-span-full' : ''} ${
      agent.deliveryPending || (!inactive && pendingPermission) ? 'border-port-warning/40' : inactive
        ? 'border-port-border'
        : 'border-port-accent/50'
    }`}>
      <div className={completed ? "p-3 [overflow-wrap:anywhere]" : "p-4"}>
        <AgentCardHeader
          agent={agent}
          inactive={inactive}
          isSystemAgent={isSystemAgent}
          remote={remote}
          peerName={peerName}
          paused={paused}
          pendingPermission={pendingPermission}
          controls={{ completed, remote, hasOutput: output.length > 0, expanded, setExpanded, onRelaunch, onPause, onKill, onResume, onDelete }}
        />

        {!inactive && pendingPermission && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-port-warning/40 bg-port-warning/10 px-2.5 py-2 text-xs text-port-text">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="font-medium text-port-warning">
                Waiting for permission: {pendingPermission.toolName}
              </p>
              {pendingPermission.operation && (
                <p className="truncate font-mono text-port-text-muted" title={pendingPermission.operation}>
                  {pendingPermission.operation}
                </p>
              )}
            </div>
            <Link
              to={pendingPermission.taskId ? taskPath(pendingPermission.taskId) : '/cos/dashboard'}
              className="inline-flex min-h-9 shrink-0 items-center text-xs font-medium text-port-accent underline pointer-coarse:min-h-11"
            >
              Review request
            </Link>
          </div>
        )}

        <AgentRuntimeStatus
          inactive={inactive}
          durationEstimate={durationEstimate}
          duration={duration}
          remainingTime={remainingTime}
          completed={completed}
          completedAt={agent.completedAt}
          processStats={processStats}
          tuiSessionId={agent.metadata?.tuiSessionId}
          noShellReason={noShellReason}
          prefillReason={prefillReason}
          prefillLabel={prefillLabel}
          remote={remote}
          onOpenPrompt={prompt.openPromptModal}
          pid={agent.pid}
        />
        <TaskDescription agent={agent} remote={remote} />
        <AgentMemoriesUsed injectedMemories={agent.metadata?.injectedMemories} />

        {/* JIRA ticket info */}
        {agent.metadata?.jiraTicketId && (
          <div className="flex items-center gap-2 mb-2">
            <span className="px-2 py-0.5 text-xs bg-port-accent/20 text-port-accent rounded font-mono">
              {agent.metadata.jiraTicketId}
            </span>
            {agent.metadata?.jiraTicketUrl && (
              <a
                href={agent.metadata.jiraTicketUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-xs text-port-accent hover:text-port-accent/80 transition-colors"
                title="Open JIRA ticket in new tab"
              >
                View ticket
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}
          </div>
        )}

        {agent.metadata?.providerNote && (
          <p className="mb-2 text-xs text-port-warning">{agent.metadata.providerNote}</p>
        )}
        {agent.metadata?.blenderReadiness && agent.metadata.blenderReadiness.status !== 'ready' && (
          <p className="mb-2 text-xs text-port-warning">{agent.metadata.blenderReadiness.summary}</p>
        )}
        <AgentConfigurationBadges agent={agent} providers={providers} />
        <AgentLiveActivity inactive={inactive} output={output} />
        <AgentCardBtw agent={agent} inactive={inactive} remote={remote} />

        <AgentProgress
          inactive={inactive}
          durationEstimate={durationEstimate}
          progress={progress}
          remainingTime={remainingTime}
        />
        <AgentCompletionEvidence agent={agent} completed={completed} cleanupTracked={cleanupTracked} />
        <AgentFeedbackForm agent={agent} remote={remote} onFeedbackChange={onFeedbackChange} />
      </div>

      {expanded && (
        <AgentTranscriptPanel agent={agent} completed={completed} inactive={inactive} remote={remote}
          cleanupTracked={cleanupTracked} linkifyIssues={linkifyIssues} transcript={transcript} />
      )}
      <AgentPromptDrawer prompt={prompt} />
    </div>
  );
});

export default AgentCard;

function AgentLiveActivity({ inactive, output }) {
  const lastOutput = output.length > 0 ? output[output.length - 1]?.line : null;
  // Extract recent tool activity (last few tool lines) for live display
  const recentActivity = useMemo(() => {
    if (inactive || output.length === 0) return [];
    const recent = [];
    // Walk backwards to find the last 3 tool actions (🔧 lines with their → details)
    for (let i = output.length - 1; i >= 0 && recent.length < 6; i--) {
      const line = output[i]?.line || '';
      if (line.startsWith('🔧') || line.startsWith('  →')) {
        recent.unshift(output[i]);
      }
    }
    return recent;
  }, [inactive, output]);

  // Count total tool invocations
  const toolCount = useMemo(() => {
    return output.filter(o => o?.line?.startsWith('🔧')).length;
  }, [output]);

  return (
    <>
      {!inactive && recentActivity.length > 0 && (
        <div className="text-xs font-mono bg-port-bg/50 px-2 py-1.5 rounded space-y-0.5">
          {recentActivity.map((o, i) => {
            const line = o.line || '';
            if (line.startsWith('🔧')) {
              return <div key={i} className="text-gray-400 truncate">{line}</div>;
            }
            if (line.startsWith('  →')) {
              return <div key={i} className="text-gray-500 truncate pl-4">{line.substring(4)}</div>;
            }
            return <div key={i} className="text-gray-500 truncate">{line.substring(0, 100)}</div>;
          })}
          {toolCount > 3 && (
            <div className="text-gray-600 text-[10px]">{toolCount} tools used</div>
          )}
        </div>
      )}
      {!inactive && recentActivity.length === 0 && lastOutput && (
        <div className="text-xs text-gray-500 font-mono truncate bg-port-bg/50 px-2 py-1 rounded">
          {lastOutput.substring(0, 100)}
        </div>
      )}
    </>
  );
}

function AgentCompletionEvidence({ agent, completed, cleanupTracked }) {
  return (
    <>
      <AuditSourceEvidence evidence={agent.metadata?.auditSourceEvidence} />
      {agent.deliveryPending && <DeliveryStatus agent={agent} />}

      {!agent.result && <SecurityScanEvidence scanner={agent.metadata?.securityScan} control={agent.metadata?.securityScanControl} />}

      {agent.result && (
        <div className="flex items-center gap-4 flex-wrap">
          <AgentResultLine agent={agent} />
          {/* Cleanup warnings */}
          {agent.result.warnings?.length > 0 && (
            <div className="text-sm text-port-warning flex items-start gap-2">
              <AlertTriangle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
              {cleanupTracked ? <details>
                <summary className="cursor-pointer">Earlier cleanup warnings</summary>
                {agent.result.warnings.map((w, i) => <p key={i}>{w}</p>)}
              </details> : <div>
                {agent.result.warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </div>}
            </div>
          )}
        </div>
      )}

      {agent.result?.goalFidelity && <GoalFidelityPanel review={agent.result.goalFidelity} />}
      {completed && agent.metadata?.malwareScan?.reportUrl && (
        <a
          href={normalizeBrainScanReportPath(agent.metadata.malwareScan.reportUrl)}
          className={`mt-2 inline-flex items-center gap-1 text-xs hover:underline ${agent.metadata.malwareScan.verdict === 'DANGEROUS' ? 'text-port-error' : 'text-port-accent'}`}
        >
          {agent.metadata.malwareScan.verdict === 'DANGEROUS' ? <Skull size={13} /> : <ExternalLink size={13} />}
          View scan report{agent.metadata.malwareScan.verdict ? ` (${agent.metadata.malwareScan.verdict})` : ''}
        </a>
      )}
    </>
  );
}
