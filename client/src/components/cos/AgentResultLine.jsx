import { Fragment } from 'react';
import { Link } from '../../lib/router/index.js';
import { CheckCircle, AlertCircle, Clock, RotateCcw } from '../icons';
import { formatCount, formatUsd } from '../../lib/formatters';
import { isAgentHandoff, isAwaitingGithubCi, agentHandoffReason, normalizeTaskOutcome, isTaskDeliveryComplete } from '../../lib/agentOutcome';

/** Shared delivery and execution verdict for cards and the Resume dialog. */
export default function AgentResultLine({ agent, className = '' }) {
  const state = deriveAgentResultState(agent);
  if (!state.hasResult) return null;
  return (
    <div className={`text-sm ${state.tone} min-w-0 max-w-full ${className}`.trim()}>
      <ResultVerdict state={state} agent={agent} />
      <CleanupEvidence state={state} />
      <InterruptionEvidence interruption={state.interruption} />
      {!state.handoff && state.cleanupTracked && <CleanupStatus cleanup={state.cleanup} outcome={state.outcome} />}
      <SecurityScanEvidence scanner={state.scanner} control={agent.metadata?.securityScanControl} />
      <AssessmentEvidence assessment={state.assessment} handoff={state.handoff} />
      <ValidationEvidence state={state} />
    </div>
  );
}

/** Derive display decisions without coupling them to React rendering. */
export function deriveAgentResultState(agent) {
  const result = agent?.result;
  const metadata = agent?.metadata || {};
  if (!result) return { hasResult: false };

  const handoff = isAgentHandoff(agent);
  const waiting = isAwaitingGithubCi(agent);
  const outcome = normalizeTaskOutcome(result.taskOutcome);
  const executionSuccess = result.executionSuccess ?? result.success;
  const assessment = selectAssessment(metadata.auditAssessment, result.auditAssessment);
  const cleanup = metadata.cleanupOutcome;
  const cleanupTracked = metadata.recoveryOrigin?.subsystem === 'repository-cleanup' || Boolean(cleanup);
  const worktreeHeld = metadata.completionCleanup?.stages?.worktree?.status === 'held';
  const cleanupComplete = isCleanupComplete(cleanup);
  const cleanupPending = worktreeHeld || (cleanupTracked && !cleanupComplete);
  const cleanupResolved = cleanupComplete && outcome?.recovery?.mode === 'cleanup';
  const deliveryHeld = ['blocked', 'incomplete'].includes(outcome?.status) && !cleanupResolved;
  const deliveryComplete = isTaskDeliveryComplete(agent) || cleanupResolved;
  const publicationValidation = metadata.publicationValidation;
  const scanner = metadata.securityScan;
  const interruption = metadata.executionInterruption || result.executionInterruption;
  const validationFailed = result.validationPassed === false;
  const publicationIncomplete = ['running', 'blocked'].includes(publicationValidation?.status);
  const reviewWithheld = typeof result.reviewWithheld === 'string' ? result.reviewWithheld : null;
  const incomplete = Boolean(reviewWithheld) || hasIncompleteEvidence({ cleanupPending, interruption, scanner, assessment, validationFailed, publicationIncomplete });
  return {
    hasResult: true, handoff, waiting, outcome, executionSuccess, assessment, reviewWithheld,
    cleanup, cleanupTracked, cleanupComplete, worktreeHeld,
    merged: cleanup?.committedIntegrationVerified === true, mergedPullRequests: mergedPullRequestUrls(metadata),
    deliveryHeld, deliveryComplete, interruption, scanner, validationFailed,
    publicationValidation, publicationIncomplete, incomplete,
    tone: resultTone({ handoff, waiting, executionSuccess, incomplete, deliveryHeld, deliveryComplete }),
  };
}

function selectAssessment(metadataAssessment, resultAssessment) {
  return [metadataAssessment, resultAssessment].find(value => value?.status === 'recorded')
    || metadataAssessment || resultAssessment;
}

/** The run's merged pull requests, as the forge reported them: its own, and the one it was assigned to finish. */
function mergedPullRequestUrls(metadata) {
  const followUp = metadata.mergedReviewFollowUp;
  const assignedMerged = metadata.taskOutcomeSource === 'forge-verification' && followUp?.status === 'verified'
    && typeof followUp.prUrl === 'string' && !!followUp.prUrl
    && followUp.prUrl === metadata.reviewLoopMergeTarget?.url;
  return [...new Set([...(metadata.mergedPullRequests || []).map(pr => pr.url), ...(assignedMerged ? [followUp.prUrl] : [])])];
}

