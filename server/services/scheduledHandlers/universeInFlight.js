/**
 * Which universe entries were just sent for a render or description, so the next
 * pick skips them while that work is still running.
 *
 * Storage: `ephemeral-file` (`data/cos/quota-burn-inflight.json`, `key -> epochMs`):
 * machine-local, never federated, safe to delete. The file keeps its historical name
 * so an upgrade mid-render does not queue the same entry twice.
 */

import { join } from 'path';
import { atomicWrite, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';

const inFlightFile = () => join(PATHS.cos, 'quota-burn-inflight.json');
const inFlightWriteQueue = createFileWriteQueue();

/**
 * How long an enqueued render keeps its entry out of the next pick: renders take minutes
 * and `imageRefs` fills only on completion, but a silently failed one is retried the same day.
 */
const IN_FLIGHT_TTL_MS = 6 * 60 * 60 * 1000;

/** Keys enqueued within the TTL, as a Set. Expired keys are simply not returned. */
export async function getUniverseEntriesInFlight({ now = Date.now() } = {}) {
  const loaded = await readJSONFile(inFlightFile(), null, { strict: true });
  const entries = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
  return new Set(Object.entries(entries)
    .filter(([, at]) => Number.isFinite(Number(at)) && now - Number(at) < IN_FLIGHT_TTL_MS)
    .map(([key]) => key));
}

/** Stamp keys as just-enqueued, dropping any that have aged out of the TTL. */
export async function recordUniverseEntriesInFlight(keys, { now = Date.now() } = {}) {
  if (!keys?.length) return;
  return inFlightWriteQueue(async () => {
    const loaded = await readJSONFile(inFlightFile(), null, { strict: true });
    const entries = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
    const next = Object.fromEntries(Object.entries(entries)
      .filter(([, at]) => Number.isFinite(Number(at)) && now - Number(at) < IN_FLIGHT_TTL_MS));
    for (const key of keys) next[key] = now;
    await atomicWrite(inFlightFile(), next);
    return next;
  });
}
