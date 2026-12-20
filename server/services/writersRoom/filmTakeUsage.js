/**
 * The gallery files each live work's Film shots use as takes (#24707), for the
 * media usage index. A take is a `[[TAKE <file> | …]]` note inside a draft body,
 * so this reads the saved bodies through the Writers Room store (PostgreSQL
 * manifests or the file backend) instead of a SQL walk. Every draft counts: the
 * active version's takes as they are, older versions marked `earlier` so
 * switching back to one never lands on a deleted file. A file an active take
 * already lists is not repeated as an earlier take of the same shot.
 */
import { readFile } from 'fs/promises';
import { filmScript } from '../../lib/film/filmScript.js';
import { writersRoomStore } from './store.js';
import { wrDraftPath } from './_shared.js';

const TAKE_NOTE = '[[TAKE';

/** A draft body's saved text, or '' when the file is missing or the draft id is unusable. */
async function readBody(workId, draftId) {
  try {
    return await readFile(wrDraftPath(workId, draftId), 'utf-8');
  } catch (err) {
    if (err.code !== 'ENOENT' && err.status !== 400) throw err;
    return '';
  }
}

/** `[{ shotId, file, earlier }]` for one draft's body; every take counts, rejected ones included. */
function draftTakes(body, earlier) {
  if (!body.toUpperCase().includes(TAKE_NOTE)) return [];
  return filmScript(body).scenes.flatMap((shot) => shot.takes.map((take) => ({ shotId: shot.sceneId, file: take.filename, earlier })));
}

/** `[{ id, title, data: { shots } }]` for each live work with at least one take note in any draft. */
export async function listFilmTakeUsageRows() {
  const rows = [];
  for (const work of await writersRoomStore().listWorks()) {
    if (!work || typeof work.id !== 'string') continue;
    const drafts = Array.isArray(work.drafts) ? work.drafts.filter((d) => typeof d?.id === 'string') : [];
    const bodies = await Promise.all(drafts.map((d) => readBody(work.id, d.id)));
    const shots = [];
    const listed = new Set();
    const add = (take) => {
      const dedupe = `${take.shotId}\n${take.file}`;
      if (listed.has(dedupe)) return;
      listed.add(dedupe);
      shots.push(take);
    };
    // Active first so its takes win the dedupe against the same take in an older version.
    drafts.forEach((d, i) => { if (d.id === work.activeDraftVersionId) draftTakes(bodies[i], false).forEach(add); });
    drafts.forEach((d, i) => { if (d.id !== work.activeDraftVersionId) draftTakes(bodies[i], true).forEach(add); });
    if (shots.length) rows.push({ id: work.id, title: typeof work.title === 'string' ? work.title : null, data: { shots } });
  }
  return rows;
}
