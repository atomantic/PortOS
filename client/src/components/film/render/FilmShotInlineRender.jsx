// Preview and queue a single still, end frame or clip, or make a frame loop, from the Film inspector and shot editor.

import { useEffect, useState } from 'react';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { collectPaidMediaJob } from '../../../services/apiMediaJobs.js';
import FfmpegSettingsLink from '../../ui/FfmpegSettingsLink.jsx';
import FilmClipForm from './FilmClipForm.jsx';
import FilmClipRenderer, { useFilmClipRenderer } from './FilmClipRenderer.jsx';
import FilmFrameLoop from './FilmFrameLoop.jsx';
import FilmClipPromptUsed from './FilmClipPromptUsed.jsx';
import FilmStillForm from './FilmStillForm.jsx';
import RenderPracticeOffer from '../../meatspace/post/RenderPracticeOffer.jsx';

/**
 * `entry` is the shot's saved finishing and `onPatch(patch)` saves into it; without `onPatch` the shot's own references
 * and end frame are not offered. `cast` is `useFilmPromptCast`'s answer, read once `onOpen` says a form is showing.
 * `onSaved(work, base)` takes the script a finished loop was filed in. `onEdit` opens the edit of the take on screen, and `editBlocked` says why it can't yet.
 * `startWith: { filename }` is a still sent here from elsewhere on the page: it opens the clip form once, then `onStartedWith()` is called.
 */
