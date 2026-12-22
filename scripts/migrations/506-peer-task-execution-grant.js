/**
 * Keep existing full-mirror pairs sharing Chief of Staff work (#25249): full mirror
 * used to run the peer's tasks here by itself, and now needs `runsPeerTasks`.
 *
 * Only an absent field is filled. A later adoption through the reciprocal callback
 * stores an explicit false, so a second run cannot grant it.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'instances.json');
    const data = await readJsonOrNull(path);
    if (!data || !Array.isArray(data.peers)) return { updated: 0, reason: 'no-peers' };
    let updated = 0;
    const peers = data.peers.map(peer => {
      if (peer?.fullSync !== true || Object.hasOwn(peer, 'runsPeerTasks')) return peer;
      updated++;
      return { ...peer, runsPeerTasks: true };
    });
    if (updated) await writeJsonAtomic(path, { ...data, peers });
    return { updated };
  },
};
