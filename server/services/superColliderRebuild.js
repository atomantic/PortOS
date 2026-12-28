/**
 * Rebuild of an out-of-date SuperCollider image as a background software job,
 * for the Review alert and Settings › Software. The build and its probe are
 * `setupSuperColliderRuntime`, the same setup Music Designer streams.
 */

import { isBuildStepLine } from '../lib/superColliderRuntime.js';
import { createSoftwareJobRunner, markSoftwareChanged } from '../lib/softwareJobLog.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';
import { emitToOperatorsOn } from './socketIo.js';
import { recordSoftwareMaintenance } from './softwareHistory.js';
import { acquireSoftwareJob } from './softwareJobLock.js';
import { setupSuperColliderRuntime } from './superColliderRuntime.js';

export const superColliderJobs = createSoftwareJobRunner({
  reserve: () => acquireSoftwareJob('supercollider', { label: 'A SuperCollider rebuild' }),
  recordMaintenance: (entry) => recordSoftwareMaintenance(entry),
});

/** Re-check the Review alert and the Software page after a setup run, whichever surface ran it. */
export function announceSuperColliderChange(io) {
  markSoftwareChanged();
  runtimeUpdateEvents.emit('changed');
  emitToOperatorsOn(io, 'software:changed', { reason: 'supercollider' });
}

async function rebuild(onProgress) {
  onProgress({ event: 'progress', message: 'Rebuilding the SuperCollider runtime. This can take 10–30 minutes.' });
  const result = await setupSuperColliderRuntime({
    onLine: (line) => { if (isBuildStepLine(line)) onProgress({ event: 'progress', message: line }); },
  });
  return result.outcome === 'ready'
    ? { success: true, version: result.status.runtime.version }
    : { success: false, error: result.error || result.status?.message };
}

/** Accept a rebuild job; progress and the outcome stream on `software:supercollider`. */
export function startSuperColliderRebuild({ io }) {
  const job = superColliderJobs.start({
    kind: 'supercollider-rebuild',
    current: 'SuperCollider',
    work: rebuild,
    completeMessage: ({ version }) => `SuperCollider runtime ${version} is ready.`,
    failureMessage: 'SuperCollider rebuild failed',
    record: (result) => ({ area: 'software', component: 'supercollider', after: result?.version || null }),
    emit: (frame) => emitToOperatorsOn(io, 'software:supercollider', frame),
    onSettled: () => announceSuperColliderChange(io),
  });
  emitToOperatorsOn(io, 'software:changed', { reason: 'supercollider' });
  return job;
}
