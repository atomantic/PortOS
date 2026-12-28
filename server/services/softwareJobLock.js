/** Reserve a software component and the shared Homebrew mutation lane while reporting restart-blocking activity. */

import { ServerError } from '../lib/errorHandler.js';
import { admittedRenderMap } from './renderActivity.js';

const jobs = admittedRenderMap('software', { noun: 'software job', link: () => '/settings/software' });
let homebrewJob = null;

function busy(job) {
  return new ServerError(`${job.label} is already running. Try again when it finishes.`, {
    status: 409,
    code: 'SOFTWARE_JOB_BUSY',
    context: { job },
  });
}

export function isSoftwareJobRunning(id) {
  return jobs.has(id);
}

export function assertSoftwareJobAvailable(id, { usesHomebrew = false } = {}) {
  const existing = jobs.get(id) ?? (usesHomebrew ? homebrewJob : null);
  if (existing) throw busy(existing);
}

export function acquireSoftwareJob(id, { label, usesHomebrew = false }) {
  assertSoftwareJobAvailable(id, { usesHomebrew });
  const job = Object.freeze({ id, label, startedAt: new Date().toISOString() });
  jobs.set(id, job);
  if (usesHomebrew) homebrewJob = job;
  return {
    // yt-dlp cannot know its package manager until after it owns the component.
    acquireHomebrew() {
      if (jobs.get(id) !== job) throw new Error('Software job already released');
      if (homebrewJob && homebrewJob !== job) throw busy(homebrewJob);
      homebrewJob = job;
    },
    release() {
      if (jobs.get(id) !== job) return;
      if (homebrewJob === job) homebrewJob = null;
      jobs.delete(id);
    },
  };
}
