/** Reclaim expired continuity audit samples with no persisted report or queued or running owner. */

import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { backupSnapshotCutPending } from '../../lib/backupSnapshotBoundary.js';
import { DAY, MINUTE, unlinkGuarded } from '../../lib/fileUtils.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { isPersistBlocked } from '../mediaJobQueue/persistence.js';
import { queue, recoveryState, runningJobs } from '../mediaJobQueue/state.js';
import { createSweepScheduler } from '../sweepScheduler.js';
import { reportFrameDirectory, withContinuityFrameMutation } from './reportFrames.js';
import { listContinuityReportFrames } from './reports.js';

// extractEvaluationFrames writes -f1 through -f5 for the current clip and
// -previous-f1 through -previous-f2 for a sampled previous clip.
const AUDIT_SAMPLE = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})-(?:f[1-5]|previous-f[12])\.jpg$/;
const isMissing = error => error?.code === 'ENOENT';
const queueIsTrusted = () => recoveryState.inventoryReady && !isPersistBlocked();

function ownsFrame(job, jobId, filename) {
  return (job.kind === 'continuity-audit' && job.id === jobId)
    || job.params?.continuityAudit?.previousFrame?.filename === filename;
}

export async function sweepContinuityReportFrames({ now = Date.now() } = {}) {
  if (!queueIsTrusted() || backupSnapshotCutPending()) return 0;
  return withContinuityFrameMutation(async () => {
    const dir = reportFrameDirectory();
    const info = await lstat(dir).catch(error => isMissing(error) ? null : Promise.reject(error));
    if (!info?.isDirectory()) return 0;
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => isMissing(error) ? [] : Promise.reject(error));
    const candidates = entries.filter(entry => entry.isFile() && AUDIT_SAMPLE.test(entry.name));
    if (!candidates.length) return 0;

    // Snapshot live jobs before reading reports. A job that settles during the
    // report query can disappear from the queue before becoming visible to SQL.
    const jobsAtStart = [...queue, ...runningJobs()];
    const referenced = await listContinuityReportFrames();
    let deleted = 0;
    for (const { name } of candidates) {
      if (referenced.has(name)) continue;
      const [, jobId] = AUDIT_SAMPLE.exec(name);
      if (jobsAtStart.some(job => ownsFrame(job, jobId, name))) continue;
      const path = join(dir, name);
      const stat = await lstat(path).catch(error => isMissing(error) ? null : Promise.reject(error));
      if (!stat?.isFile() || now - stat.mtimeMs < DAY) continue;
      if (!queueIsTrusted()) return deleted;
      if ([...queue, ...runningJobs()].some(job => ownsFrame(job, jobId, name))) continue;
      const removed = await unlinkGuarded(path).then(() => true, error => {
        if (isMissing(error)) return false;
        throw error;
      });
      if (removed) deleted += 1;
    }
    return deleted;
  });
}

async function runSweep() {
  if (isFileBackend()) return;
  const deleted = await sweepContinuityReportFrames();
  if (deleted) console.log(`🧹 Continuity audit GC: removed ${deleted} orphan sample(s)`);
}

export const { start: startContinuityReportFrameGc } = createSweepScheduler({
  id: 'continuity-report-frame-gc',
  intervalMs: DAY,
  initialDelayMs: 5 * MINUTE,
  handler: runSweep,
  source: 'continuityReportFrameGc',
});
