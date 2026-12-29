// Shared Film batch primitives (#24606, #24730): queue strip, waiting list with **Run next** (#25069),
// preview/submit lifecycle hook, prompt row, skipped-shot list, and provisional-shot notice.
// `noun` is `'still'` or `'clip'`; `done` names what a retry skips ("a picture" for a still, "a clip" for a clip).

import { useEffect, useMemo, useState } from 'react';
import { useHouseRulesRevision } from '../../hooks/useHouseRulesRevision';
import useRunMediaJobNext from '../../hooks/useRunMediaJobNext.js';
import { formatCount, plural } from '../../lib/formatters.js';
import { retryFailedLabel } from '../../lib/retryFailedLabel.js';
import HouseRulesToggle from '../media/HouseRulesToggle.jsx';
import SentPromptPanel from '../media/SentPromptPanel';
import RenderPracticeOffer from '../meatspace/post/RenderPracticeOffer.jsx';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import toast from '../ui/Toast';

export const NO_RENDERING = new Set();
export const NO_FAILED = new Map();
export const NO_WAITING = [];

/**
 * Shared preview fetch, house-rules sync, refusal clearing, and partial-admission-safe submission for
 * Film stills and clips batches. Refusals clear on `input` changes only, so a render starting or ending
 * re-quotes the batch without hiding the refusal message.
 */
export function useFilmBatchPreview({
  workId, scenes, stableIds, rendering, enabled, baseInput,
  fetchPreview, previewErrorFallback, queueErrorFallback, onQueued, onOpenShot, onPreviewStart,
}) {
  const [preview, setPreview] = useState({ status: 'idle', data: null, error: null });
  const [submitting, setSubmitting] = useState(false);
  const [refusal, setRefusal] = useState(null);
  const [rulesOn, setRulesOn] = useState(true);
  const rulesRevision = useHouseRulesRevision();
  const eligible = useMemo(() => scenes.filter((shot) => stableIds.has(shot.sceneId)), [scenes, stableIds]);
  const openShot = (id) => {
    const shot = scenes.find((item) => item.sceneId === id);
    if (shot) onOpenShot(shot);
  };
  const input = useMemo(() => (baseInput ? (rulesOn ? baseInput : { ...baseInput, houseRules: false }) : null), [baseInput, rulesOn]);
  const renderingKey = [...rendering].sort().join('\n');
  const wantsPreview = Boolean(enabled && input);

  useEffect(() => {
    onPreviewStart?.();
    if (!wantsPreview) {
      setPreview({ status: 'idle', data: null, error: null });
      return undefined;
    }
    let current = true;
    setPreview((previous) => ({ ...previous, status: 'loading', error: null }));
    fetchPreview(workId, input, { silent: true })
      .then((data) => { if (current) setPreview({ status: 'ready', data, error: null }); })
      .catch((error) => { if (current) setPreview({ status: 'error', data: null, error: error.message || previewErrorFallback }); });
    return () => { current = false; };
    // A render that starts or ends changes which shots the batch takes, and so its price.
  }, [wantsPreview, workId, input, rulesRevision, renderingKey]);
  useEffect(() => setRefusal(null), [input]);

  const reset = () => { setRulesOn(true); setRefusal(null); };
  const runSubmit = async (submitWork) => {
    setSubmitting(true);
    setRefusal(null);
    try {
      const result = await submitWork(input);
      onQueued(result.jobs);
      return result;
    } catch (error) {
      // A batch the queue only partly admitted keeps rendering what it admitted: show those spinners with the refusal.
      if (error.context?.jobs?.length) onQueued(error.context.jobs);
      setRefusal(error.message || queueErrorFallback);
      return null;
    } finally {
      setSubmitting(false);
    }
  };

  const data = preview.status === 'ready' ? preview.data : null;
  return {
    preview, data, submitting, refusal, problem: refusal || preview.error,
    rulesOn, setRulesOn, rulesRevision, eligible, openShot, input, reset, runSubmit,
  };
}

export function BatchPromptRow({ shot, children, warnings = null, onOpenShot = null }) {
  return (
    <li className="space-y-1 px-2 py-1.5 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <strong className="font-semibold">{shot.shotId}</strong>
        <span className="min-w-0 flex-1 truncate text-port-text-muted" title={shot.heading}>{shot.direction || shot.heading}</span>
        {children}
        {onOpenShot && (
          <button type="button" className="text-[11px] text-port-accent hover:underline pointer-coarse:min-h-11" onClick={() => onOpenShot(shot.shotId)}>
            Open shot
          </button>
        )}
      </div>
      {warnings}
      <details>
        <summary className="cursor-pointer text-[11px] text-port-text-muted">Prompt</summary>
        <p className="my-1 whitespace-pre-wrap break-words text-port-text">{shot.prompt}</p>
        <SentPromptPanel prompt={shot.prompt} sentPrompt={shot.sentPrompt} sentNegativePrompt={shot.sentNegativePrompt}
          additions={shot.promptAdditions || []} asWrittenText="Sent to the renderer exactly as written." />
      </details>
    </li>
  );
}

export function BatchSkippedShots({ skipped, onOpenShot }) {
  if (!skipped?.length) return null;
  return (
    <details className="text-xs text-port-text-muted">
      <summary className="cursor-pointer">{plural(skipped.length, 'shot')} skipped</summary>
      <ul aria-label="Skipped shots" className="mt-1 space-y-0.5">
        {skipped.map((item) => (
          <li key={item.shotId} className="flex flex-wrap items-center gap-1.5">
            <strong>{item.shotId}</strong>: {item.reason}
            <button type="button" className="text-[11px] text-port-accent hover:underline pointer-coarse:min-h-11" onClick={() => onOpenShot(item.shotId)}>
              Open shot
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function BatchProvisionalNotice({ noun, eligibleCount, totalCount }) {
  if (eligibleCount >= totalCount) return null;
  return <p className="text-[11px] text-port-text-muted">Provisional shots need their own SHOT note before a {noun} can be filed under them.</p>;
}

export function BatchQueueChrome({ noun, loadError, rendering, waiting, failed, queue, scenes, blocked, practiceOffer }) {
  return (
    <>
      {loadError && <p role="alert" className="mt-1 text-[11px] text-port-error">Could not read the {noun}s in the render queue: {loadError}</p>}
      <BatchQueueStrip noun={noun} rendering={rendering} waitingCount={waiting.length} failed={failed} queue={queue} practiceOffer={practiceOffer} />
      <BatchWaitingList noun={noun} waiting={waiting} scenes={scenes} />
      {blocked && <p className="mt-1 text-[11px] text-port-text-muted">{blocked}</p>}
    </>
  );
}

export function BatchPanelFooter({ problem, rulesOn, onRulesChange, data, canSubmit, submitLabel, onSubmit, onClose, listNote, listLabel, children }) {
  return (
    <>
      {problem && <p role="alert" className="text-xs text-port-error">{problem}</p>}
      <HouseRulesToggle on={rulesOn} onChange={onRulesChange} perShot refused={Boolean(problem)}
        additions={data ? data.shots.flatMap((shot) => shot.promptAdditions ?? []) : null} />
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!canSubmit} onClick={onSubmit}>{submitLabel}</button>
        <button type="button" className="port-studio-btn" onClick={onClose}>Cancel</button>
      </div>
      {data?.count > 0 && (
        <>
          <p className="text-[11px] text-port-text-muted">{listNote}</p>
          <ol aria-label={listLabel} className="max-h-72 divide-y divide-port-border/50 overflow-y-auto rounded border border-port-border/60">{children}</ol>
        </>
      )}
    </>
  );
}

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
