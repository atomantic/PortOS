/**
 * The media-queue side of a Film batch (#24606, #24730): a work's queued, running, failed and canceled
 * jobs of one kind (`image` stills, `video` clips), tagged `filmShot`.
 *
 * Listing, canceling the queued ones and retrying the failed ones are the same for both batches, so a
 * shot rendering twice (and billing twice) is guarded in one place. `hasPicture(shot, tag)` says what a
 * finished batch leaves on a shot: any picture for stills, a clip take for clips.
 */
import { filmScript } from '../../lib/film/filmScript.js';
import { retryCostUsd } from '../../lib/video/renderRetryPrice.js';

const MAX_JOB_ERROR_CHARS = 300;

export const isInFlight = job => job.status === 'queued' || job.status === 'running';
// An extension of a clip take (videoGen/extendHosted.js) is tagged like a render but is not the shot's render.
const isExtension = job => Boolean(job.params.filmShot.expected?.extendedFrom);
// What the board needs to know if this job fails: an end frame or an edit of a still is offered for retry although the shot
// already has a picture, an extension never is.
const jobFlags = job => ({
  ...(job.params.filmShot.frame === 'end' || job.params.filmShot.refine ? { addsTake: true } : {}),
  ...(isExtension(job) ? { extension: true } : {}),
});
const finishedAt = job => String(job.completedAt || job.queuedAt || '');
// Motion text written for one clip is saved nowhere on the shot, so an ended clip hands it back, exactly as typed.
const editRecipe = job => {
  const { clipRecipe, motionOverride } = job.params.filmShot;
  if (!clipRecipe || motionOverride === undefined) return {};
  const { lane, model, startStill, houseRules } = clipRecipe;
  return { recipe: { lane, model, startStill, motion: motionOverride, houseRules } };
};

/** Every `kind` job tagged with this work's `filmShot`, in any state the queue and its archive still hold. */
export async function workFilmJobs(workId, kind) {
  const { listJobs } = await import('../mediaJobQueue/index.js');
  return listJobs({ kind }).filter(job => job.params?.filmShot?.workId === workId);
}

/** The shots with a queued or running job of `kind`. */
export async function inFlightFilmShots(workId, kind) {
  return new Set((await workFilmJobs(workId, kind)).filter(isInFlight).map(job => job.params.filmShot.shotId));
}

/**
 * The newest job of each shot: a failure that a later job superseded is no longer the shot's state. A queued or
 * running job outranks a finished one, since a failure can end after its replacement was queued.
 */
function newestPerShot(jobs) {
  const newest = new Map();
  for (const job of jobs) {
    const held = newest.get(job.params.filmShot.shotId);
    if (!held || (isInFlight(job) === isInFlight(held) ? finishedAt(job) > finishedAt(held) : isInFlight(job))) newest.set(job.params.filmShot.shotId, job);
  }
  return [...newest.values()];
}

/**
 * The accepted render of each shot that can still be collected for no new charge, by shot id. A shot whose newest job is
 * in flight or finished has none, nor has one whose accepted render no longer `matches(job)` the shot.
 */
export async function collectableFilmShotJobs(jobs, matches) {
  const { canCheckAgain } = await import('../mediaJobQueue/index.js');
  const ended = new Set(newestPerShot(jobs).filter(job => job.status === 'failed' || job.status === 'canceled').map(job => job.params.filmShot.shotId));
  return new Map(newestPerShot(jobs.filter(job => ended.has(job.params.filmShot.shotId) && canCheckAgain(job) && matches(job)))
    .map(job => [job.params.filmShot.shotId, job]));
}

/**
 * This work's jobs of `kind`: `jobs` still queued or rendering (so a reloaded page shows its spinners again) and
 * `failed`, the failed or canceled job of each shot that has no newer one, with a bounded error. That is the job a retry
 * takes: `collectable` marks an accepted render that is fetched for no new charge, else it is the shot's newest.
 * `retryCostUsd` is what the retry pays for it: 0 when it is collected, left out (canceled, or the shot changed) or runs on an
 * unmetered backend, null when the price is not known. `recipe` refills the clip form of a clip queued with its own motion
 * text. The caller leaves out shots that have a picture or render again.
 */
export async function listFilmShotJobs(workId, kind, currentExpectation) {
  const [jobs, { canCheckAgain }] = await Promise.all([workFilmJobs(workId, kind), import('../mediaJobQueue/index.js')]);
  const ended = newestPerShot(jobs).filter(job => job.status === 'failed' || job.status === 'canceled');
  const priceOf = job => (job.status === 'failed' ? retryCostUsd(job) : 0);
  // Only a paid render needs the shot as it is now, which loads the whole work.
  const needsShots = jobs.some(canCheckAgain) || ended.some(job => priceOf(job) !== 0);
  const { matches } = needsShots ? await loadShotMatch(workId, currentExpectation) : { matches: () => true };
  const collectable = await collectableFilmShotJobs(jobs, matches);
  return {
    jobs: jobs.filter(isInFlight)
      .map(job => ({ jobId: job.id, shotId: job.params.filmShot.shotId, draftId: job.params.filmShot.draftId, status: job.status, ...jobFlags(job) })),
    failed: ended.map((newest) => {
      const { shotId } = newest.params.filmShot;
      const job = collectable.get(shotId) ?? newest;
      return {
        jobId: job.id, shotId, draftId: job.params.filmShot.draftId, status: job.status,
        error: typeof job.error === 'string' && job.error ? job.error.slice(0, MAX_JOB_ERROR_CHARS) : null,
        ...(collectable.has(shotId) ? { collectable: true } : {}),
        ...jobFlags(job),
        ...(kind === 'video' ? editRecipe(job) : {}),
        retryCostUsd: collectable.has(shotId) || !matches(job) ? 0 : priceOf(job),
      };
    }),
  };
}

