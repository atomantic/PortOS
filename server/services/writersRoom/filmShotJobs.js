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

/** The newest job of each shot: a failure that a later job superseded is no longer the shot's state. */
function newestPerShot(jobs) {
  const newest = new Map();
  for (const job of jobs) {
    const held = newest.get(job.params.filmShot.shotId);
    if (!held || finishedAt(job) > finishedAt(held)) newest.set(job.params.filmShot.shotId, job);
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

/**
 * Re-queue the newest failed (not canceled) job of each shot through the shared retry. A shot that
 * `hasPicture` now (the board offers a retry only for shots without one) or that left the script is skipped. Answers `{ retried, skipped, failed, jobs, reason? }`: `jobs` are the new queue entries, `failed`
 * the retries the queue refused (`reason` is the first refusal), so one refusal never strands the rest.
 */
export async function retryFailedFilmShotJobs(workId, kind, hasPicture, { operatorHostControl = false } = {}) {
  const [{ getWorkWithBody }, { retryMediaJob }] = await Promise.all([import('./local.js'), import('../mediaJobRetry/retryMediaJob.js')]);
  const { body } = await getWorkWithBody(workId);
  const shots = new Map(filmScript(body).scenes.map(shot => [shot.sceneId, shot]));
  const out = { retried: 0, skipped: 0, failed: 0, jobs: [] };
  let reason = null;
  for (const job of newestPerShot(await workFilmJobs(workId, kind))) {
    if (job.status !== 'failed') continue;
    const { shotId } = job.params.filmShot;
    const shot = shots.get(shotId);
    if (!shot || hasPicture(shot)) {
      out.skipped += 1;
      continue;
    }
    try {
      const result = await retryMediaJob(job, {}, { operatorHostControl });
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
