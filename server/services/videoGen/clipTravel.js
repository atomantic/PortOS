/**
 * Measured screen travel of gallery clips by history id (#25030).
 *
 * Storage: none durable. A clip file never changes after delivery, so a
 * measure is kept in a bounded in-process memo; it is regenerable and is
 * measured again after a restart. Music Video copies it onto the take it files
 * (`musicVideoSceneVideoHook.js`); Film takes are screenplay notes, so the Film
 * take hook warms the memo and the shot panel asks for it here.
 */

import { existsSync } from 'node:fs';
import { PATHS } from '../../lib/fileUtils.js';
import { safeUnder } from '../../lib/ffmpeg.js';
import { createConcurrencyGate } from '../../lib/concurrencyGate.js';
import { measureClipTravel } from '../../lib/video/clipTravel.js';
import { getHistoryItem } from './history.js';

const MEMO_LIMIT = 500;
// Each measure decodes a whole clip; two at once keeps a batch of filed takes off a render's CPU.
const gate = createConcurrencyGate(2);
const memo = new Map();
const inFlight = new Map();

function remember(id, travel) {
  memo.delete(id);
  memo.set(id, travel);
  if (memo.size > MEMO_LIMIT) memo.delete(memo.keys().next().value);
}

async function measure(id) {
  const item = await getHistoryItem(id);
  const path = typeof item?.filename === 'string' ? safeUnder(PATHS.videos, item.filename) : null;
  // A row whose file has not arrived (a peer's clip still syncing) is measured once it has.
  if (!path || !existsSync(path)) return null;
  const travel = await gate.run(() => measureClipTravel(path));
  remember(id, travel);
  return travel;
}

/** The clip's measured travel (`lib/video/clipTravel.js`), or null when it cannot be measured. Never throws. */
export function clipTravelOf(id) {
  if (memo.has(id)) return Promise.resolve(memo.get(id));
  if (!inFlight.has(id)) {
    inFlight.set(id, measure(id).catch((err) => {
      console.log(`⏭️ clip travel ${String(id).slice(0, 8)} not measured: ${err.message}`);
      return null;
    }).finally(() => inFlight.delete(id)));
  }
  return inFlight.get(id);
}

/** `{ [id]: travel | null }` for several clips. */
export async function clipTravelByIds(ids) {
  const unique = [...new Set(ids)];
  const results = await Promise.all(unique.map((id) => clipTravelOf(id)));
  return Object.fromEntries(unique.map((id, i) => [id, results[i]]));
}

// Test-only reset.
export const __testing = { reset: () => { memo.clear(); inFlight.clear(); } };
