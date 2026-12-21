/**
 * Film Refine clip (#25120): edit one shot's saved clip take with Music Video's preview and submit contract.
 *
 * The shared contract is in services/videoGen/clipRefinement.js.
 *
 * The source is a `[[TAKE]]` clip of an explicit `[[SHOT]]` in the saved active draft. Preview and submit refuse a
 * draft that changed since the editor read it. The job is tagged `filmShot`, so the film take hook files the result
 * after the shot's existing takes: the default take, the original clip and the soundtrack stay as they are. Only the
 * shot's still takes are offered as reference images, and only the ones picked are sent.
 */
import { ServerError } from '../../../lib/errorHandler.js';
import { resolveGalleryImage } from '../../../lib/pathSafety.js';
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

const stillReferences = (shot) => new Map(shot.takes.filter((take) => !take.video).flatMap((take) => {
  const path = resolveGalleryImage(take.filename);
  return path ? [[take.filename, { id: take.filename, imageId: take.filename, label: take.name, path }]] : [];
}));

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
    references: [...stillReferences(shot).values()].map(({ path: _path, ...ref }) => ref),
  };
}

async function planFilmRefinement(workId, shotId, input) {
  const [{ manifest, body }, settings] = await Promise.all([getWorkWithBody(workId), getSettings()]);
  const { active, plan, stable } = checkedFilmScript(manifest, body, input);
  const shot = shotTake(plan, stable, shotId, input.source);
  const refinement = await planClipRefinement({
    settings, source: await resolveSource(input.source), input,
    loadReferences: async () => stillReferences(shot), unpricedNeedsAcceptance: true,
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
