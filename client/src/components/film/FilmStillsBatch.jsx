// Film stills batch (#24606): render a still for every shot without a picture, or for hand-picked
// shots, in one confirmed batch. Opening the panel only previews: it lists each shot with the
// prompt the server composed and asks for the renderer and model. Nothing is queued until
// **Render** is pressed.

import { useEffect, useMemo, useState } from 'react';
import { formatCount, formatUsd, plural } from '../../lib/formatters.js';
import { modeLabel } from '../../lib/imageGenBackends';
import { cancelQueuedFilmStills, previewFilmStills, queueFilmStills, retryFailedFilmStills } from '../../services/apiWritersRoom';
import RecordRenderPinRow from '../imageGen/RecordRenderPinRow';
import SentPromptPanel from '../media/SentPromptPanel';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import toast from '../ui/Toast';
import { failedStillShots } from './filmTakes.js';

const NO_RENDERING = new Set();
const NO_FAILED = new Map();

const NO_PIN = { imageMode: null, imageModelId: null };
const SKIPPED_WHY = { missing: 'the file is not in the gallery', unsupported: 'this renderer takes no more reference images' };

function StillRow({ shot, onOpenShot }) {
  return (
    <li className="space-y-1 px-2 py-1.5 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <strong className="font-semibold">{shot.shotId}</strong>
        <span className="min-w-0 flex-1 truncate text-port-text-muted" title={shot.heading}>{shot.direction || shot.heading}</span>
        {shot.hasTake && <span className="rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">Another take</span>}
        {shot.composed && <span className="rounded bg-port-border/40 px-1 text-[10px] text-port-text-muted">Composed from the script</span>}
        {shot.composed && (
          <button type="button" className="text-[11px] text-port-accent hover:underline pointer-coarse:min-h-11" onClick={() => onOpenShot(shot.shotId)}>
            Open shot
          </button>
        )}
      </div>
      {shot.skippedReferences?.map((reference) => (
        <p key={reference.filename} className="text-[11px] text-port-warning">
          {reference.name}'s reference sheet is not sent: {SKIPPED_WHY[reference.reason] || 'it cannot be attached'}.
        </p>
      ))}
      <details>
        <summary className="cursor-pointer text-[11px] text-port-text-muted">Prompt</summary>
        <p className="my-1 whitespace-pre-wrap break-words text-port-text">{shot.prompt}</p>
        <SentPromptPanel prompt={shot.prompt} sentPrompt={shot.sentPrompt} sentNegativePrompt={shot.sentNegativePrompt}
          additions={shot.promptAdditions || []} asWrittenText="Sent to the renderer exactly as written." />
      </details>
    </li>
  );
}

/**
 * `scenes` are the plan's shots, `stableIds` the ones with their own SHOT note (a take can only be
 * filed under those), `revision` the saved draft `{ id, contentHash }`. `blocked` names why the batch
 * is unavailable (unsaved text). `onQueued(jobs)` receives `[{ jobId, shotId }]`; `onOpenShot(shot)` selects a shot.
 * `rendering` is the set of shots with a queued or running still, `failed` the failed stills by shot id
 * (from `useFilmStillJobs`) and `loadError` why that list could not be read.
 */
