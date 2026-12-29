// Film clips batch (#24730): queue a clip for every shot that has an approved still and no clip. Opening the
// dialog only previews: the director chooses the renderer and model (nothing is preselected), and the
// server answers with each shot's prompt, length and price and the shots it left out with the reason.
// Nothing is queued until **Queue** is pressed, and a renderer with no price needs the director's tick.

import { useEffect, useMemo, useState } from 'react';
import { filmClipLaneOptions, filmClipModelOptions, FILM_CLIPS_MAX_BATCH } from '../../lib/filmClipLanes.js';
import { formatUsd, paidClipsText, plural } from '../../lib/formatters.js';
import { listVideoModels } from '../../services/apiImageVideo';
import { cancelQueuedFilmClips, previewFilmClips, queueFilmClips, retryFailedFilmClips } from '../../services/apiFilm';
import toast from '../ui/Toast';
import {
  BatchPanelFooter, BatchPromptRow, BatchProvisionalNotice, BatchQueueChrome, BatchSkippedShots,
  NO_FAILED, NO_RENDERING, NO_WAITING, useBatchQueueActions, useFilmBatchPreview,
} from './FilmBatchQueue.jsx';
import { filmDefaultTake, hasUsableFilmClip } from '../../lib/filmScript.js';
import { failedClipShots } from './filmTakes.js';

const NO_LOCAL_MODELS = Object.freeze({ status: 'idle', models: [] });
const FIELD = 'min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text pointer-coarse:min-h-11';
const LANES = filmClipLaneOptions();

/**
 * `scenes` are the plan's shots, `stableIds` the ones with their own SHOT note (a take can only be filed under
 * those), `revision` the saved draft `{ id, contentHash }`. `blocked` names why the batch is unavailable (unsaved
 * text). `onQueued(jobs)` receives `[{ jobId, shotId }]`. `rendering` is the set of shots with a queued or running
 * clip, `waiting` the `{ jobId, shotId }` still queued, `failed` the failed clips by shot id (from `useFilmShotJobs`) and `loadError` why that list could not be read.
 * `onOpenShot(shot)` selects a shot from a preview or skipped row.
 */
