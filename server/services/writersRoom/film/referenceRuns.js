/**
 * The paid Runway Creative runs behind a film's motion-reference takes: what each one was made from and how it ended.
 *
 * A run is written before its paid call and never replayed, so an interruption is reported instead of billed twice.
 *
 * Storage: `file-primary`, machine-local (`data/film-reference-takes/<workId>.json`). It names a task in this machine's
 * Runway workspace, so it does not federate; the finished clip does, through Media History and the screenplay.
 */
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { atomicWrite, PATHS, readJSONFile } from '../../../lib/fileUtils.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { WORK_ID_RE } from '../_shared.js';

const withWrite = createKeyCachedQueue();
// Runs this process is submitting now. One found mid-submit but absent here was interrupted by a restart.
const submitting = new Set();
export const OPEN_STATUSES = Object.freeze(['uploading', 'submitting', 'running']);

const storePath = (workId) => {
  if (typeof workId !== 'string' || !WORK_ID_RE.test(workId)) throw new ServerError('Invalid work id', { status: 400, code: 'VALIDATION_ERROR' });
  return join(PATHS.data, 'film-reference-takes', `${workId}.json`);
};

function settled(run) {
  if (submitting.has(run.id)) return run;
  if (run.status === 'uploading') return { ...run, status: 'failed', message: 'PortOS stopped before the paid request. Nothing was generated.' };
  if (run.status === 'submitting') return { ...run, status: 'unknown', message: 'PortOS stopped during the paid request. Check your Runway task history before sending it again.' };
  return run;
}

export async function readReferenceRuns(workId) {
  const doc = await readJSONFile(storePath(workId), null, { strict: true, allowArray: false });
  if (doc == null) return [];
  if (!Array.isArray(doc.runs)) throw new ServerError('The Runway takes on this machine are unreadable', { status: 500, code: 'UNREADABLE_STORE' });
  return doc.runs.map(settled);
}

const mutate = (workId, change) => withWrite(workId, async () => {
  const { runs, result } = change(await readReferenceRuns(workId));
  await atomicWrite(storePath(workId), { workId, runs });
  return result;
});

/** Add a run unless `conflict(runs)` returns the error that refuses it; both happen in one write. */
export async function reserveReferenceRun(workId, run, conflict) {
  submitting.add(run.id);
  try {
    return await mutate(workId, (runs) => {
      const problem = conflict(runs);
      if (problem) throw problem;
      return { runs: [...runs, run], result: run };
    });
  } catch (error) {
    submitting.delete(run.id);
    throw error;
  }
}

export const patchReferenceRun = (workId, runId, patch) => mutate(workId, (runs) => {
  const held = runs.find((run) => run.id === runId);
  if (!held) throw new ServerError('That Runway take is not on this machine.', { status: 404, code: 'NOT_FOUND' });
  const next = { ...held, ...patch, updatedAt: new Date().toISOString() };
  return { runs: runs.map((run) => (run.id === runId ? next : run)), result: next };
});

export const releaseReferenceRun = (runId) => submitting.delete(runId);
