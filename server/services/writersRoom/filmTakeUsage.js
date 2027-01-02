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
import { createRevisionCache, fileRevision } from '../../lib/fileRevisionCache.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { isFilmPosterFile } from '../../lib/writersRoomValidation.js';
import { filmDefaultTake, filmSceneCreditsImages, filmScript } from '../../lib/film/filmScript.js';
import { writersRoomStore } from './store.js';
import { wrDraftPath } from './_shared.js';
import { contentHash } from './textIndex.js';

const TAKE_NOTE = '[[TAKE';
const WORK_CONCURRENCY = 8;
const DRAFT_CONCURRENCY = 4;
const draftMedia = createRevisionCache();
const emptyDraft = { contentHash: contentHash(''), takes: [], credits: [], outcomes: [] };

/** The takes a shot plays or shows: its first still and its first clip that are not rejected. */
export const chosenTakes = (shot) => [filmDefaultTake(shot, { kind: 'still' }), shot.takes.find((take) => take.video && take.review !== 'rejected') ?? null];

function extractDraftMedia(body) {
  const hash = contentHash(body);
  if (!body.toUpperCase().includes(TAKE_NOTE) && !body.includes('[[CREDITS ')) {
    return { ...emptyDraft, contentHash: hash };
  }
  const takes = [];
  const credits = [];
  const outcomes = [];
  for (const shot of filmScript(body).scenes) {
    const [still, clip] = chosenTakes(shot);
    for (const take of shot.takes) {
      const by = take.video ? clip : still;
      // A 3D rehearsal stays out of the cut and still has its use, so it is no spare take, and it says nothing about a model.
      takes.push({ shotId: shot.sceneId, file: take.filename, ...(take === by || take.rehearsal ? {} : { spare: { by: by?.filename ?? null } }) });
      if (take.rehearsal) continue;
      outcomes.push({
        sceneId: shot.sceneId, kind: take.video ? 'video' : 'image',
        assetId: take.video ? take.filename.replace(/\.[^.]+$/, '') : take.filename,
        status: take.review === 'rejected' ? 'rejected' : 'candidate', reasons: take.reasons, selected: take === by,
      });
    }
    for (const { shotId, file, use } of filmSceneCreditsImages(shot)) credits.push({ shotId, file, credits: use });
  }
  return { contentHash: hash, takes, credits, outcomes };
}

async function readDraftMedia(workId, draftId) {
  try {
    const path = wrDraftPath(workId, draftId);
    const revision = await fileRevision(path);
    const cached = revision === null ? undefined : draftMedia.get(path, revision);
    if (cached !== undefined) return cached;
    const media = extractDraftMedia(await readFile(path, 'utf-8'));
    if (revision !== null) draftMedia.set(path, revision, media);
    return media;
  } catch (err) {
    if (err.code !== 'ENOENT' && err.status !== 400) throw err;
    return emptyDraft;
  }
}

export async function buildWorkTakeUsageRow(work) {
  if (!work || typeof work.id !== 'string') return null;
  const drafts = Array.isArray(work.drafts) ? work.drafts.filter((d) => typeof d?.id === 'string') : [];
  const media = await mapWithConcurrency(drafts, DRAFT_CONCURRENCY, ({ id }) => readDraftMedia(work.id, id).catch((err) => {
    console.error(`❌ wr: cannot read draft ${id} of ${work.id}: ${err.message}`);
    return null;
  }));
  const unreadable = media.includes(null);
  const shots = [];
  const listed = new Map();
  const add = (shot, earlier) => {
    const dedupe = `${shot.shotId}\n${shot.file}`;
    const held = listed.get(dedupe);
    // Any saved version that uses the take keeps it, so switching back never lands on a deleted file.
    if (held) { if (!shot.spare) delete held.spare; return; }
    const take = { ...shot, earlier, ...(shot.spare ? { spare: { ...shot.spare } } : {}) };
    listed.set(dedupe, take);
    shots.push(take);
  };
  // Active first so its takes win against older versions. Within each draft, takes precede credits pictures.
  for (const earlier of [false, true]) {
    drafts.forEach((draft, i) => {
      if ((draft.id !== work.activeDraftVersionId) !== earlier || !media[i]) return;
      for (const shot of [...media[i].takes, ...media[i].credits]) add(shot, earlier);
    });
  }
  // The chosen poster is a use too, so deleting it from the gallery asks first.
  const posterFile = isFilmPosterFile(work.posterFile) ? work.posterFile : null;
  // A synced work whose text has not landed may use files these bodies do not name yet.
  const pending = drafts.filter((d, i) => d.contentHash && media[i] && media[i].contentHash !== d.contentHash);
  const textPending = pending.some((d) => d.id === work.activeDraftVersionId);
  const earlierTextPending = pending.some((d) => d.id !== work.activeDraftVersionId);
  // Finishing, blocking and soundtrack slots can name a gallery file that no take note does.
  const edits = drafts.flatMap(({ finishing, previz, soundtrack }) => [finishing, previz, soundtrack].filter(Boolean));
  if (!shots.length && !posterFile && !pending.length && !edits.length && !unreadable) return null;
  return {
    id: work.id, title: typeof work.title === 'string' ? work.title : null,
    data: { shots, ...(posterFile ? { posterFile } : {}), ...(edits.length ? { edits } : {}) },
    ...(unreadable ? { unreadable } : {}),
    ...(textPending ? { textPending } : {}),
    ...(earlierTextPending ? { earlierTextPending } : {}),
  };
}

/**
 * `[{ id, title, data: { shots, posterFile?, edits? }, textPending?, earlierTextPending?, unreadable? }]` for each live work with a take note or credits
 * picture in any draft, a chosen poster, or a missing or unreadable text. Pending text is marked for the active version (`textPending`) or an older one.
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
  const works = await writersRoomStore().listWorkHeaders();
  const rows = await mapWithConcurrency(works, WORK_CONCURRENCY, async ({ id, title, activeDraftVersionId }) => {
    if (!activeDraftVersionId) return null;
    const { outcomes } = await readDraftMedia(id, activeDraftVersionId);
    return outcomes.length ? { id, name: title ?? null, takes: structuredClone(outcomes) } : null;
  });
  return rows.filter(Boolean);
}