export default function FilmShotInlineRender({ workId, shot, revision, take, videoRef, onKeep, onSave, savedMotion, onSaveMotion, stable = false, blocked = null, stillJobs = null, clipJobs = null, entry = null, onPatch = null, cast = null, moodBoardId = null, onOpen, onSaved, onEdit = null, editBlocked = null, onPromoteShot = null, onOpenScript = null, startWith = null, onStartedWith = null }) {
  const [panel, setPanel] = useState(null);
  const [retrySeed, setRetrySeed] = useState(null);
  const [startStill, setStartStill] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const target = useFilmClipRenderer();
  const forgetStart = () => { setRetrySeed(null); setStartStill(null); };
  const show = (next) => { if (next !== 'clip' || panel !== 'clip') forgetStart(); setPanel(next); if (next) onOpen?.(); };
  const closeClip = () => { forgetStart(); setPanel(null); target.pickLane(''); };
  useEffect(() => {
    if (!startWith) return;
    setRetrySeed(null);
    setStartStill(startWith.filename);
    setPanel('clip');
    onOpen?.();
    onStartedWith?.();
  }, [startWith]);
  const retryWithEdits = (seed) => {
    target.pickLane(seed.lane);
    target.setModel(seed.model ?? '');
    setRetrySeed(seed);
    setPanel('clip');
    onOpen?.();
  };
  const stillRendering = Boolean(stillJobs?.rendering?.has(shot.sceneId));
  const clipRendering = Boolean(clipJobs?.rendering?.has(shot.sceneId));
  const stillFailed = !stillRendering ? stillJobs?.failed?.get(shot.sceneId) : null;
  const clipFailed = !clipRendering ? clipJobs?.failed?.get(shot.sceneId) : null;
  // Only fills the form: the preview and price come first, and Queue clip stays the one thing that sends.
  const editFailedClip = () => retryWithEdits({
    ...clipFailed.recipe, expectedContentHash: revision.contentHash, expectedFinishingRevision: revision.finishing?.revision ?? null,
  });
  const [checkAgain, checking] = useAsyncAction(async () => {
    const { jobId } = await collectPaidMediaJob(clipFailed.jobId, { silent: true });
    clipJobs.add([{ jobId, shotId: shot.sceneId }]);
  }, { errorMessage: 'Could not check the clip again' });
  const extendAgain = clipFailed?.extension && !clipFailed.collectable ? ' To try again, extend the take.' : '';
  const needsName = !blocked && !stable;
  const reason = blocked || (!stable ? 'Name this shot before rendering takes.' : !revision?.contentHash ? 'Save the draft before rendering.' : null);

  return (
    <section aria-label="Render a take for this shot" className="space-y-2 rounded border border-port-border/80 bg-port-bg/30 p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {clipFailed?.collectable && (
          <button type="button" className="port-studio-btn" disabled={checking} onClick={checkAgain}
            title="The provider accepted this clip, but it never arrived. Fetch it without paying again.">
            {checking ? 'Checking…' : 'Check again (no new charge)'}
          </button>
        )}
        <FilmClipRenderer target={target} disabled={clipRendering || submitting} onPick={() => show('clip')} />
        {!target.lane && (
          <button type="button" className="port-studio-btn" aria-expanded={panel === 'clip'} disabled={clipRendering}
            onClick={() => show(panel === 'clip' ? null : 'clip')}>
            {clipRendering ? 'Clip rendering…' : 'Render new clip'}
          </button>
        )}
        {panel !== 'clip' && (
          <button type="button" className="port-studio-btn" aria-expanded={panel === 'still'}
            disabled={(Boolean(reason) && panel !== 'still') || stillRendering}
            onClick={() => show(panel === 'still' ? null : 'still')}>
            {stillRendering ? 'Still rendering…' : 'Render new still'}
          </button>
        )}
        {panel !== 'clip' && (
          <button type="button" className="port-studio-btn" aria-expanded={panel === 'loop'} disabled={Boolean(reason) && panel !== 'loop'}
            onClick={() => show(panel === 'loop' ? null : 'loop')}>Make GIF loop</button>
        )}
        {onEdit && panel === null && (
          <button type="button" className="port-studio-btn" disabled={Boolean(editBlocked)}
            title={editBlocked ?? 'Send this take to a model with what to change. The result is a new take.'} onClick={onEdit}>
            {take.video ? 'Edit this clip' : 'Edit this still'}
          </button>
        )}
        {(stillRendering || clipRendering) && <RenderPracticeOffer />}
      </div>
      {reason && !panel && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-port-text-muted">
          <p>{reason}</p>
          {needsName && onPromoteShot && (
            <button type="button" className="port-studio-btn" onClick={() => onPromoteShot(shot.sceneId)}>Name this shot</button>
          )}
          {needsName && !onPromoteShot && onOpenScript && (
            <button type="button" className="port-studio-btn" onClick={() => onOpenScript(shot.sceneId)}>Open in Script</button>
          )}
        </div>
      )}
      {stillFailed && (stillFailed.status === 'canceled' ? <p className="text-[11px] text-port-text-muted">Still canceled.</p>
        : <p role="alert" className="text-[11px] text-port-error">Last still failed: {stillFailed.error || 'render failed'}<FfmpegSettingsLink error={stillFailed.error} /></p>)}
      {clipFailed && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {clipFailed.status === 'canceled' ? <p className="text-port-text-muted">Clip canceled.{extendAgain}</p>
            : <p role="alert" className="text-port-error">Last {clipFailed.extension ? 'extension' : 'clip'} failed: {clipFailed.error || 'render failed'}{extendAgain}<FfmpegSettingsLink error={clipFailed.error} /></p>}
          {clipFailed.recipe && !retrySeed && (
            <button type="button" className="port-studio-btn" disabled={Boolean(reason) || submitting} onClick={editFailedClip}>Edit and retry</button>
          )}
        </div>
      )}
      {panel === 'still' && !stillRendering && (
        <FilmStillForm workId={workId} shot={shot} revision={revision} blocked={reason} entry={entry} onPatch={stable ? onPatch : null}
          cast={cast} moodBoardId={moodBoardId} onQueued={stillJobs?.add} onClose={() => setPanel(null)} />
      )}
      {panel === 'loop' && (
        <FilmFrameLoop workId={workId} shot={shot} revision={revision} entry={entry} moodBoardId={moodBoardId} blocked={reason} onSaved={onSaved} onClose={() => setPanel(null)} />
      )}
      {take?.video && take.filename && !take.file && panel !== 'clip' && (
        <FilmClipPromptUsed key={`${workId}:${shot.sceneId}:${take.filename}`} workId={workId} shotId={shot.sceneId} filename={take.filename}
          revisionKey={JSON.stringify([revision?.id, revision?.contentHash, revision?.finishing?.revision])} disabled={Boolean(reason) || clipRendering || submitting} onRetry={retryWithEdits} />
      )}
      {panel === 'clip' && (
        <FilmClipForm key={`${workId}:${shot.sceneId}:${retrySeed ? `retry:${retrySeed.startStill}` : startStill ?? ''}`} retrySeed={retrySeed} startWith={startStill} workId={workId} shot={shot} revision={revision} target={target}
          take={take} videoRef={videoRef} onKeep={stable ? onKeep : null} onSave={stable ? onSave : null}
          savedMotion={savedMotion} onSaveMotion={onSaveMotion} onSaved={onSaved}
          entry={entry} onPatch={stable ? onPatch : null} cast={cast} moodBoardId={moodBoardId}
          blocked={clipRendering ? 'A clip is already rendering.' : reason} submitting={submitting} setSubmitting={setSubmitting}
          onQueued={clipJobs?.add} onClose={closeClip} />
      )}
    </section>
  );
}
