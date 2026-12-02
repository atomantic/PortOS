import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from './_lib.js';

const ITEMS_PATH = 'review/items.json';
const MIGRATION = '479-dismiss-context-review-items';
const CATEGORIES = new Set(['client-error', 'health-issue', 'warning']);
export const OWNED_OUTPUT_PATHS = [ITEMS_PATH];

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', ITEMS_PATH);
    const raw = await readFile(path, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (raw === null) return { dismissed: 0 };

    const items = JSON.parse(raw);
    const now = new Date().toISOString();
    let dismissed = 0;
    for (const item of items) {
      if (item?.status !== 'pending' || !CATEGORIES.has(item.metadata?.category)) continue;
      item.status = 'dismissed';
      item.updatedAt = now;
      item.metadata.dismissedByMigration = MIGRATION;
      dismissed++;
    }
    if (dismissed) await writeJsonAtomic(path, items);
    return { dismissed };
  },
};
