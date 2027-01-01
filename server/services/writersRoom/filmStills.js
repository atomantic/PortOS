/**
 * Film stills batch (#24606): one queued Image Gen still per Film shot.
 *
 * Each is tagged `filmShot = { workId, draftId, shotId }` so the film take hook files
 * the finished still back onto its shot as a TAKE note.
 *
 * The confirm panel previews first (nothing is queued), then queues the same
 * shots on the same renderer. Both refuse a draft that changed since the panel
 * read it. A shot that had no picture when it was queued is tagged
 * `onlyWithoutTake`, so a picture that lands on it meanwhile is never joined by
 * a second, unasked-for take: the still then stays in the gallery only.
 *
 * A shot whose still is already queued or rendering is left out of the "without a picture"
 * selection and refused per shot when named explicitly, so pressing the batch twice never
 * renders (or bills) a shot twice. Failed stills are listed with their error, and the work's
 * queued stills can be canceled and its failed ones retried as a group.
 */
import { createHash } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { frameSize, generationFrame } from '../../lib/film/filmFrame.js';
import { filmDefaultTake, filmScript, hasUsableFilmPicture, stableFilmShotIds } from '../../lib/film/filmScript.js';
import { shotEndFrame } from '../../lib/film/shotFrames.js';
import { composeShotPrompt, scriptShotPrompt, shotMotionText } from '../../lib/film/filmShotPrompt.js';
import { filmShotCamera } from '../../lib/film/camera/filmCameraSetups.js';
import { IMAGE_GEN_MODE } from '../../lib/generationModes.js';
import { isEditCapableMode, maxInputImages } from '../../lib/image/imageGenCapabilities.js';
import { fitLocalImageSize, localImageInputLimits } from '../../lib/localImageInputRules.js';
import { promptAddition } from '../../lib/modelInput.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../lib/pathSafety.js';
import { IMAGE_REFERENCE_REQUEST_LIMIT } from '../../lib/referenceLimits.js';
import { estimateAgyImageCost, estimateGrokImagineCost } from '../../lib/modelPricing.js';
import { buildFalImageRequest } from '../../lib/falImageModels.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { cancelQueuedFilmShotJobs, inFlightFilmShots, listFilmShotJobs, retryFailedFilmShotJobs } from './filmShotJobs.js';

const STILL_ALREADY_RENDERING = 'already rendering';

const fail = (message, status = 422, code = 'FILM_STILLS') => new ServerError(message, { status, code });

/** The text a shot's still is rendered from: the director's saved prompt (#24564), else the script's own wording the shot panel starts from. */
function shotVisual(shot, saved) {
  if (typeof saved === 'string' && saved.trim()) return { text: saved.trim(), composed: false };
  return { text: scriptShotPrompt(shot), composed: true };
}

/**
 * The saved active draft `input` was read from, its parsed script and the shots a take can be filed under.
 * Refuses (409) a draft, or shot settings when `input` names their revision, that changed since
 * the panel read them, and a script with note issues. Shared by the stills and clips batches.
 */
export function checkedFilmScript(work, body, input) {
  const active = work.drafts?.find(draft => draft.id === work.activeDraftVersionId);
  if (active?.id !== input.draftVersionId || active.contentHash !== input.expectedContentHash
      || createHash('sha256').update(body).digest('hex') !== input.expectedContentHash) {
    throw fail('The script changed. Reload the film before rendering.', 409, 'FILM_STILLS_STALE');
  }
  if (input.expectedFinishingRevision !== undefined && (active.finishing?.revision ?? null) !== input.expectedFinishingRevision) {
    throw fail('The shot finishing changed. Reload the film before rendering.', 409, 'FILM_STILLS_STALE');
  }
  const plan = filmScript(body);
  if (plan.issues.length) throw fail(plan.issues[0]);
  return { active, plan, stable: stableFilmShotIds(plan.scenes) };
}