export default function FilmClipsBatch({ workId, revision, scenes, stableIds, blocked, onQueued, onOpenShot, rendering = NO_RENDERING, waiting = NO_WAITING, failed = NO_FAILED, loadError = null, practiceOffer = false }) {
  const [open, setOpen] = useState(false);
  const [lane, setLane] = useState('');
  const [model, setModel] = useState('');
  const [onlyApproved, setOnlyApproved] = useState(true);
  const [fromShot, setFromShot] = useState('');
  const [toShot, setToShot] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [local, setLocal] = useState(NO_LOCAL_MODELS);
  const failedShots = useMemo(() => failedClipShots(scenes, rendering, failed), [scenes, rendering, failed]);
  const modelOptions = useMemo(() => filmClipModelOptions(lane, local.models), [lane, local.models]);
  const needsModel = modelOptions !== null;
  const baseInput = useMemo(() => (revision?.id && revision.contentHash && lane && (!needsModel || model) ? {
    draftVersionId: revision.id, expectedContentHash: revision.contentHash, lane, onlyApproved,
    ...(needsModel ? { model } : {}),
    ...(fromShot ? { fromShot } : {}),
    ...(toShot ? { toShot } : {}),
    // Speed and start offset set the lengths and prices, so a saved finishing change re-previews and an unseen one is refused.
    expectedFinishingRevision: revision.finishing?.revision ?? null,
  } : null), [revision?.id, revision?.contentHash, revision?.finishing?.revision, lane, model, needsModel, onlyApproved, fromShot, toShot]);
  const {
    preview, data, submitting, problem, rulesOn, setRulesOn, eligible, openShot, input, reset, runSubmit,
  } = useFilmBatchPreview({
    workId, scenes, stableIds, rendering,
    enabled: Boolean(open && !blocked),
    baseInput,
    fetchPreview: previewFilmClips,
    previewErrorFallback: 'Could not prepare the clips',
    queueErrorFallback: 'Could not queue the clips',
    onQueued, onOpenShot,
    onPreviewStart: () => setAccepted(false),
  });
  // The same test the server's skipReason applies to a still, so the count matches the preview under either setting.
  const stillReady = (shot) => {
    const still = filmDefaultTake(shot, { kind: 'still' });
    return Boolean(still) && (!onlyApproved || still.review === 'approved');
  };
  const waitingCount = eligible.filter((shot) => stillReady(shot) && !hasUsableFilmClip(shot) && !rendering.has(shot.sceneId)).length;
  const order = useMemo(() => eligible.map((shot) => shot.sceneId), [eligible]);
  // The To shot choices start at the From shot, so an inverted range cannot be picked.
  const toOptions = useMemo(() => eligible.slice(Math.max(0, order.indexOf(fromShot))), [eligible, order, fromShot]);
  const pickFrom = (next) => {
    setFromShot(next);
    if (toShot && order.indexOf(toShot) < order.indexOf(next)) setToShot('');
  };

  // The local catalog is read once, when the director first picks the local renderer.
  useEffect(() => {
    if (lane !== 'local' || local.status !== 'idle') return undefined;
    let current = true;
    setLocal({ status: 'loading', models: [] });
    listVideoModels({ silent: true })
      .then((models) => { if (current) setLocal({ status: 'ready', models }); })
      .catch(() => { if (current) setLocal({ status: 'error', models: [] }); });
    return () => { current = false; };
  }, [lane, local.status]);

  const close = () => { setOpen(false); setAccepted(false); reset(); };
  const unpriced = data ? data.estimateUsd === null : false;
  const paid = data?.collect.length ?? 0;
  const canQueue = Boolean(data?.count || paid) && !submitting && (!unpriced || accepted);
  const submit = async () => {
    if (!canQueue) return;
    const result = await runSubmit((currentInput) => queueFilmClips(workId, { ...currentInput, ...(unpriced ? { acceptUnpriced: true } : {}) }, { silent: true }));
    if (!result) return;
    const rendered = result.jobs.length - result.collected;
    toast.success([rendered > 0 && `Queued ${plural(rendered, 'clip')}`, result.collected > 0 && `Fetching ${plural(result.collected, 'paid clip')}`].filter(Boolean).join(' · '));
    close();
  };
  const queue = useBatchQueueActions({
    noun: 'clip', done: 'a clip', cancel: () => cancelQueuedFilmClips(workId), retry: () => retryFailedFilmClips(workId), onQueued,
  });
  const pickLane = (next) => { setLane(next); setModel(''); };
  const modelLabel = modelOptions?.find((option) => option.id === data?.model)?.label || data?.model || '';
  const laneLabel = LANES.find((option) => option.id === data?.lane)?.label || data?.lane || '';

  return (
    <div className="shrink-0 border-b border-port-border/60 px-2 py-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="port-studio-btn" aria-expanded={open} disabled={Boolean(blocked) || !eligible.length}
          onClick={() => (open ? close() : setOpen(true))}>
          Clips for shots with a still ({waitingCount})
        </button>
      </div>
      <BatchQueueChrome noun="clip" loadError={loadError} rendering={rendering} waiting={waiting} failed={failedShots}
        queue={queue} scenes={scenes} blocked={blocked} practiceOffer={practiceOffer} />
      {open && !blocked && (
        <section aria-label="Queue clips" className="mt-1.5 space-y-2 rounded border border-port-border bg-port-bg/40 p-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label htmlFor="film-clips-lane" className="text-port-text-muted">Renderer</label>
            <select id="film-clips-lane" className={FIELD} value={lane} onChange={(event) => pickLane(event.target.value)}>
              <option value="" disabled>Choose a renderer</option>
              {LANES.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
            {needsModel && (
              <>
                <label htmlFor="film-clips-model" className="text-port-text-muted">Model</label>
                <select id="film-clips-model" className={FIELD} value={model} onChange={(event) => setModel(event.target.value)}
                  disabled={lane === 'local' && local.status !== 'ready'}>
                  <option value="" disabled>{lane === 'local' && local.status === 'loading' ? 'Reading local models…' : 'Choose a model'}</option>
                  {modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                </select>
              </>
            )}
          </div>
          {lane === 'local' && local.status === 'error' && <p role="alert" className="text-xs text-port-error">Could not read this install's local video models.</p>}
          {lane === 'local' && local.status === 'ready' && !modelOptions.length && (
            <p className="text-xs text-port-warning">No local model on this install takes a still as its start frame.</p>
          )}
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="flex min-h-7 items-center gap-1.5 pointer-coarse:min-h-11">
              <input type="checkbox" checked={onlyApproved} onChange={(event) => setOnlyApproved(event.target.checked)} />
              Only shots whose still is approved
            </label>
            <label htmlFor="film-clips-from" className="text-port-text-muted">From shot</label>
            <select id="film-clips-from" className={FIELD} value={fromShot} onChange={(event) => pickFrom(event.target.value)}>
              <option value="">First</option>
              {eligible.map((shot) => <option key={shot.sceneId} value={shot.sceneId}>{shot.sceneId}</option>)}
            </select>
            <label htmlFor="film-clips-to" className="text-port-text-muted">To shot</label>
            <select id="film-clips-to" className={FIELD} value={toShot} onChange={(event) => setToShot(event.target.value)}>
              <option value="">Last</option>
              {toOptions.map((shot) => <option key={shot.sceneId} value={shot.sceneId}>{shot.sceneId}</option>)}
            </select>
          </div>
          <BatchProvisionalNotice noun="clip" eligibleCount={eligible.length} totalCount={scenes.length} />
          {!input && <p className="text-xs text-port-text-muted">{lane ? 'Choose a model to see the clips.' : 'Choose a renderer to see the clips and their price.'}</p>}
          {preview.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Preparing clips…</p>}
          {data && (
            <p role="status" className="text-xs text-port-text">
              {data.count
                ? `Queue ${plural(data.count, 'clip')} on ${laneLabel}${modelLabel ? ` · ${modelLabel}` : ''}. ${unpriced
                  ? 'Price unknown for this renderer.'
                  : `About ${formatUsd(data.estimateUsd)}.`}`
                : paid > 0 ? 'No new clip to queue.' : 'No shot has an approved still waiting for a clip.'}
              {data.count > 0 && !unpriced && data.count > 1 && ` ${formatUsd(data.estimateUsd / data.count)} per clip on average.`}
              {paid > 0 && ` ${paidClipsText(paid)}`}
            </p>
          )}
          {data?.count > 0 && unpriced && (
            <label className="flex min-h-7 items-start gap-1.5 text-xs pointer-coarse:min-h-11">
              <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
              <span>I accept queueing these clips without a price estimate.</span>
            </label>
          )}
          {paid > 0 && (
            <details className="text-xs text-port-text-muted">
              <summary className="cursor-pointer">{plural(paid, 'paid clip')} to fetch</summary>
              <ul aria-label="Paid clips to fetch" className="mt-1 space-y-0.5">
                {data.collect.map((shot) => <li key={shot.shotId}><strong>{shot.shotId}</strong>: {shot.direction || shot.heading}</li>)}
              </ul>
            </details>
          )}
          <BatchSkippedShots skipped={data?.skipped} onOpenShot={openShot} />
          <BatchPanelFooter problem={problem} rulesOn={rulesOn} onRulesChange={setRulesOn} data={data} canSubmit={canQueue}
            submitLabel={submitting ? 'Queueing…' : [data?.count > 0 && `Queue ${plural(data.count, 'clip')}`, paid > 0 && `Fetch ${plural(paid, 'paid clip')}`].filter(Boolean).join(' · ') || 'Queue'}
            onSubmit={submit} onClose={close} listLabel="Clips to queue"
            listNote={`Each clip starts from its shot's still and is added to the shot as a take. One batch queues at most ${FILM_CLIPS_MAX_BATCH} clips.`}>
            {data?.shots.map((shot) => (
              <BatchPromptRow key={shot.shotId} shot={shot} onOpenShot={openShot}>
                {shot.motion && <span className="rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">Motion from still</span>}
                <span className="shrink-0 text-[10px] text-port-text-muted">
                  {shot.clipSec} s clip{shot.lengthReason ? `, because ${shot.lengthReason}` : ''} · {shot.costUsd === null ? 'price unknown' : formatUsd(shot.costUsd)}
                </span>
              </BatchPromptRow>
            ))}
          </BatchPanelFooter>
        </section>
      )}
    </div>
  );
}
