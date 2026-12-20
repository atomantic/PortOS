/** Run cancellable, project-bound editable-cut exports with temporary downloads. */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { ServerError } from '../../lib/errorHandler.js';
import { assertOtioSourcesCurrent, inspectOtioPlan } from './otioPlan.js';
import { writeOtioPackage } from './otioPackage.js';
import { createProjectJobRunner, terminal } from './projects/projectJobRunner.js';
import { requireProject } from './requireProject.js';

const DOWNLOAD_TTL_MS = 30 * 60 * 1000;
// A failed or cancelled export frees its stream at once; a finished one stays until its download expires.
const runner = createProjectJobRunner({
  label: 'Editable cut export',
  endClients: true,
  busyError: () => new ServerError('An editable cut export is already running for this project.', { status: 409, code: 'OTIO_EXPORT_IN_PROGRESS' }),
  // The message can name a local path; the code says what failed.
  onError: err => console.error(`❌ Editable cut export failed (${err.sourceCode || 'EXPORT_FAILED'})`),
});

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

const exportFailure = err => {
  const message = err.code === 'ENOSPC'
    ? 'The export disk is full. Free space and try again.'
    : ['OTIO_MEDIA_ENCODE_FAILED', 'OTIO_PREFLIGHT_CHANGED'].includes(err.code) ? err.message
      : 'Could not prepare the editable cut. Check that its local media still plays and try again.';
  return Object.assign(new Error(message), { sourceCode: err.code });
};

async function runExport({ job, signal, broadcast }, plan) {
  let dir;
  try {
    signal.throwIfAborted();
    dir = await mkdtemp(join(tmpdir(), 'portos-editable-cut-'));
    const archive = join(dir, 'editable-cut.zip');
    await writeOtioPackage(plan, archive, dir, {
      signal,
      onProgress: progress => broadcast({ type: 'progress', ...progress }),
    });
    await assertOtioSourcesCurrent(plan.files);
    signal.throwIfAborted();
    job.archive = archive;
    job.releaseExpired = () => {
      if (job.expired && !job.downloads) return removeOutput(dir);
    };
    const timer = setTimeout(() => {
      job.expired = true;
      runner.jobs.delete(job.id);
      for (const client of job.clients) client.end();
      void job.releaseExpired();
    }, DOWNLOAD_TTL_MS);
    timer.unref();
    return terminal({ type: 'complete' }, { retain: true });
  } catch (err) {
    if (dir) await removeOutput(dir);
    throw signal.aborted ? err : exportFailure(err);
  }
}

export async function startOtioExport(projectId, inspection) {
  const { jobId: id } = runner.reserve(projectId);
  try {
    const plan = await inspectOtioPlan(await requireProject(projectId));
    if (inspection && plan.inspection !== inspection) {
      throw new ServerError('The cut or its local media changed since preflight. Check it again.', { status: 409, code: 'OTIO_PREFLIGHT_CHANGED' });
    }
    if (plan.report.blocking.length) {
      throw new ServerError(plan.report.blocking.join(' '), { status: 422, code: 'OTIO_PREFLIGHT_BLOCKED' });
    }
    return runner.start(projectId, context => runExport(context, plan), { jobId: id, reserved: true, fields: { downloads: 0 } });
  } catch (err) {
    runner.unreserve(projectId, id);
    throw err;
  }
}

function requireJob(projectId, id) {
  const job = runner.jobs.get(id);
  if (!job || job.projectId !== projectId) throw missing();
  return job;
}

export function attachOtioExport(projectId, id, res) {
  const job = requireJob(projectId, id);
  runner.attachClient(id, res);
  if (job.status !== 'running') res.end();
}

export function cancelOtioExport(projectId, id) {
  // A second cancel while cleanup runs gets the settled answer, as it always has.
  if (requireJob(projectId, id).controller.signal.aborted) return CANCEL_ALREADY_TERMINAL;
  const canceled = runner.cancel(id);
  return canceled === true ? { ok: true } : canceled;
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