/**
 * One shot as a batch renders it: the prompt the shot panel composes, its labelled additions and the cast's reference sheets.
 * `clip` composes the clip made from the shot's still, which sends the director's motion text when Motion from still is on (#25114).
 * `end` composes the shot's end frame: its own prompt, with the start frame as the first reference.
 *
 * `refine` composes an edit of one of the shot's stills: the instruction as written, with that still as the first reference.
 *
 * `picked` says the references are the director's own. `inputs` names those, the start or end frame and a refine's
 * source for the prompt hash, so a failed render is not retried with files the shot no longer uses.
 */
export function composeFilmShot(work, active, shot, { characters, places, clip = false, end = false, refine = null, motionOverride = null }) {
  const finishing = active.finishing?.shots?.[shot.sceneId];
  const visual = end ? { text: finishing?.endFramePrompt?.trim() ?? '', composed: false } : shotVisual(shot, finishing?.prompt);
  const picked = (clip ? finishing?.clipReferences : finishing?.frameReferences) ?? null;
  const { prompt, additions, references: composedReferences, guideChoices, motion } = composeShotPrompt({
    picked,
    title: work.title, shot, text: visual.text, worldStyle: work.imageStyle?.prompt || '', characters, places, screenTravel: finishing?.screenTravel ?? null,
    // The panel's own inputs: Mirror asks for screen travel the other way, and the shot's effective camera setup.
    mirrored: finishing?.mirror === true, camera: filmShotCamera(active.finishing, shot.sceneId),
    motion: clip ? (motionOverride ?? shotMotionText(shot, finishing)) : null,
  });
  const start = end ? filmDefaultTake(shot, { kind: 'still' })?.filename ?? null : null;
  const lead = refine ? { name: 'Still to refine', filename: refine.source } : start ? { name: 'Start frame', filename: start } : null;
  const bare = refine?.includeReferences === false;
  const references = lead
    ? [{ ...lead, start: true }, ...(bare ? [] : composedReferences.filter((reference) => reference.filename !== lead.filename))] : composedReferences;
  const endFrame = clip ? shotEndFrame(shot, finishing)?.filename ?? null : null;
  return {
    picked: picked !== null,
    inputs: [
      ...(refine ? ['refine', refine.source, ...(bare ? ['bare'] : [])] : []),
      ...(picked && !bare ? ['references', ...picked.map((reference) => reference.filename)] : []),
      ...(end ? ['start', start] : []), ...(endFrame ? ['end', endFrame] : []),
    ],
    shotId: shot.sceneId, number: shot.number, heading: shot.heading, direction: shot.direction,
    hasTake: hasUsableFilmPicture(shot), composed: refine ? false : visual.composed, motion,
    prompt: refine ? refine.instruction : prompt, promptAdditions: refine ? [] : additions,
    referenceFiles: references.map((reference) => reference.filename), references, guideChoices: bare ? [] : guideChoices,
  };
}

const inGallery = (filename) => Boolean(resolveGalleryImage(filename) || resolveImageInputPath(filename));

/** Why `source` is not a still of this shot that can be edited or checked, or null. */
export function filmStillSourceProblem(shot, source) {
  if (!shot.takes.some(take => !take.video && take.filename === source && take.review !== 'rejected')) return 'Choose a still of this shot that is not rejected.';
  return inGallery(source) ? null : 'That still is no longer in the gallery.';
}

/** A render's prompt identity for "Retry failed": the prompt and labelled additions a batch composes for the shot, and any files the director chose for it. */
export const shotPromptHash = ({ prompt, promptAdditions, inputs = [] }) => createHash('sha256')
  .update(JSON.stringify([prompt, promptAdditions, ...(inputs.length ? [inputs] : [])])).digest('hex');

/**
 * The shots a batch renders, each with the prompt the shot panel composes (`composeShotPrompt`),
 * its labelled additions (world style, title, place and cast) and the cast's reference sheets,
 * checked against the saved draft the panel read. `shotIds` absent means every timed shot
 * without a picture that is not already rendering; a named shot that is already rendering
 * comes back in `skipped` instead of `shots`. A provisional shot has no SHOT note to file a take under.
 */