function hasIncompleteEvidence({ cleanupPending, interruption, scanner, assessment, validationFailed, publicationIncomplete }) {
  return Boolean(cleanupPending || interruption || (scanner && scanner.status !== 'completed')
    || (assessment && assessment.status !== 'recorded') || validationFailed || publicationIncomplete);
}

function resultTone({ handoff, waiting, executionSuccess, incomplete, deliveryHeld, deliveryComplete }) {
  if (handoff) return 'text-port-accent';
  if (waiting) return 'text-port-text-muted';
  if (!executionSuccess) return 'text-port-error';
  if (incomplete || deliveryHeld) return 'text-port-warning';
  if (deliveryComplete) return 'text-port-success';
  return 'text-port-text-muted';
}

function ResultVerdict({ state, agent }) {
  const { handoff, deliveryHeld, executionSuccess, outcome, incomplete, deliveryComplete } = state;
  return (
    <span className="flex items-center gap-2">
      {handoff ? <><RotateCcw size={14} aria-hidden="true" /> {agentHandoffReason(agent)}</>
        : state.waiting ? <><Clock size={14} aria-hidden="true" /> Waiting for GitHub</>
        : state.reviewWithheld && executionSuccess ? <><AlertCircle size={14} aria-hidden="true" /> No review posted</>
        : deliveryHeld && executionSuccess ? <><AlertCircle size={14} aria-hidden="true" /> {outcome.status === 'blocked' ? 'Task blocked' : 'Task incomplete'}</>
          : executionSuccess ? <><CheckCircle size={14} aria-hidden="true" /> {incomplete || !deliveryComplete ? 'Execution completed' : outcome?.status === 'no-action-needed' ? 'No action needed' : 'Completed successfully'}</>
            : <><AlertCircle size={14} aria-hidden="true" /> {agent?.result?.error || 'Failed'}</>}
    </span>
  );
}

