/**
 * Stamps a merged record 1 ms after its sender when the merge kept fields the sender omitted, so the sender takes them back later.
 *
 * Under the sender's own `updatedAt` the two machines hold different content at
 * one timestamp. A tie keeps the local copy, so an older sender never receives
 * the kept fields after it updates, and its next edit then reads as clearing
 * them. The stamp derives from the push alone, so receivers holding the same
 * record agree.
 *
 * Call it only after the remote has won: the winner is decided on the sender's
 * real clock.
 */

import { isDeepStrictEqual } from 'node:util';
import { parseTsMs } from '../lwwTimestamp.js';
import { sanitizeRecordForWire, stripMusicVideoLocalRenderPins } from '../syncWire.js';

// What another machine can see of a record. Restoring a machine-local field is
// not a difference. The JSON round trip drops `undefined`-valued keys.
function travellingContent(kind, record) {
  const wire = sanitizeRecordForWire(kind, record);
  const shared = kind === 'musicVideoProject' ? stripMusicVideoLocalRenderPins(wire) : wire;
  return JSON.parse(JSON.stringify(shared));
}

/**
 * `restored` with its LWW clock moved 1 ms past `received` (the sender's record
 * before anything was put back). Returns `restored` unchanged when it is a
 * tombstone or nothing that travels differs.
 */
export function stampRestoredRecord(kind, restored, received, clock = 'updatedAt') {
  if (restored === received || restored.deleted === true) return restored;
  const sentAt = parseTsMs(received[clock]);
  if (sentAt === null || isDeepStrictEqual(travellingContent(kind, restored), travellingContent(kind, received))) return restored;
  return { ...restored, [clock]: new Date(sentAt + 1).toISOString() };
}