export function filmStillsPlan(work, body, input, { characters = [], places = [], inFlight = new Set() } = {}) {
  const { active, plan, stable } = checkedFilmScript(work, body, input);
  let shots;
  const skipped = [];
  if (input.shotIds) {
    const byId = new Map(plan.scenes.map(shot => [shot.sceneId, shot]));
    const named = [...new Set(input.shotIds)].map((id) => {
      if (!byId.has(id)) throw fail(`Shot ${id} is no longer in the saved script.`, 409, 'FILM_STILLS_STALE');
      if (!stable.has(id)) throw fail(`Shot ${id} needs its own [[SHOT …]] note before a still can be filed under it.`);
      const shot = byId.get(id);
      if (shot.creditsCard) throw fail(`Shot ${id} is a credits card. Edit its design instead.`);
      return shot;
    });
    shots = named.filter((shot) => {
      if (!inFlight.has(shot.sceneId)) return true;
      skipped.push({ shotId: shot.sceneId, reason: STILL_ALREADY_RENDERING });
      return false;
    });
  } else {
    shots = plan.scenes.filter(shot => !shot.creditsCard && stable.has(shot.sceneId) && !hasUsableFilmPicture(shot) && !inFlight.has(shot.sceneId));
  }
  const end = input.frame === 'end';
  if (end) for (const shot of shots) {
    if (!filmDefaultTake(shot, { kind: 'still' })) throw fail(`Shot ${shot.sceneId} needs a start frame before its end frame.`, 422, 'FILM_END_FRAME_NO_START');
    if (!active.finishing?.shots?.[shot.sceneId]?.endFramePrompt) throw fail('Describe the end frame first.', 422, 'FILM_END_FRAME_UNPROMPTED');
  }
  const refine = input.refine ?? null;
  if (refine) for (const shot of shots) {
    const problem = filmStillSourceProblem(shot, refine.source);
    if (problem) throw fail(problem, 422, 'FILM_REFINE_SOURCE');
  }
  return {
    draftId: active.id,
    end,
    refine,
    frame: frameSize(generationFrame(active.finishing?.frame)),
    negativePrompt: work.imageStyle?.negativePrompt || '',
    houseRules: input.houseRules,
    skipped,
    shots: shots.map(shot => ({ ...composeFilmShot(work, active, shot, { characters, places, end, refine }), ...(end ? { endExpectation: endFrameExpectation(active, shot) } : {}) })),
  };
}

/** The renderer the user chose (or the install default), refused unless it can queue a text-to-image render. */
async function resolveStillsTarget(settings, { mode = null, model = null }) {
  const [{ resolveQueueableImage }, { selectLocalImageModelFromSettings }] = await Promise.all([
    import('../imageGen/queueableParams.js'), import('../imageGen/prepareParams.js'),
  ]);
  // Film has no render-target pin: an unpinned request renders on the install's Image Gen default.
  const { mode: resolvedMode, localModel: local, cloud } = await resolveQueueableImage(settings, {
    mode, model: mode === IMAGE_GEN_MODE.LOCAL ? null : model, needsInputImages: false,
    pickLocalModel: (inherited) => selectLocalImageModelFromSettings(settings, model || undefined, undefined, inherited),
  }, { allowExternal: false, message: 'Choose a queueable image renderer for Film stills', status: 400, code: 'FILM_STILLS_RENDERER' });
  return { mode: resolvedMode, local, cloud, model: local?.id || cloud?.modelId || null };
}

/** USD per still on a lane priced per image, else null (local and subscription lanes). */
function perImageUsd({ mode, cloud }) {
  const usd = mode === IMAGE_GEN_MODE.GROK ? estimateGrokImagineCost(cloud?.modelId, { images: 1 })
    : mode === IMAGE_GEN_MODE.AGY ? estimateAgyImageCost(cloud?.modelId, { images: 1 })
      : mode === IMAGE_GEN_MODE.FAL ? buildFalImageRequest({ modelId: cloud?.modelId, prompt: 'still' })?.estimatedCostUsd
        : null;
  return Number.isFinite(usd) && usd > 0 ? usd : null;
}

