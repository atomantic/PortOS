import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { MergeAction, PullRequestReviewButton, DEFAULT_MERGE_METHOD, ACTION_STATUS_LABEL, actionStatusForTask } from '../apps/tabs/PullRequestActionControls';
import GitHubAgentPinForm from './GitHubAgentPinForm';
import { actOnGitHubNotificationPullRequest } from '../../services/apiGithub.js';
import toast from '../ui/Toast';
import { useCosTaskUpdates } from '../../hooks/useCosTaskUpdates';
import { timeAgo } from '../../lib/formatters';
import { pullRequestAttemptView } from './githubTriageLabels';

export default function GitHubPullRequestActions({ notification, onUpdated, busy: disabled = false, runMutation }) {
  const id = useId();
  const [busy, setBusy] = useState(null);
  const [armed, setArmed] = useState(false);
  const [method, setMethod] = useState(DEFAULT_MERGE_METHOD);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [reviewAction, setReviewAction] = useState(null);
  const [error, setError] = useState('');
  const pr = notification.pullRequest;
  const run = notification.pullRequestAction;
  const [progress, setProgress] = useState(null);
  const current = progress && progress.at === run?.at ? progress : run;
  // A refusal stays on the card only until a later action succeeds or the PR closes.
  const attemptTime = Date.parse(notification.pullRequestAttempt?.at);
  const succeededSince = run && Date.parse(run.at) >= attemptTime;
  const closed = notification.subjectStatus?.state === 'closed' || notification.subjectStatus?.state === 'merged';
  const attempt = notification.pullRequestAttempt && !succeededSince && !closed
    ? pullRequestAttemptView(notification.pullRequestAttempt)
    : null;
  useCosTaskUpdates(task => {
    if (!run || run.merged) return;
    const matches = current?.taskId === task.id || (!current?.taskId && run.appId
      && task.metadata?.app === run.appId && Number(task.metadata?.targetPullRequest) === pr.number
      && task.metadata?.analysisType === 'pr-reviewer');
    if (!matches) return;
    setProgress({ ...run, taskId: task.metadata?.preflightResultTaskId || task.id,
      status: task.metadata?.preflightFailure ? 'failed' : task.metadata?.preflightResultTaskId ? 'active' : actionStatusForTask(task.status) });
  });

  const execute = (action, pin = {}) => runMutation(async () => {
    setBusy(action);
    setError('');
    const result = await actOnGitHubNotificationPullRequest(notification.accountId, notification.threadId, {
      action, ...(action === 'merge' ? { method, deleteBranch } : pin),
    }, { silent: true }).catch(err => { setError(err.message || 'The PR action failed'); return null; });
    setBusy(null);
    if (!result) return;
    setArmed(false);
    setReviewAction(null);
    onUpdated(notification, result.notification);
    toast.success(result.merged ? `Merged PR #${pr.number}` : result.duplicate ? 'A review is already queued' : result.started ? 'Review started' : 'Review queued');
  });

  return (
    <fieldset disabled={disabled} className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
      {current && !current.merged && (
        current.taskId ? <Link className="text-xs text-port-accent hover:underline" to={`/cos/tasks?task=${encodeURIComponent(current.taskId)}&source=${current.action === 'do-review' ? 'user' : 'internal'}`}>Review: {ACTION_STATUS_LABEL[current.status] || 'View task'}</Link>
          : current.appId ? <Link className="text-xs text-port-accent hover:underline" to={`/apps/${encodeURIComponent(current.appId)}/pull-requests`}>Review requested — view PRs</Link> : null
      )}
        {['do-review', 'untrusted-review'].filter(action => pr[action === 'do-review' ? 'doReviewEligible' : 'reviewEligible']
          && !(action === 'do-review' && current?.status === 'active')).map(action => (
          <PullRequestReviewButton key={action} action={action} itemTitle={notification.title} disabled={Boolean(busy)} busy={busy === action}
            onClick={() => { setReviewAction(action); setArmed(false); }} />
        ))}
        {pr.mergeEligible && notification.subjectStatus?.mergeState !== 'blocked' && <MergeAction pullRequest={pr} itemTitle={notification.title} idPrefix={id} armed={armed} merging={busy === 'merge'}
          method={method} onMethodChange={setMethod} deleteBranch={deleteBranch} onDeleteBranchChange={setDeleteBranch}
          onArm={() => { setArmed(true); setReviewAction(null); }} onCancel={() => setArmed(false)} onConfirm={() => execute('merge')}
          disabled={Boolean(busy)} title="Merge this PR after checking its current head, reviews and CI" />}
      {reviewAction && <GitHubAgentPinForm pin={notification.agent?.pin} label="PR review provider" submitLabel="Start review"
        busy={Boolean(busy)} onSubmit={pin => execute(reviewAction, pin)} onCancel={() => setReviewAction(null)} />}
      {error && <p role="alert" className="w-full break-words text-xs text-port-error">{error}</p>}
      {!error && attempt && <p className={`w-full text-xs ${attempt.tone === 'muted' ? 'text-gray-400' : 'text-port-warning'}`}>{attempt.text} <span className="text-gray-500">{timeAgo(notification.pullRequestAttempt.at)}</span></p>}
    </fieldset>
  );
}
