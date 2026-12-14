/**
 * One lifecycle for the Music Video background jobs that stream over SSE and
 * are addressed by job id (`/…/:jobId/events`): a job record, the project's
 * active-job slot, start, cancel, the terminal frames, settle, and the delayed
 * close that lets a late client read the last frame. A module keeps only its
 * work; the second-start policy, the cancel answer and the order a job ends in
 * are stated here once.
 *
 * Not `createSseRunner` (lib/sseUtils.js): that addresses a run by a key; these
 * routes and the client's `useSseJobSlot` address one by its job id.
 *
 * How a job ends, on every path:
 *   1. its status is set and it is marked settled;
 *   2. the project's active slot is released (only if it still names this job,
 *      so a late settle never frees a newer job's slot);
 *   3. the module's `cleanup` runs (scratch files: awaited after the release so a next start
 *      is never refused for the duration of a delete) and then the terminal's `beforeFrame`
 *      hook (events that must follow the release);
 *   4. the terminal frame is broadcast, replayed to late clients from `lastPayload`;
 *   5. the job is scheduled to close.
 */

import { randomUUID } from 'crypto';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { ServerError } from '../../lib/errorHandler.js';
import { broadcastSse, attachSseClient, closeJobAfterDelay } from '../../lib/sseUtils.js';
import { musicVideoEvents } from './events.js';

const TERMINAL = Symbol('project-job-terminal');

// One 'project-deleted' listener for every runner (a listener per runner would pass the emitter's
// default cap): each runner registers a handler that cancels its own jobs for the deleted project.
const deletedProjectHandlers = new Set();
let listeningForDeletedProjects = false;
const listenForDeletedProjects = () => {
  if (listeningForDeletedProjects) return;
  listeningForDeletedProjects = true;
  musicVideoEvents.on('project-deleted', ({ projectId }) => {
    for (const handler of deletedProjectHandlers) {
      try { handler(projectId); } catch (err) { console.error(`❌ canceling jobs of a deleted project failed: ${err?.message || err}`); }
    }
  });
};

/**
 * What `work` returns when it needs control of the terminal frame: the frame
 * itself (`null` when `work` already broadcast it; then pass the job's final `status`),
 * an optional `beforeFrame` hook that runs after the slot is released and before the frame, and `retain`
 * for a job whose record outlives the replay window (the module then deletes it
 * from `runner.jobs`). Without it, whatever `work` returns becomes the fields of
 * the `complete` frame.
 */
export const terminal = (frame, { beforeFrame = null, retain = false, status = null } = {}) => ({ [TERMINAL]: true, frame, beforeFrame, retain, status });

const STATUS_OF_FRAME = { complete: 'complete', canceled: 'canceled', error: 'error' };

const defaultBusy = (label) => ({ jobId }) => new ServerError(`A ${label} is already running for this project.`, {
  status: 409, code: 'JOB_IN_PROGRESS', ...(jobId ? { context: { jobId } } : {}),
});

/**
 * @param {object} options
 * @param {string} options.label  names the job in log lines ("lyric alignment")
 * @param {'reuse'|'refuse'} [options.onBusy]  what a second start for a busy project does:
 *   `reuse` resolves `{ jobId, reused: true }` for the running job, `refuse` throws.
 * @param {(info: { projectId: string, jobId: string|null }) => Error} [options.busyError]  the refusal
 * @param {Map} [options.active]  the project -> job id slot map; pass a tracked render map when
 *   the job must count toward system activity.
 * @param {(projectId: string) => void} [options.release]  frees a slot (default `active.delete`)
 * @param {(job: object) => (true|symbol|false)} [options.cancelJob]  how a cancel stops a running job
 *   (default: abort its signal). A job that also owns a child process passes its module's cancel,
 *   which kills the process. Answers `true` once the cancel was accepted. Used by `cancel` and by the
 *   cancel of a deleted project's jobs.
 * @param {(err: Error, job: object) => void} [options.onError]  logs a failed job (default: one stderr line)
 * @param {object} [options.canceledFrame]  extra fields on the `canceled` frame
 * @param {boolean} [options.errorCode]  put the error's `code` on the `error` frame (default true; a module
 *   whose frame never carried one passes false)
 * @param {boolean} [options.endClients]  end every attached stream right after the terminal frame
 */
