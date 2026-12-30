/**
 * An image treatment, such as a date stamp, on one of a Film shot's stills: Music Video's own processor, run on this
 * machine. Music Video keeps the settings with the shot; Film files the treated picture as another take, so the cut,
 * the renderers and the exports read an ordinary still. The original still stays as it is.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ServerError } from '../../../lib/errorHandler.js';
import { filmScript } from '../../../lib/film/filmScript.js';
import { IMAGE_TREATMENT_PRESETS } from '../../../lib/musicVideo/musicVideoImageTreatments.js';
import { readImageSidecar } from '../../imageGen/sidecarStore.js';
import { persistVariant, prepareVariantBaseMeta } from '../../imageGen/variants.js';
import { renderImageTreatment } from '../../musicVideo/imageTreatments.js';
import { filmStillSourceProblem } from '../filmStills.js';
import { getWorkWithBody } from '../local.js';
import { fileFilmTake, savedFilmShot, savedPicturePath } from './shotTakes.js';

const PREVIEW_MAX_EDGE = 1280;

async function stillBytes(shot, filename) {
  const path = savedPicturePath(filename);
  const problem = filmStillSourceProblem(shot, filename) ?? (path ? null : 'That still is no longer in the gallery.');
  if (problem) throw new ServerError(problem, { status: 422, code: 'FILM_TREATMENT_SOURCE' });
  return readFile(path);
}

/** The treated picture at preview size, as PNG bytes. Saves nothing. */
export async function previewFilmStillTreatment(workId, shotId, treatment) {
  const { body } = await getWorkWithBody(workId);
  const shot = filmScript(body).scenes.find((item) => item.sceneId === shotId);
  if (!shot) throw new ServerError(`Shot ${shotId} is not in the saved script.`, { status: 404, code: 'NOT_FOUND' });
  return renderImageTreatment(await stillBytes(shot, treatment.imageId), treatment, { maxEdge: PREVIEW_MAX_EDGE });
}

/** Treat `treatment.imageId` at full size and file it as the shot's last take. Resolves `{ filename, work }`. */
export async function treatFilmStill(workId, shotId, { treatment, ...base }) {
  const { shot } = await savedFilmShot(workId, shotId, base, 'FILM_TREATMENT');
  const source = treatment.imageId;
  const data = await renderImageTreatment(await stillBytes(shot, source), treatment);
  const { imageId: _source, ...settings } = treatment;
  const { groupRoot, baseMeta } = prepareVariantBaseMeta(source, (await readImageSidecar(source)).metadata ?? {});
  const { width: _width, height: _height, ...meta } = baseMeta;
  const { filename } = await persistVariant({
    sourceFilename: source, outFilename: `${randomUUID()}_treated.png`, data, sizeAfter: data.length,
    variantMeta: { ...meta, cleanedFrom: groupRoot, treatedFrom: source, imageTreatment: settings, createdAt: new Date().toISOString() },
    logLine: `📅 Film still treated for ${shotId}: ${treatment.type}`,
  });
  return fileFilmTake(workId, shotId, {
    draftVersionId: base.draftVersionId, filename, kind: 'image', detail: IMAGE_TREATMENT_PRESETS[treatment.type].take,
  }, 'FILM_TREATMENT');
}