function CleanupEvidence({ state }) {
  const { handoff, cleanupTracked, worktreeHeld, mergedPullRequests, merged, cleanupComplete, deliveryComplete, outcome } = state;
  if (handoff) return null;
  if (state.reviewWithheld) return <div>{state.reviewWithheld}</div>;
  return <>
    {mergedPullRequests.map(url => <div key={url}>Pull request merged: <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center pointer-coarse:min-h-11 underline">#{url.split('/').pop()}</a></div>)}
    {cleanupTracked && !mergedPullRequests.length && <div>{merged ? 'Code merged.' : cleanupComplete ? 'Local worktree cleaned up.' : deliveryComplete ? 'Delivery verified.' : 'Cleanup pending.'}</div>}
    {worktreeHeld && !cleanupTracked && <>
      <div>Local worktree cleanup is pending.</div>
      <div>Work that is not merged is kept. To clean up now, run branch reconcile from the <Link className="underline" to="/cos/schedule?task=branch-reconcile">schedule</Link>.</div>
    </>}
    {outcome?.reason && (!cleanupTracked || outcome.recovery?.mode === 'approval') && <div>{outcome.reason}</div>}
  </>;
}

function InterruptionEvidence({ interruption }) {
  if (!interruption) return null;
  const detail = interruption.category === 'content-refusal' ? 'provider safety refusal; automatic retry stopped' : interruption.category;
  return <div>Execution interrupted: {detail}</div>;
}

function AssessmentEvidence({ assessment, handoff }) {
  if (!assessment || handoff) return null;
  const labels = {
    recorded: 'Assessment saved',
    'persistence-failed': 'Assessment could not be saved',
    'not-attempted': 'Assessment not attempted',
  };
  return <div>{labels[assessment.status] || 'Assessment not verified as saved'}</div>;
}

function ValidationEvidence({ state }) {
  const { handoff, validationFailed, publicationIncomplete, publicationValidation } = state;
  return <>
    {!handoff && !state.waiting && validationFailed && <div>Delivery validation failed</div>}
    {!handoff && publicationIncomplete && <div>{publicationValidation.status === 'running' ? 'Publication checks running' : 'Publication blocked; worktree preserved'}</div>}
  </>;
}

function isCleanupComplete(cleanup) {
  return (cleanup?.status === 'verified' || cleanup?.status === 'already-absent')
    && (cleanup.unresolved == null || cleanup.unresolved === 0);
}

function CleanupStatus({ cleanup, outcome }) {
  const verified = isCleanupComplete(cleanup);
  const mergedAbsent = cleanup?.reason === 'already-absent-merged'
    || (cleanup?.status === 'already-absent' && cleanup.committedIntegrationVerified === true);
  const absent = cleanup?.status === 'already-absent';
  const owners = Array.isArray(cleanup?.owners) && cleanup.owners.length > 0;
  return (
    <div>
      <div>{verified ? mergedAbsent ? 'Local worktree already removed; merged delivery confirmed.' : absent ? 'Local worktree already removed.' : 'Local worktree cleaned up.'
        : absent && cleanup.total > 1 ? 'Other repository cleanup is pending.'
          : 'Local worktree cleanup is pending.'}</div>
      {!verified && (owners || cleanup?.taskId) && <div>{owners ? <>Next: wait for the current owner to finish.<CleanupHolders owners={cleanup.owners} /></>
        : <>Next: the <Link className="underline" to={`/cos/tasks?task=${encodeURIComponent(cleanup.taskId)}&source=internal`}>cleanup recovery task</Link> will finish cleanup.</>}</div>}
      <details className="mt-1 text-port-text-muted">
        <summary className="cursor-pointer pointer-coarse:min-h-11">Cleanup diagnostics</summary>
        <pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify({ cleanup: cleanup || null, reportedOutcome: outcome }, null, 2)}</pre>
      </details>
    </div>
  );
}

// The live run(s) a claim-owner hold waits on. Without them the card said only
// "claim-owner-ambiguous" and the operator had to hunt for the run (#12769).
function CleanupHolders({ owners }) {
  if (!Array.isArray(owners) || owners.length === 0) return null;
  return (
    <span className="break-words">
      {' '}— waiting on {owners.length === 1 ? 'live run' : 'live runs'}{' '}
      {owners.map((id, index) => (
        <Fragment key={id}>
          {index > 0 && ', '}
          <Link to={`/cos/agents/${encodeURIComponent(id)}`} className="font-mono underline">{id}</Link>
        </Fragment>
      ))}
    </span>
  );
}

export function SecurityScanEvidence({ scanner, control }) {
  if (!scanner) return null;
  return (
      <div className="mt-1 break-words">
        <div>Security scanner ({scanner.source === 'runner' ? 'runner observed' : 'agent reported'}): {control?.status || scanner.status}{control && ' (runner connection lost)'}</div>
        {scanner.status === 'invalid-input' && <div>Input rejected before scanner launch</div>}
        {scanner.baseline && <div>Committed baseline: {scanner.baseline.commit} · Tree: {scanner.baseline.tree}. Uncommitted files and submodules excluded; symlinks read as link text. Subsequent repairs are not certified.</div>}
        {scanner.preflight && <div>Input rejections: {formatCount(scanner.preflight.rejectedRequests)}{scanner.preflight.lastError && <> · Last: {scanner.preflight.lastError.field} item {formatCount(scanner.preflight.lastError.index + 1)} — {scanner.preflight.lastError.code}</>}</div>}
        <div>Model: {scanner.model ?? 'unknown'} · Effort: {scanner.effort ?? 'unknown'} · Auth: {scanner.auth}</div>
        <div>Estimated baseline: {scanner.estimatedCostUsd == null ? 'unknown' : formatUsd(scanner.estimatedCostUsd, { maximumFractionDigits: 4 })} · Estimate cap: {scanner.maxCostUsd == null ? 'unknown' : scanner.maxCostUsd === 'unlimited' ? 'none (no estimate cap)' : formatUsd(scanner.maxCostUsd, { maximumFractionDigits: 4 })} (API-equivalent USD)</div>
        <div>Short-context estimates do not measure billed charges or ChatGPT subscription quota.</div>
        <div>Time limit: {scanner.timeLimitSeconds == null ? 'unknown' : scanner.timeLimitSeconds === 'unlimited' ? 'none (no elapsed-time deadline)' : `${formatCount(scanner.timeLimitSeconds)}s`} · Exit: {scanner.exitCode ?? 'unknown'}</div>
        <div>Artifacts — findings: {scanner.artifacts?.findings == null ? 'unknown' : scanner.artifacts.findings ? 'saved' : 'absent'}; coverage: {scanner.artifacts?.coverage == null ? 'unknown' : scanner.artifacts.coverage ? 'saved' : 'absent'}</div>
        {(control?.cleanup || scanner.cleanup) && <div>Process cleanup: {control?.cleanup || scanner.cleanup}</div>}
      </div>
  );
}
