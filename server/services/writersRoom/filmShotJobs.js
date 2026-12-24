/**
 * The media-queue side of a Film batch (#24606, #24730): a work's queued, running, failed and canceled
 * jobs of one kind (`image` stills, `video` clips), tagged `filmShot`.
 *
 * Listing, canceling the queued ones and retrying the failed ones are the same for both batches, so a
 * shot rendering twice (and billing twice) is guarded in one place. `hasPicture(shot)` says what a
 * finished batch leaves on a shot: any picture for stills, a clip take for clips.
 */
import { filmScript } from '../../lib/film/filmScript.js';

const MAX_JOB_ERROR_CHARS = 300;

export const isInFlight = job => job.status === 'queued' || job.status === 'running';
const finishedAt = job => String(job.completedAt || job.queuedAt || '');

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
 * This work's jobs of `kind`: `jobs` still queued or rendering (so a reloaded page shows its spinners again) and
 * `failed`, the newest failed or canceled job of each shot that has no newer one, with a bounded error.
 */
export async function listFilmShotJobs(workId, kind) {
  const jobs = await workFilmJobs(workId, kind);
  return {
    jobs: jobs.filter(isInFlight)
      .map(job => ({ jobId: job.id, shotId: job.params.filmShot.shotId, draftId: job.params.filmShot.draftId, status: job.status })),
    failed: newestPerShot(jobs).filter(job => job.status === 'failed' || job.status === 'canceled').map(job => ({
      jobId: job.id, shotId: job.params.filmShot.shotId, draftId: job.params.filmShot.draftId, status: job.status,
      error: typeof job.error === 'string' && job.error ? job.error.slice(0, MAX_JOB_ERROR_CHARS) : null,
    })),
  };
}

/** Cancel only this work's queued jobs of `kind` (running ones finish); the Render Queue's bulk cancel spans every project. */
export async function cancelQueuedFilmShotJobs(workId, kind) {
  const { cancelQueuedJobs } = await import('../mediaJobQueue/index.js');
  return cancelQueuedJobs({ kind, match: job => job.params?.filmShot?.workId === workId });
}

/** The id and every version it was made from, newest first (mirrors the client's `draftLineage`). */
export function draftLineage(drafts, draftId) {
  const lineage = [];
  for (let id = draftId; id && !lineage.includes(id); id = drafts.find(item => item.id === id)?.createdFromVersionId) lineage.push(id);
  return lineage;
}

/** True when a job queued for `expected` (absent on jobs queued before it was recorded) no longer matches the shot's current expectation. */
const expectationChanged = (expected, current) => Boolean(expected) && Object.entries(expected).some(([key, value]) => current?.[key] !== value);

/**
 * Re-queue one job of each shot whose newest job failed (not canceled) through the shared retry: a render that its
 * provider accepted and that can still be collected, which costs nothing, or else that newest job. A shot that
 * `hasPicture` now (the board offers a retry only for shots without one) or that left the script is skipped, as is
 * a job from a draft outside the active lineage and one whose recorded `filmShot.expected` (the prompt or clip length it
 * was queued for) differs from `currentExpectation(shot, { work, active, ...cast })` now: re-sending it would bill the
 * old input. Answers `{ retried, skipped, failed, jobs, changed, reason? }`: `jobs` are the new queue entries,
 * `changed` the shot ids skipped for a changed shot, `failed` the retries the queue refused
 * (`reason` is the first refusal), so one refusal never strands the rest. A newest job passed over for an accepted
 * render counts as skipped.
 */
export async function retryFailedFilmShotJobs(workId, kind, hasPicture, currentExpectation) {
  const [{ getWorkWithBody }, { loadWorkCast }, { retryMediaJob }, { canCheckAgain }] = await Promise.all([
    import('./local.js'), import('./workCast.js'), import('../mediaJobRetry/retryMediaJob.js'), import('../mediaJobQueue/index.js'),
  ]);
  const { manifest, body } = await getWorkWithBody(workId);
  const shots = new Map(filmScript(body).scenes.map(shot => [shot.sceneId, shot]));
  const active = manifest.drafts?.find(draft => draft.id === manifest.activeDraftVersionId);
  const lineage = new Set(draftLineage(manifest.drafts || [], manifest.activeDraftVersionId));
  const cast = await loadWorkCast(workId);
  const out = { retried: 0, skipped: 0, failed: 0, jobs: [], changed: [] };
  let reason = null;
  const jobs = await workFilmJobs(workId, kind);
  for (const newest of newestPerShot(jobs)) {
    if (newest.status !== 'failed') continue;
    const { shotId } = newest.params.filmShot;
    const shot = shots.get(shotId);
    if (!shot || hasPicture(shot)) {
      out.skipped += 1;
      continue;
    }
    const isInLineage = job => lineage.has(job.params.filmShot.draftId);
    const expectation = currentExpectation(shot, { work: manifest, active, ...cast });
    const isChanged = job => expectationChanged(job.params.filmShot.expected, expectation);
    // An accepted render of an earlier version of the shot does not fill it.
    const [collectable] = newestPerShot(jobs.filter(job => job.params.filmShot.shotId === shotId
      && canCheckAgain(job) && isInLineage(job) && !isChanged(job)));
    const job = collectable ?? newest;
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
      out.jobs.push({ jobId: result.jobId, shotId, retriedFrom: job.id });
      out.retried += 1;
    } catch (err) {
      console.log(`⚠️ film ${kind} retry-failed ${workId}/${shotId} skipped: ${err.message}`);
      reason ??= err.message;
      out.failed += 1;
    }
  }
  return { ...out, ...(reason ? { reason } : {}) };
}
