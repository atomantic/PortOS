/**
 * Which universe entries were just sent for a render or description, so the next
 * pick skips them while that work is still running.
 *
 * Storage: `ephemeral-file` (`data/cos/quota-burn-inflight.json`, `key -> epochMs`):
 * machine-local, never federated, safe to delete. The file keeps its historical name
 * so an upgrade mid-render does not queue the same entry twice.
 */

import { join } from 'node:path';
import { atomicWrite, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';

const inFlightFile = () => join(PATHS.cos, 'quota-burn-inflight.json');
const inFlightWriteQueue = createFileWriteQueue();

/**
 * How long a started entry stays out of the next pick: renders take minutes and `imageRefs`
 * fills only on completion, but a silently failed one is retried the same day.
 */
export const IN_FLIGHT_TTL_HOURS = 6;
const IN_FLIGHT_TTL_MS = IN_FLIGHT_TTL_HOURS * 60 * 60 * 1000;

/** The stored `key -> epochMs` map without the keys that have aged out of the TTL. */
async function readInFlight(now) {
  const loaded = await readJSONFile(inFlightFile(), null, { strict: true });
  const entries = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
  return Object.fromEntries(Object.entries(entries)
    .filter(([, at]) => Number.isFinite(Number(at)) && now - Number(at) < IN_FLIGHT_TTL_MS));
}

/**
 * Pick entries and stamp them as started in one queued turn, so a Run that begins while
 * another is still working cannot pick the same entries. `pick` gets the Set of keys in
 * flight and returns `{ keys }` plus whatever the caller needs back.
 */
export async function claimUniverseEntries(pick, { now = Date.now() } = {}) {
  return inFlightWriteQueue(async () => {
    const entries = await readInFlight(now);
    const claim = await pick(new Set(Object.keys(entries)));
    if (claim.keys.length) {
      for (const key of claim.keys) entries[key] = now;
      await atomicWrite(inFlightFile(), entries);
    }
    return claim;
  });
}

/** Offer claimed entries again right away: nothing was started for them. */
export async function releaseUniverseEntries(keys, { now = Date.now() } = {}) {
  return inFlightWriteQueue(async () => {
    const entries = await readInFlight(now);
    for (const key of keys) delete entries[key];
    await atomicWrite(inFlightFile(), entries);
  });
}
