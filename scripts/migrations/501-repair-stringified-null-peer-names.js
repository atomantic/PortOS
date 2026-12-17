/**
 * Repair peers stored with the literal name "null"/"undefined" (#23731): reset
 * to the peer's host, else its address. Repairs data in place; writes no seed.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const STRINGIFIED_ABSENT = new Set(['null', 'undefined']);

function repairedName(peer) {
  for (const candidate of [peer.host, peer.address]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'instances.json');
    const data = await readJsonOrNull(path);
    if (!data || !Array.isArray(data.peers)) return { updated: 0, reason: 'no-peers' };
    let updated = 0;
    const peers = data.peers.map(peer => {
      if (!peer || typeof peer !== 'object' || typeof peer.name !== 'string') return peer;
      if (!STRINGIFIED_ABSENT.has(peer.name.trim().toLowerCase())) return peer;
      const name = repairedName(peer);
      if (!name) return peer;
      updated++;
      return { ...peer, name };
    });
    if (updated) await writeJsonAtomic(path, { ...data, peers });
    return { updated };
  },
};
