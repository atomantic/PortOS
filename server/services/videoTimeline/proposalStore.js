/**
 * Keeps the AI edit proposals waiting for review, apart from the Video Timeline projects they were made from.
 *
 * Storage: `ephemeral-file` — `data/video-timeline-proposals/<project id>.json`, one bounded list per project,
 * machine-local and never federated. Losing it costs one more request to the model: an accepted proposal is an
 * ordinary save of the project itself. Nothing in `video-projects.json` points here, so peers and older builds read
 * the project exactly as before.
 */

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, ensureDir, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { createKeyedFileWriteQueue } from '../../lib/fileWriteQueue.js';

/** Proposals kept for one project, newest first. The oldest makes room. */
export const MAX_KEPT_PROPOSALS = 5;

const DIR = join(PATHS.data, 'video-timeline-proposals');
// The encoded id holds no separator, so it always names one file in this directory.
const fileFor = (projectId) => join(DIR, `${encodeURIComponent(projectId)}.json`);
const queueWrite = createKeyedFileWriteQueue();

export const readTimelineProposals = (projectId) => readJSONFile(fileFor(projectId), [], { strict: true });

/**
 * One turn of a project's queue: `work(proposals)` returns `{ proposals, result }`, or only `{ result }` to save
 * nothing. A throw saves nothing. Never await this from inside a project save: accepting a proposal saves the project.
 */
export const changeTimelineProposals = (projectId, work) => queueWrite(projectId, async () => {
  const { proposals, result } = await work(await readTimelineProposals(projectId));
  if (proposals) {
    await ensureDir(DIR);
    await atomicWrite(fileFor(projectId), proposals.slice(0, MAX_KEPT_PROPOSALS));
  }
  return result;
});

export const removeTimelineProposals = (projectId) => queueWrite(projectId, () => rm(fileFor(projectId), { force: true }));
