/** Run cancellable, project-bound editable-cut exports with temporary downloads. */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { ServerError } from '../../lib/errorHandler.js';
import { attachSseClient, broadcastSse, closeJobAfterDelay } from '../../lib/sseUtils.js';
import { assertOtioSourcesCurrent, inspectOtioPlan } from './otioPlan.js';
import { writeOtioPackage } from './otioPackage.js';
import { requireProject } from './requireProject.js';

const DOWNLOAD_TTL_MS = 30 * 60 * 1000;
const jobs = new Map();
const activeByProject = new Map();

const missing = () => new ServerError('Editable cut export not found or expired.', { status: 404, code: 'NOT_FOUND' });

export async function preflightOtio(projectId) {
  const { report, inspection } = await inspectOtioPlan(await requireProject(projectId));
  return { ...report, inspection };
}

function removeOutput(dir) {
  return rm(dir, { recursive: true, force: true }).catch(() => {
    console.error('❌ Could not remove temporary editable cut export');
  });
}

async function runExport(job, plan) {
  const { abort: { signal }, projectId, id } = job;
  let dir;
  try {
    signal.throwIfAborted();
    dir = await mkdtemp(join(tmpdir(), 'portos-editable-cut-'));
    const archive = join(dir, 'editable-cut.zip');
    await writeOtioPackage(plan, archive, dir, {
      signal,
      onProgress: progress => broadcastSse(job, { type: 'progress', ...progress }),
    });
    await assertOtioSourcesCurrent(plan.files);
    signal.throwIfAborted();
    job.archive = archive;
    job.status = 'complete';
    job.releaseExpired = () => {
      if (job.expired && !job.downloads) return removeOutput(dir);
    };
    const timer = setTimeout(() => {
      job.expired = true;
      jobs.delete(id);
      for (const client of job.clients) client.end();
      void job.releaseExpired();
    }, DOWNLOAD_TTL_MS);
    timer.unref();
    broadcastSse(job, { type: 'complete' });
  } catch (err) {
    if (dir) await removeOutput(dir);
    job.status = signal.aborted ? 'canceled' : 'error';
    if (!signal.aborted) console.error(`❌ Editable cut export failed (${err.code || 'EXPORT_FAILED'})`);
    const error = err.code === 'ENOSPC'
      ? 'The export disk is full. Free space and try again.'
      : ['OTIO_MEDIA_ENCODE_FAILED', 'OTIO_PREFLIGHT_CHANGED'].includes(err.code) ? err.message
        : 'Could not prepare the editable cut. Check that its local media still plays and try again.';
    broadcastSse(job, signal.aborted ? { type: 'canceled' } : { type: 'error', error });
    closeJobAfterDelay(jobs, id);
  } finally {
    for (const client of job.clients) client.end();
    activeByProject.delete(projectId);
  }
}

export async function startOtioExport(projectId, inspection) {
  if (activeByProject.has(projectId)) {
    throw new ServerError('An editable cut export is already running for this project.', { status: 409, code: 'OTIO_EXPORT_IN_PROGRESS' });
  }
  const id = randomUUID();
  activeByProject.set(projectId, id);
  try {
    const plan = await inspectOtioPlan(await requireProject(projectId));
    if (inspection && plan.inspection !== inspection) {
      throw new ServerError('The cut or its local media changed since preflight. Check it again.', { status: 409, code: 'OTIO_PREFLIGHT_CHANGED' });
    }
    if (plan.report.blocking.length) {
      throw new ServerError(plan.report.blocking.join(' '), { status: 422, code: 'OTIO_PREFLIGHT_BLOCKED' });
    }
    const job = { id, projectId, status: 'running', abort: new AbortController(), clients: [], downloads: 0 };
    jobs.set(id, job);
    void runExport(job, plan);
    return { jobId: id };
  } catch (err) {
    activeByProject.delete(projectId);
    throw err;
  }
}

function requireJob(projectId, id) {
  const job = jobs.get(id);
  if (!job || job.projectId !== projectId) throw missing();
  return job;
}

export function attachOtioExport(projectId, id, res) {
  const job = requireJob(projectId, id);
  attachSseClient(jobs, id, res);
  if (job.status !== 'running') res.end();
}

export function cancelOtioExport(projectId, id) {
  const job = requireJob(projectId, id);
  if (job.status !== 'running' || job.abort.signal.aborted) return CANCEL_ALREADY_TERMINAL;
  job.abort.abort();
  return { ok: true };
}

export function acquireOtioDownload(projectId, id) {
  const job = requireJob(projectId, id);
  if (job.status !== 'complete') throw new ServerError('The editable cut is not ready to download.', { status: 409, code: 'OTIO_NOT_READY' });
  job.downloads += 1;
  return { path: job.archive, release: () => {
    job.downloads -= 1;
    void job.releaseExpired();
  } };
}
