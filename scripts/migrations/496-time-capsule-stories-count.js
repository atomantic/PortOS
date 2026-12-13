/** Recompute `summary.storiesCount` of stored Time Capsule snapshots; early ones always recorded 0. */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

export const OWNED_OUTPUT_PATHS = ['digital-twin/snapshots'];

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

function countStories(stories) {
  if (Array.isArray(stories)) return stories.length;
  return Array.isArray(stories?.stories) ? stories.stories.length : 0;
}

export default {
  async up({ rootDir }) {
    const dir = join(rootDir, 'data', 'digital-twin', 'snapshots');
    const names = await readdir(dir).catch(() => []);
    const counts = new Map();
    let updated = 0;
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'index.json') continue;
      const path = join(dir, name);
      const snap = await readJsonOrNull(path);
      if (!isObject(snap) || !isObject(snap.data) || !('autobiography/stories.json' in snap.data)) continue;
      const count = countStories(snap.data['autobiography/stories.json']);
      if (snap.id) counts.set(snap.id, count);
      if (!isObject(snap.summary) || snap.summary.storiesCount === count) continue;
      await writeJsonAtomic(path, { ...snap, summary: { ...snap.summary, storiesCount: count } }, { mode: 0o600 });
      updated++;
    }
    const indexPath = join(dir, 'index.json');
    const index = await readJsonOrNull(indexPath);
    if (isObject(index) && Array.isArray(index.snapshots)) {
      let changed = false;
      const snapshots = index.snapshots.map((entry) => {
        if (!isObject(entry) || !isObject(entry.summary) || !counts.has(entry.id) || entry.summary.storiesCount === counts.get(entry.id)) return entry;
        changed = true;
        return { ...entry, summary: { ...entry.summary, storiesCount: counts.get(entry.id) } };
      });
      if (changed) await writeJsonAtomic(indexPath, { ...index, snapshots }, { mode: 0o600 });
    }
    return { updated };
  },
};
