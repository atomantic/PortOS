/**
 * Archive the Brain threads that once mirrored machine cleanup tasks (#25828).
 *
 * Nothing creates them any more (#13476). Only an untouched record qualifies, so
 * a thread the user edited stays open. Archiving is reversible; the fresh
 * `updatedAt` carries it to the user's other machines through brain reconcile.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { supersedingTimestamp } from '../../server/lib/tombstones.js';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const matches = (record) => record?.source === 'cos'
  && !record._deleted
  && record.status === 'open'
  && Boolean(record.createdAt) && record.updatedAt === record.createdAt
  && typeof record.title === 'string' && record.title.startsWith('[Recovery]')
  && record.refs?.length === 1 && record.refs[0]?.kind === 'cos.task'
  && !record.pinned && !record.tags?.length;

export default {
  async up({ rootDir }) {
    const threadsDir = join(rootDir, 'data', 'brain', 'threads');
    const entries = await readdir(threadsDir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    let archived = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(threadsDir, entry.name, 'index.json');
      const record = await readJsonOrNull(path);
      if (!matches(record)) continue;
      const timestamp = supersedingTimestamp(record.updatedAt);
      await writeJsonAtomic(path, { ...record, status: 'archived', closedAt: timestamp, updatedAt: timestamp });
      archived++;
    }
    if (archived) console.log(`🧵 Archived ${archived} finished cleanup thread(s)`);
    return { archived };
  },
};
