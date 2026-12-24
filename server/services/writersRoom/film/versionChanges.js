/** Read side of Film version changes: one version against another, and the one-line summary of every version. */

import { readFile } from 'node:fs/promises';
import { filmScript } from '../../../lib/film/filmScript.js';
import { filmVersionChanges, filmVersionShots, filmWideChanges, shotListChanges } from '../../../lib/film/versions/versionChanges.js';
import { notFound, wrDraftPath } from '../_shared.js';
import { getWork } from '../workManifest.js';

// Null, not '', for a body that is not on disk (a peer's version not pulled yet): it must not read as every shot removed.
const readBody = (workId, draftId) => readFile(wrDraftPath(workId, draftId), 'utf-8').catch((err) => {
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
  const [body, baseBody] = base ? await Promise.all([readBody(workId, draft.id), readBody(workId, base.id)]) : [null, null];
  if (body === null || baseBody === null) return { draftId, since: null, shots: null, soundtrack: null, look: null };
  return { draftId, since: base.id, ...filmVersionChanges(version(base, baseBody), version(draft, body)) };
}

/** `{ versions: [{ id, runtimeSec, since, changed, soundtrack, look }] }`; each body is read and parsed once. */
export async function listFilmVersions(workId) {
  const manifest = await getWork(workId);
  const loaded = new Map(await Promise.all(manifest.drafts.map(async (draft) => {
    const script = await readBody(workId, draft.id);
    if (script === null) return [draft.id, null];
    const { duration, scenes } = filmScript(script);
    return [draft.id, { draft, script, runtimeSec: scenes.length ? duration : null }];
  })));
  const shots = new Map();
  const shotsOf = ({ draft, script }) => {
    if (!shots.has(draft.id)) shots.set(draft.id, filmVersionShots(version(draft, script)));
    return shots.get(draft.id);
  };
  return {
    versions: manifest.drafts.map((draft) => {
      const current = loaded.get(draft.id);
      const base = loaded.get(draft.createdFromVersionId);
      const row = { id: draft.id, runtimeSec: current?.runtimeSec ?? null };
      if (!current || !base) return { ...row, since: null, changed: null, soundtrack: null, look: null };
      // The same comparison as the detail read, over shot lists parsed once per version.
      return { ...row, since: base.draft.id, changed: shotListChanges(shotsOf(base), shotsOf(current)).length, ...filmWideChanges(base.draft, draft) };
    }),
  };
}
