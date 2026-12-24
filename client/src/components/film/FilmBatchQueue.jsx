// The queue strip both Film batches share (#24606, #24730): how many shots are rendering or failed, with
// **Retry failed** and a confirmed **Cancel queued**, and the waiting shots with **Run next** (#25069).
// `noun` is `'still'` or `'clip'`; `done` names what a retry skips ("a picture" for a still, "a clip" for a clip).

import { useState } from 'react';
import useRunMediaJobNext from '../../hooks/useRunMediaJobNext.js';
import { formatCount, plural } from '../../lib/formatters.js';
import { retryFailedLabel } from '../../lib/retryFailedLabel.js';
import RenderPracticeOffer from '../meatspace/post/RenderPracticeOffer.jsx';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import toast from '../ui/Toast';

/**
 * `cancel()` and `retry()` call the batch's endpoints; `onQueued(jobs)` receives the re-queued jobs. The request
 * layer toasts a refusal, and the queue's push events settle what was canceled.
 */
export function useBatchQueueActions({ noun, done, cancel, retry, onQueued }) {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(null);
  const run = async (action, work) => {
    setConfirmCancel(false);
    setBusy(action);
    await work().catch(() => {});
    setBusy(null);
  };
  const cancelQueued = () => run('cancel', async () => {
    const { canceled } = await cancel();
    toast.success(`Canceled ${plural(canceled, `queued ${noun}`)}`);
  });
  const retryFailed = () => run('retry', async () => {
    const { retried, skipped, failed, reason, jobs, changed = [] } = await retry();
    onQueued(jobs);
    const parts = [`Retrying ${plural(retried, noun)}`];
    if (skipped > 0) parts.push(`${formatCount(skipped)} skipped (already has ${done}, left the script, changed, or another ${noun} of the shot is retried)`);
    if (failed > 0) parts.push(`${formatCount(failed)} could not be queued${reason ? ` (${reason})` : ''}`);
    (failed > 0 ? toast.error : toast.success)(parts.join(' · '));
    if (changed.length > 0) toast.info(`${plural(changed.length, 'shot')} changed since they failed. Queue them again from the batch.`);
  });
  return { busy, confirmCancel, setConfirmCancel, cancelQueued, retryFailed };
}

/**
 * `rendering` is the set of shots with a queued or running job, `waitingCount` how many of the jobs Cancel queued drops, `failed` the failed job of each shot a retry would re-queue, by shot id.
 * `practiceOffer` puts the one-minute drill link beside the strip, outside its live region.
 */
export function BatchQueueStrip({ noun, rendering, waitingCount, failed, queue, practiceOffer = false }) {
  const failedCount = failed.size;
  if (rendering.size === 0 && failedCount === 0) return null;
  const { busy, confirmCancel, setConfirmCancel, cancelQueued, retryFailed } = queue;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-port-text-muted">
        <span role="status" aria-label={`${noun === 'still' ? 'Stills' : 'Clips'} in the queue`} className="min-w-0 break-words">
          {[rendering.size > 0 && `${formatCount(rendering.size)} rendering`, failedCount > 0 && `${formatCount(failedCount)} failed`].filter(Boolean).join(' · ')}
        </span>
        {failedCount > 0 && (
          <button type="button" className="port-studio-btn" disabled={busy !== null} onClick={retryFailed}>
            {busy === 'retry' ? 'Retrying…' : retryFailedLabel([...failed.values()])}
          </button>
        )}
        {confirmCancel && waitingCount > 0 ? (
          <ConfirmButtonPair prompt={`Cancel ${plural(waitingCount, `queued ${noun}`)}?`} confirmText="Cancel queued" cancelText="Keep" tone="warning" largeTouchTargets
            onConfirm={cancelQueued} onCancel={() => setConfirmCancel(false)} />
        ) : waitingCount > 0 && (
          <button type="button" className="port-studio-btn text-port-warning" disabled={busy !== null} onClick={() => setConfirmCancel(true)}>Cancel queued</button>
        )}
      </div>
      {practiceOffer && <RenderPracticeOffer />}
    </div>
  );
}

/** `waiting` is the batch's queued jobs, front of the queue first. A running job is not listed: it cannot be moved. */
export function BatchWaitingList({ noun, waiting, scenes }) {
  const { movingNext, runNext } = useRunMediaJobNext();
  if (waiting.length === 0) return null;
  return (
    <details className="mt-1 text-xs text-port-text-muted">
      <summary className="cursor-pointer">{plural(waiting.length, noun)} waiting</summary>
      <ol aria-label={`Waiting ${noun}s`} className="mt-1 max-h-40 divide-y divide-port-border/50 overflow-y-auto rounded border border-port-border/60">
        {waiting.map(({ jobId, shotId }) => {
          const shot = scenes.find((item) => item.sceneId === shotId);
          return (
            <li key={jobId} className="flex min-w-0 items-center gap-1.5 px-2 py-1">
              <strong className="font-semibold text-port-text">{shotId}</strong>
              <span className="min-w-0 flex-1 truncate" title={shot?.heading}>{shot?.direction || shot?.heading}</span>
              <button type="button" className="port-studio-btn shrink-0" disabled={movingNext.has(jobId)} aria-label={`Run next: ${noun} for shot ${shotId}`}
                title="Move to the front of its lane, behind whatever is running. Holds and quiet hours still apply." onClick={() => runNext(jobId)}>
                {movingNext.has(jobId) ? 'Moving…' : 'Run next'}
              </button>
            </li>
          );
        })}
      </ol>
    </details>
  );
}