/**
 * Cancel the queued jobs of `kind` that the board shows: this work's, of the open version or one it was made from (running
 * ones finish). The Render Queue's bulk cancel spans every project.
 */
export async function cancelQueuedFilmShotJobs(workId, kind) {
  const [{ cancelQueuedJobs }, { getWorkWithBody }] = await Promise.all([import('../mediaJobQueue/index.js'), import('./local.js')]);
  const { manifest } = await getWorkWithBody(workId);
  const lineage = draftLineage(manifest.drafts || [], manifest.activeDraftVersionId);
  return cancelQueuedJobs({ kind, match: ({ params }) => params?.filmShot?.workId === workId && lineage.includes(params.filmShot.draftId) });
}

/** The id and every version it was made from, newest first (mirrors the client's `draftLineage`). */
export function draftLineage(drafts, draftId) {
  const lineage = [];
  for (let id = draftId; id && !lineage.includes(id); id = drafts.find(item => item.id === id)?.createdFromVersionId) lineage.push(id);
  return lineage;
}

/** True when a job queued for `expected` (absent on jobs queued before it was recorded) no longer matches the shot's current expectation. */
export const expectationChanged = (expected, current) => Boolean(expected) && Object.entries(expected).some(([key, value]) => current?.[key] !== value);

/** The work's shots by id, and how one of its jobs compares with `currentExpectation(shot, { work, active, ...cast })` now. */
async function loadShotMatch(workId, currentExpectation) {
  const [{ getWorkWithBody }, { loadWorkCast }] = await Promise.all([import('./local.js'), import('./workCast.js')]);
  const { manifest, body } = await getWorkWithBody(workId);
  const shots = new Map(filmScript(body).scenes.map(shot => [shot.sceneId, shot]));
  const active = manifest.drafts?.find(draft => draft.id === manifest.activeDraftVersionId);
  const lineage = new Set(draftLineage(manifest.drafts || [], manifest.activeDraftVersionId));
  const cast = await loadWorkCast(workId);
  const isInLineage = job => lineage.has(job.params.filmShot.draftId);
  const isChanged = ({ params: { filmShot } }) => expectationChanged(filmShot.expected, currentExpectation(shots.get(filmShot.shotId), { work: manifest, active, ...cast, filmShot }));
  return { shots, isInLineage, isChanged, matches: job => shots.has(job.params.filmShot.shotId) && isInLineage(job) && !isChanged(job) };
}

/**
 * Re-queue one job of each shot whose newest job failed through the shared retry: a render that its provider accepted and
 * that can still be collected, which costs nothing (also when a newer job was canceled), or else that newest job. A shot that
 * `hasPicture` now (the board offers a retry only for shots without one) or that left the script is skipped, as is
 * a job from a draft outside the active lineage and one whose recorded `filmShot.expected` (the prompt or clip length it
 * was queued for) differs from `currentExpectation(shot, { work, active, ...cast })` now: re-sending it would bill the
 * old input. Answers `{ retried, skipped, failed, jobs, changed, reason? }`: `jobs` are the new queue entries,
 * `changed` the shot ids skipped for a changed shot, `failed` the retries the queue refused
 * (`reason` is the first refusal), so one refusal never strands the rest. A newest job passed over for an accepted
 * render counts as skipped.
 */
export async function retryFailedFilmShotJobs(workId, kind, hasPicture, currentExpectation) {
  const [{ shots, isInLineage, isChanged, matches }, { retryMediaJob }, jobs] = await Promise.all([
    loadShotMatch(workId, currentExpectation), import('../mediaJobRetry/retryMediaJob.js'), workFilmJobs(workId, kind),
  ]);
  // A failed extension is sent again only from its take, after a new preview.
  const renders = jobs.filter(job => !isExtension(job));
  const collectable = await collectableFilmShotJobs(renders, matches);
  const out = { retried: 0, skipped: 0, failed: 0, jobs: [], changed: [] };
  let reason = null;
  for (const newest of newestPerShot(renders)) {
    const { shotId } = newest.params.filmShot;
    if (newest.status !== 'failed' && !collectable.has(shotId)) continue;
    const shot = shots.get(shotId);
    if (!shot || hasPicture(shot, newest.params.filmShot)) {
      out.skipped += 1;
      continue;
    }
    const job = collectable.get(shotId) ?? newest;
    if (job !== newest) out.skipped += 1;
    if (!isInLineage(job)) {
      out.skipped += 1;
      continue;
    }
    if (isChanged(job)) {
      out.skipped += 1;
      out.changed.push(shotId);
      continue;
    }
    try {
      const result = await retryMediaJob(job, {});
      out.jobs.push({ jobId: result.jobId, shotId, ...jobFlags(job), retriedFrom: job.id });
      out.retried += 1;
    } catch (err) {
      console.log(`⚠️ film ${kind} retry-failed ${workId}/${shotId} skipped: ${err.message}`);
      reason ??= err.message;
      out.failed += 1;
    }
  }
  return { ...out, ...(reason ? { reason } : {}) };
}