async function loadStillsInput(workId, input) {
  const [{ getWorkWithBody }, { loadWorkCast }, { getSettings }] = await Promise.all([
    import('./local.js'), import('./workCast.js'), import('../settings.js'),
  ]);
  const { manifest, body } = await getWorkWithBody(workId);
  const [{ characters, places }, settings] = await Promise.all([loadWorkCast(workId), getSettings()]);
  const inFlight = await inFlightFilmShots(workId, 'image');
  const plan = filmStillsPlan(manifest, body, input, { characters, places, inFlight });
  const target = await resolveStillsTarget(settings, input);
  if (plan.refine && !referenceCapacity(target)) {
    throw fail('This renderer takes no input image, so it cannot edit a still. Choose another renderer.', 422, 'FILM_REFINE_UNSUPPORTED');
  }
  return { plan, target, settings };
}

/** How many reference images one still takes on this renderer; 0 for one that takes none. */
function referenceCapacity({ mode, local, cloud }) {
  if (!isEditCapableMode(mode)) return 0;
  if (mode === IMAGE_GEN_MODE.LOCAL) return localImageInputLimits(local).maxReferences;
  return Math.min(maxInputImages(mode, cloud?.modelId) ?? IMAGE_REFERENCE_REQUEST_LIMIT, IMAGE_REFERENCE_REQUEST_LIMIT);
}

/**
 * The cast's sheets this renderer can attach, and the ones it cannot: past its limit, or a file no
 * longer in the gallery. A renderer that takes no references renders without them.
 */
function splitReferences(shot, target) {
  const capacity = referenceCapacity(target);
  const sent = [];
  const skipped = [];
  for (const reference of shot.references) {
    if (!inGallery(reference.filename)) skipped.push({ ...reference, reason: 'missing' });
    else if (sent.length >= capacity) skipped.push({ ...reference, reason: 'unsupported' });
    else sent.push(reference);
  }
  return { sent, skipped };
}

/** Says what the first of several attached pictures is, which a model cannot tell from their order. Null when an end frame or an edit does not lead with its still. */
function leadPictureNote({ end }, sent) {
  if (!sent[0]?.start) return null;
  const lead = end ? 'The first attached image is the start frame of this shot, and this is a later moment of the same shot. Keep everything the text above does not change.'
    : 'The first attached image is the picture to edit. Keep everything the text above does not change.';
  return promptAddition('lead-picture', end ? 'Start frame' : 'Still to refine', sent.length > 1 ? `${lead} The other attached images only show what the people, places and things in it look like.` : lead);
}

/**
 * The request one still is rendered from: the film's source size, the panel's prompt and the cast's reference sheets.
 * Its `filmShot` identity lets Image Gen add the shot's continuity facts (labelled chips and any reference stills
 * that still fit), the same way for the preview and the queued render.
 */
function stillBody(workId, plan, shot, target) {
  const { mode, local, cloud } = target;
  const { sent } = splitReferences(shot, target);
  // A reference chip carries the sheet it attaches, so the preview shows it beside the text additions.
  const lead = leadPictureNote(plan, sent);
  const sheets = sent.map(({ name, filename, start }, index) => ({
    ...promptAddition(`reference-sheet-${index + 1}`, start ? name : `${shot.picked ? 'Reference' : 'Reference sheet'}: ${name}`, `Sent as a reference image with this still: ${filename}`),
    referenceImages: [filename],
  }));
  return {
    mode, ...(local ? { modelId: local.id } : {}), ...(cloud ? { cloudModel: cloud.modelId } : {}),
    ...(local ? fitLocalImageSize(local, plan.frame) : plan.frame),
    prompt: lead ? `${shot.prompt}\n${lead.text}` : shot.prompt, promptAdditions: [...shot.promptAdditions, ...(lead ? [lead] : []), ...sheets],
    ...(sent.length ? { referenceImageFiles: sent.map(reference => reference.filename) } : {}),
    ...(plan.negativePrompt ? { negativePrompt: plan.negativePrompt } : {}),
    filmShot: { workId, draftId: plan.draftId, shotId: shot.shotId, houseRules: plan.houseRules, ...stillKind(plan) },
  };
}

/** The tag fields that say this still is an end frame or an edit, so a retry composes it the same way. */
const stillKind = ({ end, refine }) => ({ ...(end ? { frame: 'end' } : {}), ...(refine ? { refine } : {}) });