export function createProjectJobRunner({
  label, onBusy = 'refuse', busyError = defaultBusy(label), active = new Map(),
  release = (projectId) => active.delete(projectId), onError = null,
  cancelJob = (job) => { job.controller.abort(); return true; },
  canceledFrame = {}, errorCode = true, endClients = false,
}) {
  if (onBusy !== 'reuse' && onBusy !== 'refuse') throw new Error(`onBusy must be 'reuse' or 'refuse', got ${onBusy}`);
  const jobs = new Map();
  const tag = (jobId) => String(jobId).slice(0, 8);

  /** The job id running for a project, or null (a bare reservation has no job to attach to yet). */
  const activeJobId = (projectId) => {
    const jobId = active.get(projectId);
    const job = jobId ? jobs.get(jobId) : null;
    return job && !job.settled ? jobId : null;
  };

  // The one statement of the second-start policy.
  const busy = (projectId) => {
    if (!active.has(projectId)) return null;
    const jobId = activeJobId(projectId);
    // A bare reservation has no job to hand back, so it is refused under either policy.
    if (onBusy === 'reuse' && jobId) return { jobId, reused: true };
    throw busyError({ projectId, jobId });
  };

  /**
   * Hold a project's slot before its job exists (a prerequisite lookup that
   * must not race a second start). Resolves `{ jobId }`, or the running job
   * under `reuse`; throws under `refuse`. Hand the id to `start` with
   * `reserved: true`, or `unreserve` it when preparation fails.
   */
  const reserve = (projectId, jobId = randomUUID()) => {
    const running = busy(projectId);
    if (running) return running;
    active.set(projectId, jobId);
    return { jobId };
  };
  const unreserve = (projectId, jobId) => {
    if (active.get(projectId) === jobId && !jobs.has(jobId)) release(projectId);
  };

  const settle = async (job, projectId, { frame, beforeFrame, retain, status }, cleanup) => {
    job.status = STATUS_OF_FRAME[frame?.type] || status || job.status;
    job.settled = true;
    if (active.get(projectId) === job.id) release(projectId);
    // A failing cleanup, listener or dead client must not strand the frame or the close.
    for (const [what, step] of [['cleanup', cleanup], ['settle hook', beforeFrame]]) {
      try { await step?.(); } catch (err) { console.error(`❌ ${label} [${tag(job.id)}] ${what} failed: ${err?.message || err}`); }
    }
    try { if (frame) broadcastSse(job, frame); } catch (err) { console.error(`❌ ${label} [${tag(job.id)}] terminal frame failed: ${err?.message || err}`); }
    if (!retain) closeJobAfterDelay(jobs, job.id);
    if (endClients) {
      for (const client of job.clients) {
        try { client.end(); } catch (err) { console.error(`❌ ${label} [${tag(job.id)}] closing a stream failed: ${err?.message || err}`); }
      }
    }
  };

  const failureFrame = (err) => ({
    type: 'error', error: err?.message || String(err), ...(errorCode && err?.code ? { code: err.code } : {}),
  });

  /**
   * Start `work` for a project. Resolves `{ jobId }` (or the busy answer) once
   * the job is registered; `work` begins synchronously and is
   * `({ jobId, signal, broadcast, job }) => result`. A thrown error becomes one
   * `error` frame, an abort (or an error flagged `canceled`) one `canceled`
   * frame. `job` is exposed to `work` so a module can mark `job.committing`
   * (the point of no return: cancel is refused from then on).
   *
   * `jobId` names the job (default a UUID); `reserved` says the caller holds the
   * slot already; `fields` adds module fields to the job record (a function
   * receives the base record); `cleanup` runs on every ending, after the slot is released.
   */
  const start = (projectId, work, { jobId = randomUUID(), reserved = false, fields = null, cleanup = null } = {}) => {
    if (!reserved) {
      const running = busy(projectId);
      if (running) return running;
    }
    const controller = new AbortController();
    const job = { id: jobId, projectId, clients: [], status: 'running', settled: false, committing: false, controller };
    Object.assign(job, typeof fields === 'function' ? fields(job) : fields);
    jobs.set(jobId, job);
    active.set(projectId, jobId);
    const { signal } = controller;
    const broadcast = (frame) => broadcastSse(job, frame);

    // Resolves once the job has settled: `{ value }` from `work`, or `{ error, canceled }` for a
    // thrown error (a module that awaits a shared job reads this instead of the frames).
    job.completion = (async () => {
      let outcome;
      let value;
      let failure = null;
      try {
        value = await work({ jobId, signal, broadcast, job });
        outcome = value?.[TERMINAL] ? value : terminal({ type: 'complete', ...(value && typeof value === 'object' ? value : {}) });
      } catch (err) {
        failure = err;
        if (signal.aborted || err?.canceled) {
          console.log(`🛑 ${label} [${tag(jobId)}] cancelled`);
          outcome = terminal({ type: 'canceled', ...canceledFrame });
        } else {
          try {
            if (onError) onError(err, job);
            else console.error(`❌ ${label} failed [${tag(jobId)}]: ${err?.message || err}`);
          } catch (hookErr) { console.error(`❌ ${label} [${tag(jobId)}] error hook failed: ${hookErr?.message || hookErr}`); }
          outcome = terminal(failureFrame(err));
        }
      }
      try {
        await settle(job, projectId, outcome, cleanup);
      } catch (err) {
        // Never strand the job: an unhandled rejection here would crash the process.
        console.error(`❌ ${label} [${tag(jobId)}] settle failed: ${err?.message || err}`);
      }
      return failure ? { error: failure, canceled: outcome.frame?.type === 'canceled' } : { value };
    })();
    return { jobId };
  };

  /**
   * `false` for an unknown job, `CANCEL_ALREADY_TERMINAL` once it settled (or
   * reached `job.committing`), else `true` with the signal aborted (#19436).
   */
  const cancel = (jobId) => {
    const job = jobs.get(jobId);
    if (!job) return false;
    if (job.settled || job.committing) return CANCEL_ALREADY_TERMINAL;
    return cancelJob(job);
  };

  // A deleted project has nothing to render or save into: stop its running jobs now rather than
  // letting them finish and fail their settling write. A job already committing is left to settle
  // (its write meets the missing project and ends quietly).
  deletedProjectHandlers.add((projectId) => {
    for (const job of jobs.values()) {
      if (job.projectId !== projectId || job.settled || job.committing) continue;
      if (cancelJob(job) === true) console.log(`🛑 ${label} [${tag(job.id)}] project ${String(projectId).slice(0, 8)} deleted, canceling`);
    }
  });
  listenForDeletedProjects();

  const attachClient = (jobId, res) => attachSseClient(jobs, jobId, res);

  return { start, cancel, attachClient, activeJobId, reserve, unreserve, jobs, active };
}
