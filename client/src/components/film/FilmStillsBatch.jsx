// Film stills batch (#24606): render a still for every shot without a picture, or for hand-picked
// shots, in one confirmed batch. Opening the panel only previews: it lists each shot with the
// prompt the server composed and asks for the renderer and model. Nothing is queued until
// **Render** is pressed.

import { useMemo, useState } from 'react';
import { hasUsableFilmPicture } from '../../lib/filmScript.js';
import { formatUsd, plural } from '../../lib/formatters.js';
import { modeLabel } from '../../lib/imageGenBackends';
import { cancelQueuedFilmStills, previewFilmStills, queueFilmStills, retryFailedFilmStills } from '../../services/apiFilm';
import RecordRenderPinRow from '../imageGen/RecordRenderPinRow';
import toast from '../ui/Toast';
import {
  BatchPanelFooter, BatchPromptRow, BatchProvisionalNotice, BatchQueueChrome, BatchSkippedShots,
  NO_FAILED, NO_RENDERING, NO_WAITING, useBatchQueueActions, useFilmBatchPreview,
} from './FilmBatchQueue.jsx';
import { failedStillShots } from './filmTakes.js';

const NO_PIN = { imageMode: null, imageModelId: null };
const SKIPPED_WHY = { missing: 'the file is not in the gallery', unsupported: 'this renderer takes no more reference images', ambiguous: 'several guide sheets qualify; choose one in the shot\'s prompt panel' };

/**
 * `scenes` are the plan's shots, `stableIds` the ones with their own SHOT note (a take can only be
 * filed under those), `revision` the saved draft `{ id, contentHash }`. `blocked` names why the batch
 * is unavailable (unsaved text). `onQueued(jobs)` receives `[{ jobId, shotId }]`; `onOpenShot(shot)` selects a shot.
 * `rendering` is the set of shots with a queued or running still, `waiting` the `{ jobId, shotId }` still queued, `failed` the failed stills by shot id
 * (from `useFilmShotJobs`) and `loadError` why that list could not be read.
 */
export default function FilmStillsBatch({ workId, revision, scenes, stableIds, blocked, onQueued, onOpenShot, rendering = NO_RENDERING, waiting = NO_WAITING, failed = NO_FAILED, loadError = null, practiceOffer = false }) {
  const [open, setOpen] = useState(null);
  const [picked, setPicked] = useState(() => new Set());
  const [pin, setPin] = useState(NO_PIN);
  const failedShots = useMemo(() => failedStillShots(scenes, rendering, failed), [scenes, rendering, failed]);
  const shotKey = open === 'selected'
    ? scenes.filter((shot) => stableIds.has(shot.sceneId) && picked.has(shot.sceneId)).map((shot) => shot.sceneId).join('\n')
    : '';
  const baseInput = useMemo(() => (revision?.id && revision.contentHash ? {
    draftVersionId: revision.id, expectedContentHash: revision.contentHash,
    ...(shotKey ? { shotIds: shotKey.split('\n') } : {}),
    ...(pin.imageMode ? { mode: pin.imageMode, model: pin.imageModelId } : {}),
  } : null), [revision?.id, revision?.contentHash, shotKey, pin.imageMode, pin.imageModelId]);
  const {
    preview, data, submitting, problem, rulesOn, setRulesOn, eligible, openShot, reset, runSubmit,
  } = useFilmBatchPreview({
    workId, scenes, stableIds, rendering,
    enabled: Boolean(open && !blocked && (open === 'missing' || shotKey)),
    baseInput,
    fetchPreview: previewFilmStills,
    previewErrorFallback: 'Could not prepare the stills',
    queueErrorFallback: 'Could not queue the stills',
    onQueued, onOpenShot,
  });
  const missingCount = eligible.filter((shot) => !hasUsableFilmPicture(shot) && !rendering.has(shot.sceneId)).length;

  const close = () => { setOpen(null); setPicked(new Set()); reset(); };
  const submit = async () => {
    if (submitting || !data?.count) return;
    const result = await runSubmit((currentInput) => queueFilmStills(workId, currentInput, { silent: true }));
    if (!result) return;
    toast.success(`Queued ${plural(result.jobs.length, 'still')}`);
    close();
  };
  const queue = useBatchQueueActions({
    noun: 'still', done: 'a picture', cancel: () => cancelQueuedFilmStills(workId), retry: () => retryFailedFilmStills(workId), onQueued,
  });
  const toggle = (id) => setPicked((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const renderer = data ? `${modeLabel(data.mode)}${data.model ? ` · ${data.model}` : ''}` : '';
  return (
    <div className="shrink-0 border-b border-port-border/60 px-2 py-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="port-studio-btn" aria-expanded={open === 'missing'} disabled={Boolean(blocked) || !missingCount}
          onClick={() => (open === 'missing' ? close() : setOpen('missing'))}>
          Stills for shots without a picture ({missingCount})
        </button>
        <button type="button" className="port-studio-btn" aria-expanded={open === 'selected'} disabled={Boolean(blocked) || !eligible.length}
          onClick={() => (open === 'selected' ? close() : setOpen('selected'))}>
          Selected shots…
        </button>
      </div>
      <BatchQueueChrome noun="still" loadError={loadError} rendering={rendering} waiting={waiting} failed={failedShots}
        queue={queue} scenes={scenes} blocked={blocked} practiceOffer={practiceOffer} />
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
          <BatchProvisionalNotice noun="still" eligibleCount={eligible.length} totalCount={scenes.length} />
          {preview.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Preparing prompts…</p>}
          {open === 'selected' && !shotKey && <p className="text-xs text-port-text-muted">Pick the shots to render.</p>}
          {data && (
            <p role="status" className="text-xs text-port-text">
              {data.count
                ? `Render ${plural(data.count, 'still')} on ${renderer}. ${data.estimateUsd === null ? 'No price estimate for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}`
                : 'Every shot already has a picture or is rendering.'}
            </p>
          )}
          <BatchSkippedShots skipped={data?.skipped} onOpenShot={openShot} />
          <BatchPanelFooter problem={problem} rulesOn={rulesOn} onRulesChange={setRulesOn} data={data} canSubmit={Boolean(data?.count) && !submitting}
            submitLabel={submitting ? 'Queueing…' : data?.count ? `Render ${plural(data.count, 'still')}` : 'Render'}
            onSubmit={submit} onClose={close} listLabel="Stills to render"
            listNote="Each still is added to its shot as a take. If a shot without a picture gets one before its still finishes, the shot is left alone and the still stays in the gallery.">
            {data?.shots.map((shot) => (
              <BatchPromptRow key={shot.shotId} shot={shot} onOpenShot={shot.composed ? openShot : null}
                warnings={shot.skippedReferences?.map((reference) => (
                  <p key={reference.filename} className="text-[11px] text-port-warning">
                    {reference.name}'s reference sheet is not sent: {SKIPPED_WHY[reference.reason] || 'it cannot be attached'}.
                  </p>
                ))}>
                {shot.hasTake && <span className="rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">Another take</span>}
                {shot.composed && <span className="rounded bg-port-border/40 px-1 text-[10px] text-port-text-muted">Composed from the script</span>}
              </BatchPromptRow>
            ))}
          </BatchPanelFooter>
        </section>
      )}
    </div>
  );
}
