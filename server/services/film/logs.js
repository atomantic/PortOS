/**
 * One log file per Blender film job under renders/logs/ (the shared writer in
 * ../blenderWorkspace/jobLog.js). The newest 60 are kept, and the log of every
 * job that is still listed: a failure stays in the list through a long batch.
 */
import { join } from 'node:path';
import { openBlenderJobLogFile } from '../blenderWorkspace/jobLog.js';
import { listBlenderJobs } from './jobs.js';
import { blenderRendersDir } from './workspace.js';

const KEPT = 60;

/**
 * Open the log of `jobId`. `file` is its path for the media route; `write`
 * appends one line; `close` resolves once the file is flushed.
 */
export async function openBlenderJobLog(owner, jobId) {
  const log = await openBlenderJobLogFile({
    directory: join(blenderRendersDir(owner), 'logs'), name: `${jobId}.log`, label: `Blender film job ${jobId}`,
    kept: KEPT, keep: new Set(listBlenderJobs(owner).map((job) => `${job.id}.log`)),
  });
  return { file: `logs/${jobId}.log`, ...log };
}

/** Run a job's `work`, then close its `log`. The reason it failed is the last line; a canceled job has none. */
export const finishBlenderJobLog = (log, signal, work) => work().catch((error) => {
  if (!error.canceled && !signal.aborted) log.write(`PortOS: ${error.message}`);
  throw error;
}).finally(() => log.close());
