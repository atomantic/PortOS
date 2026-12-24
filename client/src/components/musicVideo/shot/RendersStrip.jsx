/**
 * The Music Video board's Renders strip (#24583): this project's queued, running and failed
 * scene renders as the server's queue reports them (so a reload keeps them), an expandable
 * failed list that links each row to its shot, and the three project-scoped actions: Cancel
 * queued, Retry failed and Clear failed. Use when: the board needs to say what its batch left
 * behind. The list arrives through `useMusicVideoSceneMedia`'s `renders` and its
 * `media-jobs:changed` subscription; this component never polls. A render the queue holds (a
 * provider lane that kept failing the same way) or parks for a busy provider's retry says so here
 * (#24705), with a Resume for each hold.
 */

import { useState } from 'react';
import toast from '../../ui/Toast';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import { ChevronDown, ChevronRight } from '../../icons';
import { compactButtonClass as buttonCls } from '../controlClasses.js';
import { cancelQueuedMusicVideoSceneJobs, retryFailedMusicVideoSceneJobs } from '../../../services/apiMusicVideo.js';
import { deleteFailedCanceledMediaJobs, resumeMediaHold } from '../../../services/apiMediaJobs';
import { batchSceneName } from '../../../lib/musicVideoBatchPlan.js';
import { formatCount, formatTimeOfDay, plural } from '../../../lib/formatters.js';
import { retryFailedLabel } from '../../../lib/retryFailedLabel.js';

const SLOT_LABEL = { start: 'frame', end: 'end frame', clip: 'clip', upscale: 'upscale' };

