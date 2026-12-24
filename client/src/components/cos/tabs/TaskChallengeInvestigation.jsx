/** Collect optional operator guidance and launch the held arbitration agent. */
import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { investigateCosTaskChallenge } from '../../../services/apiAgents.js';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { Bot } from '../../icons';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';

export default function TaskChallengeInvestigation({ task, idScope }) {
  const [feedback, setFeedback] = useState('');
  const [result, setResult] = useState(null);
  const challengedAt = task.metadata.challenge.challengedAt;
  const feedbackLimit = 5000;
  const feedbackId = `challenge-feedback-${idScope}-${task.id}`;
  const [queue, queueing] = useAsyncAction(async () => {
    const queued = await investigateCosTaskChallenge(task.id, { challengedAt, feedback: feedback.trim() }, { silent: true });
    setResult(queued);
  }, { errorMessage: 'Could not start arbitration agent' });
  return (
    <div className="mt-3 space-y-2 text-port-text">
      <p>An agent can examine both sides, check whether the work has already shipped, and fix or explain what remains. This does not approve a rejected change or bypass CI.</p>
      {result ? (
        <div role="status" className="text-sm">
          {result.alreadyQueued
            ? `An arbitration task already exists (${result.status}). New guidance was not applied.`
            : 'Arbitration agent queued. The original task stays blocked until the dispute is investigated.'}
          {' '}<Link className="text-port-accent underline" to={`/cos/tasks?task=${encodeURIComponent(result.taskId)}`}>View arbitration task</Link>
        </div>
      ) : <>
        <label htmlFor={feedbackId} className="block text-sm font-medium">Guidance for the agent (optional)</label>
        <LimitedTextarea id={feedbackId} value={feedback} onChange={e => setFeedback(e.target.value)} limit={feedbackLimit} rows={2}
          className="w-full rounded border border-port-border bg-port-bg p-2 text-port-text"
          placeholder="What matters here, or what you want the agent to check" disabled={queueing} />
        <button type="button" disabled={queueing || !challengedAt || isTextOverLimit(feedback, feedbackLimit)} onClick={queue}
          className="port-btn port-btn-primary min-h-[44px] flex items-center gap-2">
          <Bot size={14} aria-hidden="true" /> {queueing ? 'Queueing…' : 'Resolve with agent'}
        </button>
        {!challengedAt && <p>Challenge timestamp is missing; inspect the original agent report before retrying.</p>}
      </>}
    </div>
  );
}
