/**
 * Merge the memories that an import of the same ChatGPT export on two machines left twice (#26541).
 *
 * Only live `chatgpt-import` memories of one conversation are touched. The survivor is written under the id that
 * follows from the conversation before the others are tombstoned, so a stopped run is finished by the next one.
 * Both changes reach the other machines through brain reconcile. Thread, tribe, catalog and memory-copy references
 * live partly in the database, which is not up yet: the server moves them at start (conversationDuplicates.js).
 */
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { planConversationMerges } from '../../server/lib/brain/conversationCopies.js';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

export const OWNED_OUTPUT_PATHS = ['brain/memories'];

export default {
  async up({ rootDir }) {
    const dir = join(rootDir, 'data', 'brain', 'memories');
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const pathOf = (id) => join(dir, id, 'index.json');
    const records = {};
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const record = await readJsonOrNull(pathOf(entry.name));
      if (record) records[entry.name] = record;
    }
    const plans = planConversationMerges(records);
    for (const { id, record, losers } of plans) {
      await mkdir(join(dir, id), { recursive: true });
      await writeJsonAtomic(pathOf(id), record);
      for (const { id: loserId, tombstone } of losers) {
        await writeJsonAtomic(pathOf(loserId), { _deleted: true, ...tombstone, deletedAt: tombstone.updatedAt });
      }
    }
    if (plans.length) console.log(`🧠 Merged the copies of ${plans.length} imported conversation(s)`);
    return { merged: plans.length };
  },
};