export default function RendersStrip({ project, renders, submitting = 0, onRenders }) {
  const [confirming, setConfirming] = useState(null);
  const [busy, setBusy] = useState(null);
  const [open, setOpen] = useState(false);
  if (!renders && submitting === 0) return null;

  const { queued = 0, running = 0, failed = [], holds = [], nextTryAt = null } = renders || {};
  const retryable = failed.filter((job) => job.status === 'failed');
  const failedCount = retryable.length;
  const canceledCount = failed.length - failedCount;
  if (submitting === 0 && queued + running + failed.length === 0) return null;

  const scenesById = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  const sceneName = (sceneId) => (scenesById.has(sceneId) ? batchSceneName(scenesById.get(sceneId)) : sceneId);

  const run = async (action, work) => {
    setConfirming(null);
    setBusy(action);
    // The request layer toasts a refusal; the queue's push event then refreshes the counts.
    await work().catch(() => {});
    setBusy(null);
  };

  const cancelQueued = () => run('cancel', async () => {
    const { canceled } = await cancelQueuedMusicVideoSceneJobs(project.id);
    toast.success(`Canceled ${plural(canceled, 'queued render')}`);
  });

  const retryFailed = () => run('retry', async () => {
    const { retried, skipped, failed: refused, reason } = await retryFailedMusicVideoSceneJobs(project.id);
    const parts = [`Retrying ${plural(retried, 'render')}`];
    if (skipped > 0) parts.push(`${formatCount(skipped)} skipped (already rendering, newer take or shot removed)`);
    if (refused > 0) parts.push(`${formatCount(refused)} could not be queued${reason ? ` (${reason})` : ''}`);
    (refused > 0 ? toast.error : toast.success)(parts.join(' · '));
  });

  // One project-scoped request per queue kind in the failed list; the response names what was removed.
  const clearFailed = () => run('clear', async () => {
    const kinds = [...new Set(failed.map((job) => (job.lane === 'upscale' ? 'video-upscale' : job.lane)))];
    const outcomes = await Promise.allSettled(kinds.map((kind) => deleteFailedCanceledMediaJobs(kind, { projectId: project.id, silent: true })));
    const cleared = new Set(outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? outcome.value.deletedIds : [])));
    onRenders?.((prev) => (prev ? { ...prev, failed: prev.failed.filter((job) => !cleared.has(job.jobId)) } : prev));
    const remaining = failed.filter((job) => !cleared.has(job.jobId));
    // The queue keeps a paid render that can still be fetched, and answers that without an error.
    const reason = outcomes.find((outcome) => outcome.status === 'rejected')?.reason?.message
      || (remaining.some((job) => job.collectable) ? 'a paid clip can still be fetched' : null);
    if (remaining.length > 0) toast.error(`${plural(remaining.length, 'render')} could not be cleared${reason ? ` (${reason})` : ''}`);
  });

  const resumeHold = (holdId) => run(`resume:${holdId}`, async () => {
    await resumeMediaHold(holdId);
    toast.success('Held renders resumed');
    onRenders?.((prev) => (prev ? { ...prev, holds: (prev.holds || []).filter((hold) => hold.holdId !== holdId) } : prev));
  });

  const summary = [
    submitting > 0 && `Submitting ${formatCount(submitting)}…`,
    queued > 0 && `${formatCount(queued)} queued`,
    running > 0 && `${formatCount(running)} running`,
    failedCount > 0 && `${formatCount(failedCount)} failed`,
    canceledCount > 0 && `${formatCount(canceledCount)} canceled`,
  ].filter(Boolean).join(' · ');

  return (
    <div className="flex w-full min-w-0 flex-col gap-1 text-xs text-port-text-muted">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span role="status" aria-label="Renders" className="min-w-0 break-words">Renders: {summary}</span>
        {failed.length > 0 && (
          <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className={`${buttonCls} !py-1`}>
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />} Failed shots
          </button>
        )}
        {confirming === 'cancel' ? (
          <ConfirmButtonPair prompt={`Cancel ${formatCount(queued)} queued?`} confirmText="Cancel queued" cancelText="Keep" tone="warning" largeTouchTargets
            onConfirm={cancelQueued} onCancel={() => setConfirming(null)} />
        ) : queued > 0 && (
          <button type="button" onClick={() => setConfirming('cancel')} disabled={busy !== null} className={`${buttonCls} !py-1 text-port-warning`}>Cancel queued</button>
        )}
        {failedCount > 0 && (
          <button type="button" onClick={retryFailed} disabled={busy !== null} className={`${buttonCls} !py-1`}>
            {busy === 'retry' ? 'Retrying…' : retryFailedLabel(retryable)}
          </button>
        )}
        {confirming === 'clear' ? (
          <ConfirmButtonPair prompt={`Clear ${formatCount(failed.length)} from the queue?`} confirmText="Clear failed" cancelText="Keep" largeTouchTargets
            onConfirm={clearFailed} onCancel={() => setConfirming(null)} />
        ) : failed.length > 0 && (
          <button type="button" onClick={() => setConfirming('clear')} disabled={busy !== null} className={`${buttonCls} !py-1`}>Clear failed</button>
        )}
      </div>
      {holds.map((hold) => (
        <div key={hold.holdId} className="flex min-w-0 flex-wrap items-center gap-2 text-port-warning">
          <span role="status" className="min-w-0 break-words">Held: {hold.cause}</span>
          <button type="button" onClick={() => resumeHold(hold.holdId)} disabled={busy !== null} className={`${buttonCls} !py-1`}>
            {busy === `resume:${hold.holdId}` ? 'Resuming…' : 'Resume'}
          </button>
        </div>
      ))}
      {nextTryAt && <div role="status">Provider busy: next try at {formatTimeOfDay(nextTryAt)}</div>}
      {open && failed.length > 0 && (
        <ul className="flex flex-col gap-1">
          {failed.map((job) => (
            <li key={job.jobId} className="min-w-0 break-words">
              <a href={`#scene-${job.sceneId}`} className="text-port-accent hover:underline">{sceneName(job.sceneId)}</a>
              {' '}· {SLOT_LABEL[job.slot] || job.slot} · {job.status}{job.error ? `: ${job.error}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
