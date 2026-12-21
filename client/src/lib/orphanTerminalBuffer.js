// A render's terminal socket event can reach the page before the kickoff HTTP response that tells the card its job id (separate channels), so a job that fails at once (auth, provider refusal, missing model) would leave the card on "Rendering…". Listeners `note` an event whose job they do not know yet and `take` it when the kickoff supplies the id.
//
// Global `image-gen:*` / `video-gen:*` events fire for every render in the app, so the buffer is bounded: entries expire after `ttlMs` (checked lazily on read and write, no timers to tear down) and the oldest is dropped past `max`. An event for a job nobody registers just ages out and is never applied to another job.

import { evictOldest } from './boundedMap.js';

export function createOrphanTerminalBuffer({ ttlMs = 15000, max = 50 } = {}) {
  const entries = new Map();

  const live = (entry) => entry && Date.now() - entry.at <= ttlMs;

  return {
    /** Remember `event` for `jobId`; a later note for the same job replaces it and refreshes its age. */
    note(jobId, event) {
      if (!jobId) return;
      entries.delete(jobId);
      entries.set(jobId, { event, at: Date.now() });
      for (const [key, entry] of entries) {
        if (live(entry)) break;
        entries.delete(key);
      }
      evictOldest(entries, max);
    },
    /** The buffered event for `jobId` without consuming it, or `undefined`. */
    peek(jobId) {
      const entry = entries.get(jobId);
      return live(entry) ? entry.event : undefined;
    },
    /** Consume and return the buffered event for `jobId`, or `undefined` when none or expired. */
    take(jobId) {
      const entry = entries.get(jobId);
      entries.delete(jobId);
      return live(entry) ? entry.event : undefined;
    },
    clear() {
      entries.clear();
    },
  };
}
