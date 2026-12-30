/** The saved shot a locally made take belongs to, and filing that take after the shot's others. Frame loops and image treatments share them. */
import { ServerError } from '../../../lib/errorHandler.js';
import { filmScript, filmTakeLabel, insertFilmTake } from '../../../lib/film/filmScript.js';
import { resolveGalleryImage, resolveImageRef } from '../../../lib/pathSafety.js';
import { ERR_DRAFT_CONFLICT, editDescendantDraftBody, getWorkWithBody } from '../local.js';

/** Where a picture a director can pick is stored: the gallery, or the reference store that holds catalog sheets. Null when it is in neither. */
export const savedPicturePath = (filename) => resolveGalleryImage(filename) || resolveImageRef(filename);

/** `shotId` of the active draft the editor read, as `{ draft, shot }`. `code` prefixes the refusals. */
export async function savedFilmShot(workId, shotId, { draftVersionId, expectedContentHash }, code) {
  const { manifest, body, textPending } = await getWorkWithBody(workId);
  const draft = manifest.drafts.find((item) => item.id === manifest.activeDraftVersionId);
  if (textPending || draft?.id !== draftVersionId || draft.contentHash !== expectedContentHash) {
    throw new ServerError('The saved script changed. Reload it and try again.', { status: 409, code: ERR_DRAFT_CONFLICT });
  }
  const shots = filmScript(body).scenes.filter((item) => item.sceneId === shotId);
  if (shots.length !== 1 || shots[0].estimated) {
    throw new ServerError(`Shot ${shotId} needs its own SHOT note before a take can be filed under it.`, { status: 404, code: `${code}_SHOT_NOT_FOUND` });
  }
  return { draft, shot: shots[0] };
}

/** List a finished gallery file as the shot's last take. Resolves `{ filename, work }`; `work` carries the saved script. */
export async function fileFilmTake(workId, shotId, { draftVersionId, filename, kind, detail }, code) {
  const filed = await editDescendantDraftBody(workId, draftVersionId, (text) => {
    const current = filmScript(text).scenes.find((item) => item.sceneId === shotId);
    return insertFilmTake(text, shotId, filename, filmTakeLabel(current, { kind, detail }));
  });
  if (filed.status !== 'saved') {
    throw new ServerError(`${filename} is in the gallery, but shot ${shotId} is no longer in the active script.`, { status: 409, code: `${code}_NOT_FILED` });
  }
  return { filename, work: { ...filed.manifest, activeDraftBody: filed.body } };
}