export default function FilmStillsBatch({ workId, revision, scenes, stableIds, blocked, onQueued, onOpenShot, rendering = NO_RENDERING, failed = NO_FAILED, loadError = null }) {
  const [open, setOpen] = useState(null);
  const [picked, setPicked] = useState(() => new Set());
  const [pin, setPin] = useState(NO_PIN);
  const [preview, setPreview] = useState({ status: 'idle', data: null, error: null });
  const [submitting, setSubmitting] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(null);
  const eligible = useMemo(() => scenes.filter((shot) => stableIds.has(shot.sceneId)), [scenes, stableIds]);
  const missingCount = eligible.filter((shot) => !shot.takes.length && !rendering.has(shot.sceneId)).length;
  const failedShots = useMemo(() => failedStillShots(scenes, rendering, failed), [scenes, rendering, failed]);
  const shotIds = open === 'selected' ? eligible.filter((shot) => picked.has(shot.sceneId)).map((shot) => shot.sceneId) : null;
  const shotKey = shotIds?.join('\n') ?? '';
  const input = useMemo(() => (revision?.id && revision.contentHash ? {
    draftVersionId: revision.id, expectedContentHash: revision.contentHash,
    ...(shotKey ? { shotIds: shotKey.split('\n') } : {}),
    ...(pin.imageMode ? { mode: pin.imageMode, model: pin.imageModelId } : {}),
  } : null), [revision?.id, revision?.contentHash, shotKey, pin.imageMode, pin.imageModelId]);
  const wantsPreview = Boolean(open && !blocked && input && (open === 'missing' || shotKey));

  useEffect(() => {
    if (!wantsPreview) {
      setPreview({ status: 'idle', data: null, error: null });
      return undefined;
    }
    let current = true;
    setPreview((previous) => ({ ...previous, status: 'loading', error: null }));
    previewFilmStills(workId, input, { silent: true })
      .then((data) => { if (current) setPreview({ status: 'ready', data, error: null }); })
      .catch((error) => { if (current) setPreview({ status: 'error', data: null, error: error.message || 'Could not prepare the stills' }); });
    return () => { current = false; };
  }, [wantsPreview, workId, input]);

  const close = () => { setOpen(null); setPicked(new Set()); };
  const submit = async () => {
    if (submitting || preview.status !== 'ready' || !preview.data.count) return;
    setSubmitting(true);
    try {
      const result = await queueFilmStills(workId, input, { silent: true });
      onQueued(result.jobs);
      toast.success(`Queued ${plural(result.jobs.length, 'still')}`);
      close();
    } catch (error) {
      // A batch the queue only partly admitted keeps rendering what it admitted: show those spinners with the refusal.
      if (error.context?.jobs?.length) onQueued(error.context.jobs);
      setPreview((previous) => ({ ...previous, error: error.message || 'Could not queue the stills' }));
    } finally {
      setSubmitting(false);
    }
  };
  // The request layer toasts a refusal; the queue's push events then settle what was canceled.
  const run = async (action, work) => {
    setConfirmCancel(false);
    setBusy(action);
    await work().catch(() => {});
    setBusy(null);
  };
  const cancelQueued = () => run('cancel', async () => {
    const { canceled } = await cancelQueuedFilmStills(workId);
    toast.success(`Canceled ${plural(canceled, 'queued still')}`);
  });
  const retryFailed = () => run('retry', async () => {
    const { retried, skipped, failed: refused, reason, jobs } = await retryFailedFilmStills(workId);
    onQueued(jobs);
    const parts = [`Retrying ${plural(retried, 'still')}`];
    if (skipped > 0) parts.push(`${formatCount(skipped)} skipped (already has a picture or left the script)`);
    if (refused > 0) parts.push(`${formatCount(refused)} could not be queued${reason ? ` (${reason})` : ''}`);
    (refused > 0 ? toast.error : toast.success)(parts.join(' · '));
  });
  const toggle = (id) => setPicked((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const openShot = (id) => {
    const shot = scenes.find((item) => item.sceneId === id);
    if (shot) onOpenShot(shot);
  };
  const data = preview.status === 'ready' ? preview.data : null;
  const renderer = data ? `${modeLabel(data.mode)}${data.model ? ` · ${data.model}` : ''}` : '';
  return (
    <div className="shrink-0 border-b border-port-border/60 px-2 py-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="port-studio-btn" aria-expanded={open === 'missing'} disabled={Boolean(blocked) || !missingCount}
          onClick={() => setOpen(open === 'missing' ? null : 'missing')}>
          Stills for shots without a picture ({missingCount})
        </button>
        <button type="button" className="port-studio-btn" aria-expanded={open === 'selected'} disabled={Boolean(blocked) || !eligible.length}
          onClick={() => setOpen(open === 'selected' ? null : 'selected')}>
          Selected shots…
        </button>
      </div>
      {loadError && <p role="alert" className="mt-1 text-[11px] text-port-error">Could not read the stills in the render queue: {loadError}</p>}
      {(rendering.size > 0 || failedShots.size > 0) && (
        <div role="status" aria-label="Stills in the queue" className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-xs text-port-text-muted">
          <span className="min-w-0 break-words">
            {[rendering.size > 0 && `${formatCount(rendering.size)} rendering`, failedShots.size > 0 && `${formatCount(failedShots.size)} failed`].filter(Boolean).join(' · ')}
          </span>
          {failedShots.size > 0 && (
            <button type="button" className="port-studio-btn" disabled={busy !== null} onClick={retryFailed}>
              {busy === 'retry' ? 'Retrying…' : 'Retry failed'}
            </button>
          )}
          {confirmCancel ? (
            <ConfirmButtonPair prompt={`Cancel the queued stills (${formatCount(rendering.size)} rendering or waiting)?`} confirmText="Cancel queued" cancelText="Keep" tone="warning" largeTouchTargets
              onConfirm={cancelQueued} onCancel={() => setConfirmCancel(false)} />
          ) : rendering.size > 0 && (
            <button type="button" className="port-studio-btn text-port-warning" disabled={busy !== null} onClick={() => setConfirmCancel(true)}>Cancel queued</button>
          )}
        </div>
      )}
      {blocked && <p className="mt-1 text-[11px] text-port-text-muted">{blocked}</p>}
      {open && !blocked && (
        <section aria-label="Render stills" className="mt-1.5 space-y-2 rounded border border-port-border bg-port-bg/40 p-2">
          <RecordRenderPinRow idPrefix="film-stills" label="Renderer" autoLabel="Image Gen default"
            imageMode={pin.imageMode} imageModelId={pin.imageModelId} onChange={setPin} />
          {open === 'selected' && (
            <fieldset className="max-h-40 overflow-y-auto">
              <legend className="text-[11px] text-port-text-muted">Shots to render. A shot with a picture gets another take.</legend>
              {eligible.map((shot) => (
                <label key={shot.sceneId} className="flex min-h-7 items-center gap-2 text-xs pointer-coarse:min-h-11">
                  <input type="checkbox" checked={picked.has(shot.sceneId)} onChange={() => toggle(shot.sceneId)} />
                  <span className="min-w-0 truncate"><strong>{shot.sceneId}</strong> · {shot.direction || shot.heading}</span>
                  <span className="ml-auto shrink-0 text-[10px] text-port-text-muted">
                    {rendering.has(shot.sceneId) ? 'Rendering' : plural(shot.takes.length, 'take')}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {eligible.length < scenes.length && (
            <p className="text-[11px] text-port-text-muted">Provisional shots need their own SHOT note before a still can be filed under them.</p>
          )}
          {preview.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Preparing prompts…</p>}
          {open === 'selected' && !shotKey && <p className="text-xs text-port-text-muted">Pick the shots to render.</p>}
          {data && (
            <p role="status" className="text-xs text-port-text">
              {data.count
                ? `Render ${plural(data.count, 'still')} on ${renderer}. ${data.estimateUsd === null ? 'No price estimate for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}`
                : 'Every shot already has a picture or is rendering.'}
            </p>
          )}
          {data?.skipped?.length > 0 && (
            <p role="status" className="text-xs text-port-text-muted">
              Skipped: {data.skipped.map((item) => `${item.shotId} (${item.reason})`).join(', ')}.
            </p>
          )}
          {preview.error && <p role="alert" className="text-xs text-port-error">{preview.error}</p>}
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!data?.count || submitting} onClick={submit}>
              {submitting ? 'Queueing…' : data?.count ? `Render ${plural(data.count, 'still')}` : 'Render'}
            </button>
            <button type="button" className="port-studio-btn" onClick={close}>Cancel</button>
          </div>
          {data?.count > 0 && (
            <>
              <p className="text-[11px] text-port-text-muted">
                Each still is added to its shot as a take. If a shot without a picture gets one before its still finishes, the shot is left alone and the still stays in the gallery.
              </p>
              <ol aria-label="Stills to render" className="max-h-72 divide-y divide-port-border/50 overflow-y-auto rounded border border-port-border/60">
                {data.shots.map((shot) => (
                  <StillRow key={shot.shotId} shot={shot} onOpenShot={openShot} />
                ))}
              </ol>
            </>
          )}
        </section>
      )}
    </div>
  );
}
