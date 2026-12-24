/**
 * Film take files per live work for the media usage index (#24707), and what became of each take.
 *
 * A take is a `[[TAKE <file> | …]]` note in a draft body, so this reads the saved
 * bodies through the Writers Room store (PostgreSQL manifests or the file backend)
 * instead of a SQL walk. Every draft counts: the active version's takes as they
 * are, older versions marked `earlier` so switching back never lands on a deleted
 * file. A file an active take already lists is not repeated as an earlier take of
 * the same shot. The work's chosen `posterFile` counts as a use too.
 */
import { readFile } from 'node:fs/promises';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { isFilmPosterFile } from '../../lib/writersRoomValidation.js';
import { filmDefaultTake, filmScript } from '../../lib/film/filmScript.js';
import { writersRoomStore } from './store.js';
import { wrDraftPath } from './_shared.js';
import { isActiveTextPending } from './workManifest.js';

const TAKE_NOTE = '[[TAKE';
const WORK_CONCURRENCY = 8;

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

async function buildWorkTakeUsageRow(work) {
  if (!work || typeof work.id !== 'string') return null;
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
  // The chosen poster is a use too, so deleting it from the gallery asks first.
  const posterFile = isFilmPosterFile(work.posterFile) ? work.posterFile : null;
  // A synced work whose text has not landed may use files these bodies do not name yet.
  const activeAt = drafts.findIndex((d) => d.id === work.activeDraftVersionId);
  const textPending = activeAt >= 0 && isActiveTextPending(work, bodies[activeAt]);
  if (!shots.length && !posterFile && !textPending) return null;
  return {
    id: work.id, title: typeof work.title === 'string' ? work.title : null,
    data: { shots, ...(posterFile ? { posterFile } : {}) },
    ...(textPending ? { textPending } : {}),
  };
}

/**
 * `[{ id, title, data: { shots, posterFile? }, textPending? }]` for each live work with a take note in any draft, a chosen
 * poster, or an active text that is not on this machine yet (`textPending`).
 */
export async function listFilmTakeUsageRows() {
  const works = await writersRoomStore().listWorks();
  const rows = await mapWithConcurrency(works, WORK_CONCURRENCY, buildWorkTakeUsageRow);
  return rows.filter(Boolean);
}

/**
 * `[{ id, name, takes }]` for each live work with takes in its active version, each take in the shape the Music Video
 * projections use: `{ sceneId, kind, assetId, status, reasons, selected }`. A clip's `assetId` is its history id, the
 * file's stem; `selected` is the still or clip its shot uses. A TAKE note has no date.
 */
export async function listFilmTakeOutcomes() {
  const works = await writersRoomStore().listWorks();
  const rows = await mapWithConcurrency(works, WORK_CONCURRENCY, async ({ id, title, activeDraftVersionId }) => {
    const body = activeDraftVersionId ? await readBody(id, activeDraftVersionId) : '';
    if (!body.toUpperCase().includes(TAKE_NOTE)) return null;
    const takes = filmScript(body).scenes.flatMap((shot) => {
      const used = [filmDefaultTake(shot, { kind: 'still' }), shot.takes.find((take) => take.video && take.review !== 'rejected')];
      return shot.takes.map((take) => ({
        sceneId: shot.sceneId, kind: take.video ? 'video' : 'image',
        assetId: take.video ? take.filename.replace(/\.[^.]+$/, '') : take.filename,
        status: take.review === 'rejected' ? 'rejected' : 'candidate', reasons: take.reasons, selected: used.includes(take),
      }));
    });
    return takes.length ? { id, name: title ?? null, takes } : null;
  });
  return rows.filter(Boolean);
}
