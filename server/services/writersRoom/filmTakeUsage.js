/**
 * Film take files per live work for the media usage index (#24707), and what became of each take.
 *
 * A take is a `[[TAKE <file> | …]]` note in a draft body, so this reads the saved
 * bodies through the Writers Room store (PostgreSQL manifests or the file backend)
 * instead of a SQL walk. Every draft counts: the active version's takes as they
 * are, older versions marked `earlier` so switching back never lands on a deleted
 * file. A file an active take already lists is not repeated as an earlier take of
 * the same shot. A credits card's pictures and the work's chosen `posterFile`
 * count as uses too.
 */
import { readFile } from 'node:fs/promises';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { isFilmPosterFile } from '../../lib/writersRoomValidation.js';
import { filmCreditsImages, filmDefaultTake, filmScript } from '../../lib/film/filmScript.js';
import { writersRoomStore } from './store.js';
import { wrDraftPath } from './_shared.js';
import { isDraftTextPending } from './workManifest.js';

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

/** The takes a shot plays or shows: its first still and its first clip that are not rejected. */
export const chosenTakes = (shot) => [filmDefaultTake(shot, { kind: 'still' }), shot.takes.find((take) => take.video && take.review !== 'rejected') ?? null];

/**
 * `[{ shotId, file, earlier, spare?, credits? }]` for one draft's body; every take counts, rejected ones included. `spare`
 * is on a take the shot does not use: `by` is the file it uses of that kind, or null for a rejected take with no other.
 * `credits` is `background` or `artwork` for a picture a credits card names.
 */
function draftTakes(body, earlier) {
  if (!body.toUpperCase().includes(TAKE_NOTE) && !body.includes('[[CREDITS ')) return [];
  const takes = filmScript(body).scenes.flatMap((shot) => {
    const [still, clip] = chosenTakes(shot);
    return shot.takes.map((take) => {
      const by = take.video ? clip : still;
      return { shotId: shot.sceneId, file: take.filename, earlier, ...(take === by ? {} : { spare: { by: by?.filename ?? null } }) };
    });
  });
  // After the takes, so a picture that is also a take keeps the take's role and loses its `spare`.
  return [...takes, ...filmCreditsImages(body).map(({ shotId, file, use }) => ({ shotId, file, earlier, credits: use }))];
}

async function buildWorkTakeUsageRow(work) {
  if (!work || typeof work.id !== 'string') return null;
  const drafts = Array.isArray(work.drafts) ? work.drafts.filter((d) => typeof d?.id === 'string') : [];
  const bodies = await Promise.all(drafts.map((d) => readBody(work.id, d.id)));
  const shots = [];
  const listed = new Map();
  const add = (take) => {
    const dedupe = `${take.shotId}\n${take.file}`;
    const held = listed.get(dedupe);
    // Any saved version that uses the take keeps it, so switching back never lands on a deleted file.
    if (held) { if (!take.spare) delete held.spare; return; }
    listed.set(dedupe, take);
    shots.push(take);
  };
  // Active first so its takes win the dedupe against the same take in an older version.
  drafts.forEach((d, i) => { if (d.id === work.activeDraftVersionId) draftTakes(bodies[i], false).forEach(add); });
  drafts.forEach((d, i) => { if (d.id !== work.activeDraftVersionId) draftTakes(bodies[i], true).forEach(add); });
  // The chosen poster is a use too, so deleting it from the gallery asks first.
  const posterFile = isFilmPosterFile(work.posterFile) ? work.posterFile : null;
  // A synced work whose text has not landed may use files these bodies do not name yet.
  const pending = drafts.filter((d, i) => isDraftTextPending(d, bodies[i]));
  const textPending = pending.some((d) => d.id === work.activeDraftVersionId);
  const earlierTextPending = pending.some((d) => d.id !== work.activeDraftVersionId);
  // Finishing, blocking and soundtrack slots can name a gallery file that no take note does.
  const edits = drafts.flatMap(({ finishing, previz, soundtrack }) => [finishing, previz, soundtrack].filter(Boolean));
  if (!shots.length && !posterFile && !pending.length && !edits.length) return null;
  return {
    id: work.id, title: typeof work.title === 'string' ? work.title : null,
    data: { shots, ...(posterFile ? { posterFile } : {}), ...(edits.length ? { edits } : {}) },
    ...(textPending ? { textPending } : {}),
    ...(earlierTextPending ? { earlierTextPending } : {}),
  };
}

/**
 * `[{ id, title, data: { shots, posterFile?, edits? }, textPending?, earlierTextPending? }]` for each live work with a take note or credits
 * picture in any draft, a chosen poster, or a text that is not on this machine yet: the active one (`textPending`) or an older version's.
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
      const used = chosenTakes(shot);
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
