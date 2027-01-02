/** Read side of Film versions: the numbered shots of one, one against another, and the one-line summary of every one. */

import { readFile } from 'node:fs/promises';
import { ServerError } from '../../../lib/errorHandler.js';
import { createRevisionCache, fileRevision } from '../../../lib/fileRevisionCache.js';
import { filmScript } from '../../../lib/film/filmScript.js';
import { filmShotList } from '../../../lib/film/versions/shotList.js';
import { filmVersionChanges, filmVersionShots, filmWideChanges, shotListChanges } from '../../../lib/film/versions/versionChanges.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';
import { notFound, wrDraftPath } from '../_shared.js';
import { contentHash } from '../textIndex.js';
import { draftTextPending, getWork } from '../workManifest.js';

const parsedDrafts = createRevisionCache();

// Null, not '', for a body that is not on disk (a peer's version not pulled yet): it must not read as every shot removed.
const readBody = (path) => readFile(path, 'utf-8').catch((err) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

const findDraft = (manifest, id) => manifest.drafts.find((draft) => draft.id === id);

const version = (draft, script) => ({ script, finishing: draft.finishing, soundtrack: draft.soundtrack });

/**
 * Changes of `draftId` since `since` (default: the version it was made from). `since` is null, with null
 * `shots`, when there is nothing to compare: a first version, a parent that is gone, or a body not on this install.
 */
export async function getFilmVersionChanges(workId, draftId, { since } = {}) {
  const manifest = await getWork(workId);
  const draft = findDraft(manifest, draftId);
  if (!draft) throw notFound('Draft version');
  const base = findDraft(manifest, since ?? draft.createdFromVersionId);
  if (since && !base) throw notFound('Draft version to compare with');
  const [body, baseBody] = base ? await Promise.all([readBody(wrDraftPath(workId, draft.id)), readBody(wrDraftPath(workId, base.id))]) : [null, null];
  if (body === null || baseBody === null) return { draftId, since: null, shots: null, soundtrack: null, look: null };
  return { draftId, since: base.id, ...filmVersionChanges(version(base, baseBody), version(draft, body)) };
}

/** One version's shots, chapters, runtime and hash, kept until its file changes. Null for a body that is not on this install. */
export async function readParsedDraft(path) {
  const revision = await fileRevision(path);
  const cached = parsedDrafts.get(path, revision);
  if (cached) return cached;
  const script = await readBody(path);
  if (script === null) return null;
  const { duration, scenes, chapters } = filmScript(script);
  const parsed = { scenes, chapters, runtimeSec: scenes.length ? duration : null, contentHash: contentHash(script) };
  if (revision !== null) parsedDrafts.set(path, revision, parsed);
  return parsed;
}

// A token of digits is the page's shot number; anything else is a shot ID.
function selectShots(shots, wanted) {
  const picked = new Set();
  for (const token of wanted.split(',').map((item) => item.trim()).filter(Boolean)) {
    const byNumber = /^\d+$/.test(token);
    const matches = shots.filter((shot) => (byNumber ? shot.number === Number(token) : shot.id === token));
    if (!matches.length) {
      throw new ServerError(`There is no shot \`${token}\`. This version has ${shots.length} shots.`, { status: 404, code: 'NOT_FOUND' });
    }
    matches.forEach((shot) => picked.add(shot));
  }
  return shots.filter((shot) => picked.has(shot));
}

/**
 * One version's numbered shots, with the revisions the save and render routes ask for. `shot` is a comma list of
 * numbers or IDs and `chapter` a chapter ID; both narrow the list.
 */
export async function getFilmShotList(workId, draftId, { shot, chapter } = {}) {
  const manifest = await getWork(workId);
  const draft = findDraft(manifest, draftId);
  if (!draft) throw notFound('Draft version');
  const parsed = await readParsedDraft(wrDraftPath(workId, draft.id));
  // Also a body that is not here at all: an empty list would read as a film without shots.
  if (parsed === null || (draft.contentHash && parsed.contentHash !== draft.contentHash)) throw draftTextPending();
  if (chapter !== undefined && !parsed.chapters.some((item) => item.id === chapter)) throw notFound('Chapter');
  let shots = filmShotList({ scenes: parsed.scenes, finishing: draft.finishing });
  if (shot !== undefined) shots = selectShots(shots, shot);
  if (chapter !== undefined) shots = shots.filter((item) => item.chapterId === chapter);
  return {
    draftId,
    contentHash: parsed.contentHash,
    finishingRevision: draft.finishing?.revision ?? null,
    soundtrackRevision: draft.soundtrack?.revision ?? null,
    runtimeSec: parsed.runtimeSec,
    shots,
  };
}

/** `{ versions: [{ id, runtimeSec, since, changed, soundtrack, look }] }` with parsed bodies reused across reads. */
export async function listFilmVersions(workId) {
  const manifest = await getWork(workId);
  const loaded = new Map(await mapWithConcurrency(manifest.drafts, 8, async (draft) => {
    const parsed = await readParsedDraft(wrDraftPath(workId, draft.id));
    return [draft.id, parsed && { draft, ...parsed }];
  }));
  const shots = new Map();
  const shotsOf = ({ draft, scenes }) => {
    if (!shots.has(draft.id)) shots.set(draft.id, filmVersionShots({ scenes, finishing: draft.finishing }));
    return shots.get(draft.id);
  };
  return {
    versions: manifest.drafts.map((draft) => {
      const current = loaded.get(draft.id);
      const base = loaded.get(draft.createdFromVersionId);
      const row = { id: draft.id, runtimeSec: current?.runtimeSec ?? null };
      if (!current || !base) return { ...row, since: null, changed: null, soundtrack: null, look: null };
      // Use current manifest finishing when comparing the cached screenplay scenes.
      return { ...row, since: base.draft.id, changed: shotListChanges(shotsOf(base), shotsOf(current)).length, ...filmWideChanges(base.draft, draft) };
    }),
  };
}
