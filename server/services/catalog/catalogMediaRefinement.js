import { ServerError } from '../../lib/errorHandler.js';
import { catalogAppearance } from '../../lib/catalog/catalogAppearance.js';
import { pickGuideMedia, rejectedReferenceKeys } from '../../lib/catalog/catalogMediaLibrary.js';
import { promptAddition } from '../../lib/modelInput.js';
import { RENDER_TARGET, recordRenderPin } from '../../lib/renderTargets.js';
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES } from '../../lib/generationModes.js';
import { maxInputImages } from '../../lib/image/imageGenCapabilities.js';
import { resolveImageInputPath } from '../../lib/pathSafety.js';
import { MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS } from '../../lib/image/imageLimits.js';
import { fitLocalImageSize, localImageInputLimits } from '../../lib/localImageInputRules.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { assertCatalogIdentityWritable } from '../catalogDB/identityAccess.js';
import { getSettings } from '../settings.js';
import { getPrimitiveContext } from './catalogPrimitives.js';
import { universeAestheticLine } from '../../lib/universe/universeVisualStyle.js';
import { resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { prepareGenerateParams, resolveLocalImageModel, selectLocalImageModelFromSettings } from '../imageGen/prepareParams.js';
import { previewImagePrompt } from '../imageGen/promptPreview.js';
import { readImageDimensions } from '../imageGen/regen.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { CATALOG_COMPARISON_VARIANT_ID } from '../../lib/catalog/catalogTypes.js';
import { getUniverse } from '../universeBuilder/crud.js';

const COMPARISON_SHEET_ROLE = `sheet:${CATALOG_COMPARISON_VARIANT_ID}`;

export async function refineCatalogMedia(id, input, { preview = false } = {}) {
  await assertCatalogIdentityWritable(id);
  const item = await getIngredient(id);
  if (!item) throw new ServerError('Ingredient not found', { status: 404 });
  if (item.payload?.locked === true) throw new ServerError('Unlock this item before refining a reference image', { status: 409 });
  const media = await listMediaForIngredient(id);
  const source = media.find(m => !m.deleted && !m.readOnly && !m.retained
    && (!m.ingredientId || m.ingredientId === item.id) && m.mediaKey === input.mediaKey && m.kind === input.kind);
  if (!source) throw new ServerError('Editable reference not found', { status: 404 });
  // A shared two-character sheet is edited as a whole and re-cut into halves.
  if (source.role === COMPARISON_SHEET_ROLE) {
    const { refineComparisonSheet } = await import('./catalogComparisonSheet.js');
    return refineComparisonSheet(item, source, input, { preview });
  }
  const variant = source.library?.variant || {};
  const forms = Array.isArray(item.payload?.forms) ? item.payload.forms : [];
  const byAge = Number.isInteger(variant.age) ? forms.filter(f => String(f.age).trim() === String(variant.age)) : [];
  const form = variant.formId ? forms.find(f => f.id === variant.formId) : byAge.length === 1 ? byAge[0] : null;
  if (variant.formId && !form) throw new ServerError('Assign this reference to an existing age or look before refining', { status: 409 });
  if (!form && Number.isInteger(variant.age) && String(variant.age) !== String(item.payload?.age).trim()) {
    throw new ServerError('Assign this reference to a described age or look before refining', { status: 409 });
  }
  const appearance = catalogAppearance(item.type, item.payload || {}, form);
  const age = /^\d+$/.test(String(appearance.age).trim()) ? Number(appearance.age) : undefined;
  const want = { ...variant, ...(age !== undefined ? { age } : {}), ...(form ? { formId: form.id, era: undefined } : {}) };
  const dimensions = await readEditSourceDimensions(source.mediaKey);
  const target = await resolveCatalogImageTarget(id);
  const { universe, settings, local, cloud, maxGuides } = target;
  const rejected = rejectedReferenceKeys(media);
  const guides = pickGuideMedia(media.filter(m => m.mediaKey !== source.mediaKey && !rejected.has(m.mediaKey)
    && !/^(?:archive:|sheet:|look:)/.test(m.role || '')), want, maxGuides);
  // A look image (tagged by variant or by its look:<id> role) is refined in
  // that look's outfit. The record's or form's free-text appearance often
  // names an everyday outfit, so it is not sent then and cannot fight the
  // look; the source image and guides carry the face, the form its age.
  const wardrobeId = variant.wardrobeId || (source.role?.startsWith('look:') ? source.role.slice('look:'.length) : null);
  const wardrobe = wardrobeId ? item.payload?.wardrobes?.find(w => w.id === wardrobeId) : null;
  const additions = [
    promptAddition('reference-guidance-heading', 'Editing guidance heading', 'Editing guidance:'),
    promptAddition('reference-edit', 'Reference refinement', 'Refine the FIRST attached image as a new version. Preserve its subject, framing, pose and photographic treatment unless the editing guidance asks to change them. Remaining images are identity guides. Preserve facial identity; apply only the requested age/look hairstyle and clothing, rather than copying incompatible styling from another age. Follow the editing guidance when correcting an inaccurate source. No text or watermark.'),
    promptAddition('reference-identity', 'Shared facial identity', appearance.visualIdentity),
    promptAddition('reference-appearance', 'Requested age, hair and clothing', [
      `Subject: ${item.name}`, form?.label, `Age: ${want.age ?? appearance.age ?? 'as depicted'}`,
      ...(wardrobe
        ? [`Outfit: ${wardrobe.name}. This outfit replaces any other clothing.`, wardrobe.description]
        : [appearance.physicalDescription || appearance.description]),
    ].filter(Boolean).join('\n')),
    promptAddition('reference-style', 'Universe visual style', universe ? universeAestheticLine(universe) : ''),
  ].filter(Boolean);
  const body = {
    ...catalogImageBackend(target),
    prompt: [additions[0].text, input.feedback, ...additions.slice(1).map(a => a.text)].join('\n\n'), promptAdditions: additions,
    initImageFile: source.mediaKey, referenceImageFiles: guides.map(m => m.mediaKey),
    ...dimensions,
  };
  if (preview) return previewImagePrompt(body);
  return enqueueCatalogImage(body, { settings, local, cloud, catalogAttach: { ingredientId: id, kind: 'reference', role: 'refinement',
    library: { ...(source.library || {}), variant: want, guide: false, review: { status: 'unreviewed', feedback: input.feedback },
      derivedFrom: { mediaKey: source.mediaKey, kind: source.kind } } } });
}

/** An edit source's dimensions, refused when the file is missing or outside generation limits. */
export async function readEditSourceDimensions(filename) {
  const sourcePath = resolveImageInputPath(filename);
  if (!sourcePath) throw new ServerError('Reference image is not available on this machine', { status: 422 });
  const dimensions = await readImageDimensions(sourcePath);
  if (!dimensions) throw new ServerError('Could not read the source image dimensions', { status: 422 });
  if (dimensions.width > MAX_IMAGE_EDGE || dimensions.height > MAX_IMAGE_EDGE
    || dimensions.width * dimensions.height > MAX_IMAGE_PIXELS || dimensions.width < 64 || dimensions.height < 64) {
    throw new ServerError('Source dimensions exceed image generation limits. Use a smaller reference image before refining.', { status: 422 });
  }
  return dimensions;
}

/**
 * The request fields that hand one source image to an edit on a resolved
 * target. Most backends take it as the init image; a local model that edits
 * through reference images only (FLUX.3 Klein, MiniMax H3-Image) gets it as its
 * one reference, at a size inside the model's bounds. A model that takes
 * neither cannot edit, and is refused before anything is queued.
 */
export function editSourceFields(target, mediaKey, dimensions) {
  const limits = target.local ? localImageInputLimits(target.local) : null;
  if (!limits || limits.initImage) return { initImageFile: mediaKey, referenceImageFiles: [], ...dimensions };
  if (limits.maxReferences < 1) {
    throw new ServerError(`${target.local.name || target.local.id} cannot edit an image. Choose another image model.`, { status: 400, code: 'IMAGE_EDIT_UNSUPPORTED' });
  }
  return { referenceImageFiles: [mediaKey], ...fitLocalImageSize(target.local, dimensions) };
}

/** The universe that owns a record, or null; refused while ownership is in conflict. */
export async function resolveCatalogUniverse(id) {
  const ownership = await getPrimitiveContext(id, { includeDerived: false });
  if (ownership.status === 'conflict') throw new ServerError('Resolve universe ownership before refining', { status: 409 });
  return ownership.owner ? getUniverse(ownership.owner.refId) : null;
}

// The record's render target (its universe's pin, else the character-sheet
// default), how many identity guides that backend takes beside an init image
// (`maxGuides`) and how many seed images a render without one takes (`maxSeeds`).
export async function resolveCatalogImageTarget(id) {
  const universe = await resolveCatalogUniverse(id);
  const settings = await getSettings();
  const pin = recordRenderPin(universe || {});
  return { universe, ...resolveImageTargetLimits(settings, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, {
    recordMode: pin.mode, recordModel: pin.modelId,
    fallbackMode: IMAGE_GEN_MODE.LOCAL,
  }, 'Choose a queueable image backend in Settings before refining references') };
}

/**
 * A render target's queueable backend with its local model and image caps:
 * `maxGuides` beside an init image, `maxSeeds` without one. `localModelId` is
 * a request's own local model choice.
 */
export function resolveImageTargetLimits(settings, renderTarget, pins, refusal, localModelId = undefined) {
  // These renders are image-conditioned and refuse External below.
  const target = resolveRenderTargetConfig(settings, renderTarget, { ...pins, needsInputImages: true });
  if (target.mode === IMAGE_GEN_MODE.EXTERNAL || !QUEUEABLE_IMAGE_MODES.includes(target.mode)) throw new ServerError(refusal, { status: 400 });
  const cloud = target.cloud;
  if (cloud && !cloud.enabled) throw cloud.disabledError;
  const local = target.mode === IMAGE_GEN_MODE.LOCAL
    ? selectLocalImageModelFromSettings(settings, localModelId, undefined, target.modelCandidates) : null;
  const limits = local ? localImageInputLimits(local) : null;
  const imageSlots = Math.max(0, Math.min(3, (maxInputImages(target.mode, cloud?.modelId) ?? 4) - 1));
  const maxSeeds = Math.min(imageSlots, limits?.maxReferences ?? imageSlots);
  const maxGuides = !limits || limits.referencesWithInitImage ? maxSeeds : 0;
  return { settings, mode: target.mode, local, cloud, maxGuides, maxSeeds };
}

/** The request body's backend fields for a resolved target. */
export const catalogImageBackend = ({ mode, local, cloud }) => ({
  mode, ...(local ? { modelId: local.id } : {}),
  ...(cloud ? { cloudModel: cloud.modelId, cloudModelIsShippedDefault: cloud.modelIsShippedDefault === true } : {}),
});

/** Queue one image render whose result the catalog attach hook files on the record. */
export const enqueueCatalogImage = (body, { settings, local, cloud, catalogAttach }) => (
  enqueueTaggedImage(body, { settings, local, cloud, tags: { catalogAttach } }));

/** Queue one image render on a resolved target, carrying the completion-hook `tags`. */
export async function enqueueTaggedImage(body, { settings, local, cloud, tags, owner }) {
  const { data: params } = await prepareGenerateParams({ data: body, referenceImageFields: [] });
  delete params.cloudModel;
  delete params.cloudModelIsShippedDefault;
  const localParams = local ? resolveLocalImageModel(settings, params) : null;
  Object.assign(params, tags);
  return enqueueJob({ kind: 'image', ...(owner ? { owner } : {}), params: { ...(cloud?.jobParams || {}), ...params,
    ...(localParams ? { pythonPath: localParams.pythonPath, modelId: localParams.selectedModel.id } : {}) } });
}
