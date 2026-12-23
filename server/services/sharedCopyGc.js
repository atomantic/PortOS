/**
 * Removes copies made for an upload or a share that nothing removed: the server stopped, or a posted
 * draft left its browser tab open. A tab can read its copy for hours and outlives a restart, so the
 * sweep waits a day.
 */
import { sweepSharedCopies } from '../lib/sharing/sharedCopies.js';
import { createSweepScheduler } from './sweepScheduler.js';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const { start: startSharedCopyGc, stop: stopSharedCopyGc } = createSweepScheduler({
  id: 'shared-copy-gc',
  intervalMs: 60 * 60 * 1000,
  initialDelayMs: 5 * 60 * 1000,
  handler: async () => {
    const removed = await sweepSharedCopies({ maxAgeMs: MAX_AGE_MS });
    if (removed) console.log(`🧹 Removed ${removed} temporary sharing copies`);
  },
  source: 'sharedCopyGc',
});