/** What the batch would send, per shot, without queueing anything. */
export async function previewFilmStills(workId, input) {
  const { plan, target } = await loadStillsInput(workId, input);
  const { previewImagePrompt } = await import('../imageGen/promptPreview.js');
  const shots = await mapWithConcurrency(plan.shots, 4, async shot => ({
    ...shot,
    skippedReferences: [
      ...splitReferences(shot, target).skipped,
      ...shot.guideChoices.map(({ characterId, name }) => ({ name, filename: characterId, reason: 'ambiguous' })),
    ],
    ...(await previewImagePrompt(stillBody(workId, plan, shot, target))),
  }));
  const usd = perImageUsd(target);
  return {
    draftId: plan.draftId, mode: target.mode, model: target.model, count: shots.length, skipped: plan.skipped,
    perImageUsd: usd, estimateUsd: usd === null ? null : Math.round(usd * shots.length * 10000) / 10000, shots,
  };
}

/** Queue one tagged still per shot. A batch that cannot fit the queue is refused before any still is queued. */
export async function queueFilmStills(workId, input) {
  const { plan, target, settings } = await loadStillsInput(workId, input);
  if (!plan.shots.length) {
    throw fail(plan.skipped.length ? 'Every selected shot is already rendering.' : 'Every shot already has a picture or is rendering.', 409, 'FILM_STILLS_EMPTY');
  }
  const [{ enqueueTaggedImage }, { enqueueMediaBatch }] = await Promise.all([
    import('../catalog/catalogMediaRefinement.js'), import('../mediaJobQueue/admission.js'),
  ]);
  const jobs = await enqueueMediaBatch(plan.shots, {
    noun: 'stills',
    // Stills already queued keep rendering; tell the caller which ones landed.
    partialContext: queued => ({ jobs: queued }),
    enqueue: async (shot) => {
      const filmShot = { workId, draftId: plan.draftId, shotId: shot.shotId, ...stillKind(plan), expected: { promptHash: shotPromptHash(shot), ...shot.endExpectation }, ...(shot.hasTake ? {} : { onlyWithoutTake: true }) };
      const { jobId } = await enqueueTaggedImage(stillBody(workId, plan, shot, target), { settings, local: target.local, cloud: target.cloud, tags: { filmShot } });
      return { jobId, shotId: shot.shotId, ...(plan.end || plan.refine ? { addsTake: true } : {}) };
    },
  });
  console.log(`🎬 Film stills ${workId}: ${jobs.length} queued mode=${target.mode}`);
  return { draftId: plan.draftId, mode: target.mode, model: target.model, jobs };
}

// Choosing another end frame after one was queued makes a failed render of it obsolete, so "Retry failed" leaves it alone.
const endFrameExpectation = (active, shot) => ({ endFrame: shotEndFrame(shot, active.finishing?.shots?.[shot.sceneId])?.filename ?? null });

const stillExpectation = (shot, { work, active, characters, places, filmShot }) => {
  const end = filmShot.frame === 'end';
  const refine = filmShot.refine ?? null;
  // A source that was rejected or removed since no longer matches anything, so it is not sent again.
  if (refine && filmStillSourceProblem(shot, refine.source)) return { promptHash: null };
  return { promptHash: shotPromptHash(composeFilmShot(work, active, shot, { characters, places, end, refine })), ...(end ? endFrameExpectation(active, shot) : {}) };
};

/** This work's stills: see `listFilmShotJobs`. */
export const listFilmStillJobs = workId => listFilmShotJobs(workId, 'image', stillExpectation);

export const cancelQueuedFilmStills = workId => cancelQueuedFilmShotJobs(workId, 'image');

/** Re-queue each shot's newest failed still; a shot with any picture now is skipped, unless the still was its end frame or a refine (see `retryFailedFilmShotJobs`). */
export const retryFailedFilmStills = workId => retryFailedFilmShotJobs(workId, 'image', (shot, { frame, refine }) => frame !== 'end' && !refine && hasUsableFilmPicture(shot), stillExpectation);
