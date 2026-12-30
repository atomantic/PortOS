/**
 * Film Refine clip (#25120): edit one shot's saved clip take with Music Video's preview and submit contract.
 *
 * The shared contract is in services/videoGen/clipRefinement.js.
 *
 * The source is a `[[TAKE]]` clip of an explicit `[[SHOT]]` in the saved active draft. Preview and submit refuse a
 * draft that changed since the editor read it. The job is tagged `filmShot`, so the film take hook files the result
 * after the shot's existing takes: the default take, the original clip and the soundtrack stay as they are. The shot's
 * stills, its saved reference picks and the film's cast, environment and object pictures are offered as reference
 * images, any other gallery, catalog or board picture can be named, and only the ones picked are sent.
 */
import { ServerError } from '../../../lib/errorHandler.js';
import { resolveGalleryImage, resolveImageInputPath, resolveImageRef } from '../../../lib/pathSafety.js';
import { getSettings } from '../../settings.js';
import { getHistoryItem, readHistorySnapshot } from '../../videoGen/history.js';
import {
  clipRefinementPreview, enqueueClipRefinement, planClipRefinement, presentClipRefinementModels, refinementSource,
} from '../../videoGen/clipRefinement.js';
import { checkedFilmScript } from '../filmStills.js';
import { getWorkWithBody } from '../workManifest.js';
import { filmScript, stableFilmShotIds } from '../../../lib/film/filmScript.js';

const notFound = (message) => new ServerError(message, { status: 404, code: 'NOT_FOUND' });

// A video's history id is normally its file's stem; otherwise the record naming the file.
async function historyForFile(filename) {
  const byId = await getHistoryItem(filename.replace(/\.[^.]+$/, ''));
  if (byId?.filename === filename) return byId;
  return (await readHistorySnapshot()).find((row) => row.filename === filename) ?? null;
}

function shotTake(plan, stable, shotId, source) {
  const shot = plan.scenes.find((scene) => scene.sceneId === shotId);
  if (!shot || !stable.has(shotId)) throw notFound('This shot is not a named [[SHOT]] in the saved script.');
  if (!shot.takes.some((take) => take.video && take.filename === source)) throw notFound('This clip is no longer a take on this shot.');
  return shot;
}

async function resolveSource(filename) {
  const clip = await historyForFile(filename);
  if (!clip) throw new ServerError('This take has no Media History record on this machine.', { status: 422, code: 'CLIP_REFINEMENT_SOURCE_UNAVAILABLE' });
  return refinementSource(clip);
}

const pathOf = (filename) => resolveGalleryImage(filename) || resolveImageInputPath(filename);

/** The pictures offered with an edit, by file: the shot's stills, then the pictures saved on the shot, then the film's cast library. */
async function offeredReferences(workId, shot, entry) {
  const { loadWorkCastReferences } = await import('../workCast.js');
  const { references: library } = await loadWorkCastReferences(workId);
  const offers = new Map();
  for (const { filename, name, role } of [
    ...shot.takes.filter((take) => !take.video), ...(entry?.clipReferences ?? []), ...(entry?.frameReferences ?? []), ...library,
  ]) {
    const path = offers.has(filename) ? null : pathOf(filename);
    if (path) offers.set(filename, { id: filename, imageId: filename, label: name, ...(role ? { role } : {}), path });
  }
  return offers;
}

/** The offers plus any other picture the request names from the picker: the gallery's, or a catalog sheet or board pin. A file that is gone stays out, so the plan refuses it. */
async function pickedReferences(workId, shot, entry, ids) {
  const offers = await offeredReferences(workId, shot, entry);
  for (const id of ids) {
    const path = offers.has(id) ? null : resolveGalleryImage(id) || resolveImageRef(id);
    if (path) offers.set(id, { id, imageId: id, label: id, path });
  }
  return offers;
}

/** The editor's options for one take of the active draft, and the draft identity preview and submit echo. */
export async function getFilmClipRefinementOptions(workId, shotId, { source }) {
  const [{ manifest, body }, settings] = await Promise.all([getWorkWithBody(workId), getSettings()]);
  const active = manifest.drafts?.find((draft) => draft.id === manifest.activeDraftVersionId);
  if (!active) throw notFound('This film has no saved draft.');
  const plan = filmScript(body);
  const shot = shotTake(plan, stableFilmShotIds(plan.scenes), shotId, source);
  const clip = await resolveSource(source);
  return {
    source: { id: clip.id, filename: clip.filename, duration: clip.durationSec },
    revision: clip.revision,
    draft: { draftVersionId: active.id, expectedContentHash: active.contentHash },
    models: presentClipRefinementModels(settings),
    references: [...(await offeredReferences(workId, shot, active.finishing?.shots?.[shotId])).values()].map(({ path: _path, ...ref }) => ref),
  };
}

async function planFilmRefinement(workId, shotId, input) {
  const [{ manifest, body }, settings] = await Promise.all([getWorkWithBody(workId), getSettings()]);
  const { active, plan, stable } = checkedFilmScript(manifest, body, input);
  const shot = shotTake(plan, stable, shotId, input.source);
  const refinement = await planClipRefinement({
    settings, source: await resolveSource(input.source), input,
    loadReferences: () => pickedReferences(workId, shot, active.finishing?.shots?.[shotId], input.referenceImages), unpricedNeedsAcceptance: true,
  });
  return { refinement, draftId: active.id };
}

/** Dry run of `queueFilmClipRefinement` with the same body: nothing is uploaded or queued. */
export async function previewFilmClipRefinement(workId, shotId, input) {
  const { refinement } = await planFilmRefinement(workId, shotId, input);
  return clipRefinementPreview(refinement);
}

export async function queueFilmClipRefinement(workId, shotId, input) {
  const { refinement, draftId } = await planFilmRefinement(workId, shotId, input);
  // `expected.refinedFrom` keeps Retry failed from re-sending an edit as a clip from the shot's still.
  const filmShot = { workId, draftId, shotId, expected: { refinedFrom: input.source } };
  const job = await enqueueClipRefinement(refinement, { filmShot }, {
    matchesDestination: (queued) => queued.params.filmShot?.workId === workId && queued.params.filmShot?.shotId === shotId,
  });
  return { draftId, shotId, job };
}
