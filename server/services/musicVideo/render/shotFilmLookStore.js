/** Store video-wide film looks for cached Music Video renders. */

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { safeJSONParse, atomicWrite } from '../../../lib/fileUtils.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { hash } from './shotSegmentPlan.js';

// ── Film looks kept side by side ────────────────────────────────────────────
// Every video-wide look rendered over the current takes stays cached until it
// is deleted, so switching back to one only stitches. `looks.json` remembers
// each look's settings (its files are found again from the plan).
const LOOKS_FILE = 'looks.json';
export const filmLookId = (look) => hash({ look });
const lookWrites = createKeyCachedQueue();

export async function readFilmLooks(dir) {
  const raw = await readFile(join(dir, LOOKS_FILE), 'utf8').catch(() => null);
  const parsed = raw ? safeJSONParse(raw, null, { allowArray: false }) : null;
  return parsed?.looks && typeof parsed.looks === 'object' ? parsed.looks : {};
}

// One read-modify-write at a time per project: shots finish in parallel.
export function updateFilmLooks(dir, change) {
  return lookWrites(dir, async () => {
    const looks = await readFilmLooks(dir);
    if (change(looks) === false) return;
    await mkdir(dir, { recursive: true });
    await atomicWrite(join(dir, LOOKS_FILE), { looks });
  }).catch((err) => console.warn(`⚠️ Music-video film look list not saved: ${err.message}`));
}

export const rememberFilmLook = (dir, look) => updateFilmLooks(dir, (looks) => {
  const id = filmLookId(look);
  if (looks[id]) return false;
  looks[id] = { look, savedAt: new Date().toISOString() };
  return true;
});
