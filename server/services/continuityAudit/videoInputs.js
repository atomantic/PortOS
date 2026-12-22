/** Resolve conditioning slots shared by the Video Gen preview and submission. */

import { basename, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { PATHS, atomicWrite, ensureDir, resolveGalleryImage } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { getFalVideoModel } from '../../lib/falVideoModels.js';
import { getHiggsfieldVideoModel } from '../../lib/higgsfieldVideoModels.js';
import { getVivixVideoModel } from '../../lib/video/vivixVideoModels.js';
import { getRunwayVideoModel } from '../../lib/runwayVideoModels.js';
import { musicVideoClipReferenceCapacity } from '../../lib/musicVideo/musicVideoConditioning.js';
import { getSettings } from '../settings.js';
import { resolveRequestedVideoBackend, resolveVideoRequestModel } from '../videoGen/validateVideoContract.js';
import { VIDEO_GEN_LOCAL_ONLY_FIELD_NAMES } from '../videoGen/requestFields.js';
import { hostedClipRequest } from '../../lib/hostedVideoClipFields.js';
import {
  continuityClipId, continuityFactsHash, continuityForRender, renderContinuityShot, reportFrameUrl, selectContinuityReferences, verifiedPreviousFrame,
} from './renderInputs.js';

export async function installVerifiedAnchor(frame) {
  const filename = `continuity-${frame.filename}`;
  if (!resolveGalleryImage(filename)) {
    const { continuityFramePath } = await import('./runAudit.js');
    const bytes = await readFile(await continuityFramePath(frame.filename));
    await withBackupAssetPublication(async () => {
      await ensureDir(PATHS.images);
      await atomicWrite(join(PATHS.images, filename), bytes);
    });
  }
  return filename;
}

export const continuityAnchorAddition = (frame) => ({
  id: 'continuity-exit-frame', label: 'Continuity: previous shot exit frame', text: 'Previous verified exit frame used as the starting image.',
  referenceUrls: [reportFrameUrl(frame.jobId, frame.filename)],
});

function acceptsAnchor(backend, body, model) {
  if (backend === 'local') return Boolean(model?.supportedModes?.includes('image'));
  if (backend === 'fal') return Boolean(model?.image);
  return ['grok', 'gemini', 'runway', 'higgsfield', 'google', 'vivix'].includes(backend)
    && !body.runwayTargetAspect && !body.runwayBodyControl;
}

export async function prepareContinuityVideo(body, uploads, { preview = false, settings } = {}) {
  const shot = renderContinuityShot(body);
  const continuity = await continuityForRender(shot, { settings: true });
  if (!continuity || (!continuity.chips.length && !continuity.settings)) return { body, chips: [], files: [] };
  settings ??= await getSettings();
  const backend = resolveRequestedVideoBackend({ body, uploads, settings, localOnlyParamKeys: VIDEO_GEN_LOCAL_ONLY_FIELD_NAMES });
  const clipModelId = hostedClipRequest(backend, body).modelId;
  const model = backend === 'fal' ? getFalVideoModel(clipModelId)
    : backend === 'higgsfield' ? getHiggsfieldVideoModel(clipModelId)
      : backend === 'vivix' ? getVivixVideoModel(clipModelId)
      : backend === 'runway' ? getRunwayVideoModel(clipModelId)
        : backend === 'local' ? (await resolveVideoRequestModel({ backend, body, uploads, settings })).effectiveModel : null;
  const previousFrame = continuity.settings ? await verifiedPreviousFrame(continuity.previousShot) : null;
  const anchor = continuity.settings?.usePreviousFrame && previousFrame && !body.mediaProviderPeerId
    && !body.sourceImageFile && !uploads.sourceImage && !body.guidanceImageFile && !body.keyframes?.length
    && !body.extendFromVideoId && (!body.mode || body.mode === 'text' || body.mode === 'image')
    && acceptsAnchor(backend, body, model) ? previousFrame : null;
  const sourceImageFile = anchor ? preview ? `continuity-${anchor.filename}` : await installVerifiedAnchor(anchor) : body.sourceImageFile;
  const supportsNamed = (!body.musicVideo || (body.referenceImageFiles?.length ?? 0) > 0)
    && ['local', 'fal', 'higgsfield', 'runway', 'vivix'].includes(backend) && !body.mediaProviderPeerId && !body.guidanceImageFile;
  const existing = body.referenceImageFiles ?? [];
  const available = supportsNamed && (sourceImageFile || uploads.sourceImage) && !(body.chunks > 1)
    ? musicVideoClipReferenceCapacity(backend, model, { endFrame: Boolean(body.lastImageFile || uploads.lastImage) }) - existing.length : 0;
  const files = supportsNamed ? selectContinuityReferences(continuity.chips, available, existing.map(file => basename(file))) : [];
  const referenceImageFiles = [...new Set([...existing, ...files])];
  const additions = anchor ? [...(body.promptAdditions ?? []), continuityAnchorAddition(anchor)] : body.promptAdditions;
  return {
    body: {
      ...body,
      ...(anchor ? { sourceImageFile, ...(backend === 'local' ? { mode: 'image' } : {}), promptAdditions: additions } : {}),
      ...(files.length ? { referenceImageFiles } : {}),
    },
    chips: model?.prompt === 'none' ? [] : continuity.chips, files, anchor,
    ...(continuity.settings && continuity.chips.length && {
      audit: {
        shot, settings: continuity.settings, chips: continuity.chips, factsHash: continuityFactsHash(continuity.chips),
        previousFrame, previousAssetId: continuityClipId(continuity.previousShot),
      },
    }),
  };
}

// Hosted browser adapters consume an ordered cast-reference list instead of
// the named reference files accepted by the JSON video lanes.
export function addContinuityCastReferences(chips, cast, capacity) {
  const existing = cast.map(ref => basename(ref.path));
  const files = selectContinuityReferences(chips, capacity - cast.length, existing);
  const references = files.filter(filename => !existing.includes(filename))
    .map(filename => ({ path: resolveGalleryImage(filename), label: filename }));
  if (references.some(ref => !ref.path)) {
    throw new ServerError('A continuity reference still is missing from the gallery', { status: 400, code: 'REFERENCE_IMAGE_NOT_FOUND' });
  }
  return { files, cast: [...cast, ...references] };
}
