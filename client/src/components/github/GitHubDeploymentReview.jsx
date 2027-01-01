import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useId, useState } from 'react';
import ListLoadError from '../ui/ListLoadError.jsx';
import FormAlert from '../ui/FormAlert.jsx';
import { getGitHubDeploymentReview, reviewGitHubDeployment } from '../../services/apiGithub.js';

const COMMENT_LIMIT = 1000;

// Approve or reject the environments a waiting workflow run is blocked on.
// Operator only: the server re-checks every id against the run's pending list.
export default function GitHubDeploymentReview({ notification, onReviewed, onCancel }) {
  const formId = useId();
  const [environments, setEnvironments] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [submitError, setSubmitError] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(null);

  useEffect(() => {
    let live = true;
    setLoadError(null);
    getGitHubDeploymentReview(notification.accountId, notification.threadId, { silent: true })
      .then((review) => {
        if (!live) return;
        setEnvironments(review.environments);
        setSelected(new Set(review.environments.filter((entry) => entry.canApprove).map((entry) => entry.environmentId)));
      })
      .catch((err) => live && setLoadError(err));
    return () => { live = false; };
  }, [notification.accountId, notification.threadId, attempt]);

  const toggle = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const submit = async (state) => {
    setSubmitting(state);
    setSubmitError(null);
    const updated = await reviewGitHubDeployment(notification.accountId, notification.threadId, {
      state, environmentIds: [...selected], ...(comment.trim() ? { comment: comment.trim() } : {}),
    }, { silent: true }).catch((err) => {
      setSubmitError({ message: err.message, state });
      return null;
    });
    setSubmitting(null);
    if (updated) onReviewed(updated);
  };

  const panel = 'mt-2 space-y-2 rounded-lg border border-port-border bg-port-bg p-3 text-xs';
  if (loadError) return <ListLoadError what="the deployment from GitHub" error={loadError} onRetry={() => setAttempt((n) => n + 1)} className="mt-2" />;
  if (!environments) return <p role="status" className={`${panel} text-gray-400`}>Loading the deployment…</p>;
  if (!environments.length) {
    return <p className={`${panel} text-gray-400`}>Nothing is waiting on this run any more. It was approved, rejected or expired; the next check marks it finished.</p>;
  }
  const busy = submitting !== null;
  return (
    <form className={panel} aria-label="Review deployment" aria-describedby={submitError ? `${formId}-error` : undefined} onSubmit={(event) => event.preventDefault()}>
      <fieldset className="space-y-1.5">
        <legend className="mb-1 text-gray-400">Environments waiting on you</legend>
        {environments.map((entry) => {
          const id = `${formId}-env-${entry.environmentId}`;
          return (
            <div key={entry.environmentId} className="flex min-w-0 items-start gap-2">
              <input
                id={id}
                type="checkbox"
                checked={selected.has(entry.environmentId)}
                disabled={!entry.canApprove || busy}
                onChange={() => toggle(entry.environmentId)}
                className="mt-0.5"
              />
              <label htmlFor={id} className="min-w-0 break-words text-gray-200">
                <span className="font-mono text-white">{entry.name}</span>
                {!entry.canApprove && <span className="text-gray-500"> · only {entry.reviewers.join(', ') || 'its reviewers'} can approve</span>}
              </label>
            </div>
          );
        })}
      </fieldset>
      <label htmlFor={`${formId}-comment`} className="block space-y-1 text-gray-400">
        <span className="block">Comment (optional)</span>
        <LimitedTextarea
          id={`${formId}-comment`}
          value={comment}
          limit={COMMENT_LIMIT}
          rows={2}
          onChange={(event) => setComment(event.target.value)}
          className="w-full rounded border border-port-border bg-port-card px-2 py-1.5 text-sm text-white"
        />
      </label>
      {submitError && (
        <FormAlert id={`${formId}-error`} className="flex flex-wrap items-center gap-2 text-port-error">
          <span className="min-w-0 break-words">{submitError.message}</span>
          <button
            type="button"
            onClick={() => submit(submitError.state)}
            disabled={busy}
            className="min-h-[32px] rounded border border-port-border bg-port-card px-2 text-port-accent disabled:opacity-50"
          >
            Retry
          </button>
        </FormAlert>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => submit('approved')}
          disabled={busy || selected.size === 0 || isTextOverLimit(comment, COMMENT_LIMIT)}
          className="min-h-[36px] rounded-lg bg-port-success px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
        >
          {submitting === 'approved' ? 'Approving…' : 'Approve and deploy'}
        </button>
        <button
          type="button"
          onClick={() => submit('rejected')}
          disabled={busy || selected.size === 0 || isTextOverLimit(comment, COMMENT_LIMIT)}
          className="min-h-[36px] rounded-lg border border-port-error/60 px-3 py-1.5 text-xs text-port-error disabled:opacity-50"
        >
          {submitting === 'rejected' ? 'Rejecting…' : 'Reject'}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className="min-h-[36px] rounded-lg px-3 py-1.5 text-xs text-gray-400 disabled:opacity-50">
          Cancel
        </button>
      </div>
    </form>
  );
}
