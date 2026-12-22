/**
 * `rowOwnerCandidates(row, hostedIndex)` — ordered, de-duplicated instance ids that may hold a media
 * row's bytes (`originInstanceId`, peer-hosted index hits for the filename, `suppliedByInstanceId`).
 *
 * `[]` means unknowable.
 */

// filename -> ordered peer ids, built once per hostedIndex object. `listHostedEntries()` returns one
// frozen object per file revision, so the index never needs invalidating; a mutated plain object
// passed directly would see stale results, so callers must treat the index as immutable.
const filenameIndexes = new WeakMap();

function peersByFilename(hostedIndex) {
  let index = filenameIndexes.get(hostedIndex);
  if (index) return index;
  index = new Map();
  for (const [key, entry] of Object.entries(hostedIndex)) {
    const peerId = entry?.peerId;
    if (typeof peerId !== 'string' || !peerId) continue;
    const filename = key.slice(key.indexOf(':') + 1);
    const ids = index.get(filename);
    if (!ids) index.set(filename, [peerId]);
    else if (!ids.includes(peerId)) ids.push(peerId);
  }
  filenameIndexes.set(hostedIndex, index);
  return index;
}

/**
 * Candidate instances that may hold a media row's bytes, most authoritative first.
 * `hostedIndex` is the peer-hosted-media entries map: `{ '<kind>:<filename>': { peerId } }`.
 * Returns a de-duplicated list; empty means the owner is unknowable.
 */
export function rowOwnerCandidates(row, hostedIndex) {
  const out = [];
  const add = (id) => { if (typeof id === 'string' && id && !out.includes(id)) out.push(id); };
  if (!row || typeof row !== 'object') return out;
  add(row.originInstanceId);
  if (typeof row.filename === 'string' && row.filename && hostedIndex && typeof hostedIndex === 'object') {
    for (const id of peersByFilename(hostedIndex).get(row.filename) || []) add(id);
  }
  add(row.suppliedByInstanceId);
  return out;
}
