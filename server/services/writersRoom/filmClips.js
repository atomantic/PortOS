/**
 * Film clips batch (#24730): one queued Video Gen clip per Film shot that has a still and no clip.
 *
 * The sibling of the stills batch (filmStills.js). A shot is eligible when its default take is a still
 * (not rejected), it has no clip take and no clip job for it is queued or rendering; by default only a
 * still marked approved counts. Each job is the request the shot's **Open Video Gen** link builds: the
 * still as the start frame, the prompt the shot panel composes, the film's source size and a length that
 * covers the take seconds the shot plays (its start offset plus its length times its speed), tagged
 * `filmShot` so the film take hook files the clip as a take.
 *
 * The director chooses the renderer lane and model (no default is picked for them). The dialog previews
 * first and nothing is queued until it is confirmed; a lane with no price needs `acceptUnpriced`.
 * Both refuse a draft that changed since the dialog read it. A shot whose failed clip its provider accepted and that can
 * still be collected gets that clip for no new charge instead (#26730); clips of named shots are always new. One batch is capped at FILM_CLIPS_MAX_BATCH
 * shots; the rest are listed as skipped for a second batch.
 */
import { ServerError, failValidation } from '../../lib/errorHandler.js';
import { frameSize, generationFrame } from '../../lib/film/filmFrame.js';
import { FILM_CLIPS_MAX_BATCH, FILM_CLIP_LANES } from '../../lib/film/filmClipLanes.js';
import { filmDefaultTake, hasUsableFilmClip, isRejectedFilmTake } from '../../lib/film/filmScript.js';
import { filmShotSourceWindow } from '../../lib/film/retime/shotSourceWindow.js';
import { FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_IMAGE_VIDEO_MODELS, getFalVideoModel } from '../../lib/falVideoModels.js';
import { GEMINI_OMNI_WEB_MODEL, geminiWebRendersCanvas } from '../../lib/geminiWebVideo.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel, googleShotRequestFields } from '../../lib/googleVideoModels.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL, getHiggsfieldVideoModel, higgsfieldShotRequestFields, higgsfieldVideoClipQuote } from '../../lib/higgsfieldVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, estimateRunwayVideoCostUsd, getRunwayVideoModel } from '../../lib/runwayVideoModels.js';
import { VIVIX_DEFAULT_VIDEO_MODEL, getVivixVideoModel, vivixShotRequestFields, vivixVideoClipQuote } from '../../lib/video/vivixVideoModels.js';
import { VIDEO_GEN_MODE } from '../../lib/generationModes.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import {
  falSceneTake, falTakeRequestFields, googleSceneTake, grokCoverage, higgsfieldSceneTake, runwaySceneTake, vivixSceneTake, runwayTakeRequestFields,
} from '../../lib/musicVideo/musicVideoShotTiming.js';
import { clipStartFrameIsGuide, musicVideoClipReferenceCapacity } from '../../lib/musicVideo/musicVideoConditioning.js';
import { sceneEndFramePlan, sceneEndFrameRequestFields } from '../../lib/musicVideo/musicVideoEndFrame.js';
import { promptAddition } from '../../lib/modelInput.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../lib/pathSafety.js';
import { shotEndFrame } from '../../lib/film/shotFrames.js';
import { filmClipRecipeSchema } from '../../lib/film/filmShotTagValidation.js';
import { FILM_SHOT_PROMPT_MAX } from '../../lib/film/shotEffectsValidation.js';
import { shotMotionText } from '../../lib/film/filmShotPrompt.js';
import { framesCoveringShot, fpsOptionsForModel, nearestOption } from '../../lib/video/videoFrameOptions.js';
import { generateBodySchema } from '../../lib/video/videoGenValidation.js';
import { checkedFilmScript, composeFilmShot, shotPromptHash } from './filmStills.js';
import {
  cancelQueuedFilmShotJobs, collectableFilmShotJobs, draftLineage, expectationChanged, isInFlight, listFilmShotJobs, retryFailedFilmShotJobs, workFilmJobs,
} from './filmShotJobs.js';

const fail = (message, status = 422, code = 'FILM_CLIPS') => new ServerError(message, { status, code });

const LOCAL_CLIP_FPS = 24;
const LANE_LABELS = Object.freeze({
  local: 'Local', grok: 'Grok', gemini: GEMINI_OMNI_WEB_MODEL.label, fal: 'fal.ai', runway: 'Runway', higgsfield: 'Higgsfield', google: 'Google Veo', vivix: 'Vivix',
});
const round4 = value => Math.round(value * 1e4) / 1e4;
/**
 * The take length a new clip must cover for `shot` under the draft's finishing, and why it differs from the shot's own
 * length. `renderedRate` marks a retimed shot that needs no more than its length, where a longer clip is the renderer's
 * doing and `rendererReason` says so instead.
 */
function clipNeed(shot, finishing) {
  const window = filmShotSourceWindow(shot, finishing?.shots?.[shot.sceneId]);
  const rate = window.rate === 1 ? null : `${Math.round(window.rate * 100) / 100}x`;
  const why = [
    rate && `plays at ${rate}`,
    window.startSec > 0 ? `starts ${Math.round(window.startSec * 100) / 100} s into its clip` : null,
  ].filter(Boolean);
  const seconds = window.requiredEndSec;
  return {
    seconds,
    ...(why.length ? { lengthReason: `this shot ${why.join(' and ')}` } : {}),
    ...(rate && seconds <= shot.endSec - shot.startSec + 1e-6 ? { renderedRate: rate } : {}),
  };
}

function rendererReason(target, seconds, clipSec, rate) {
  const kind = laneTake(target, 0.01).clipSec === clipSec ? 'shortest' : 'closest';
  return `it is the renderer's ${kind} length for the ${seconds} s this shot needs at ${rate}`;
}

/** Whether the lane renders the identical clip for both needed lengths; false when that cannot be told. */
export async function sameFilmClipOrder({ lane, model = null }, seconds, otherSeconds) {
  const { getVideoModels } = await import('../../lib/mediaModels.js');
  try {
    const localModel = lane === VIDEO_GEN_MODE.LOCAL ? getVideoModels().find(candidate => candidate.id === model) : null;
    const target = { lane, localModel, modelId: resolveLaneModel(lane, model, getVideoModels()) };
    const one = laneTake(target, seconds);
    const other = laneTake(target, otherSeconds);
    return other.clipSec !== null && other.clipSec + 1e-6 >= otherSeconds
      && JSON.stringify([one.fields, one.clipSec]) === JSON.stringify([other.fields, other.clipSec]);
  } catch {
    return false;
  }
}
// Video Gen takes at most this many pixels on an edge; a larger film frame keeps its aspect at the limit.
const MAX_CLIP_EDGE = 2048;
function clipSize({ width, height }) {
  const scale = Math.min(1, MAX_CLIP_EDGE / Math.max(width, height));
  return scale === 1 ? { width, height } : { width: Math.round(width * scale / 2) * 2, height: Math.round(height * scale / 2) * 2 };
}

// A clip starts from the still, so the cast's automatic sheets (a still's inputs) are not carried: only references picked for the clip are.
const clipReferencesOnly = ({ referenceFiles, references, picked, ...shot }) => ({ ...shot, references: picked ? references : [] });

// The clip as composed, plus the saved choice that changes its request: a failed clip queued without it is not retried.
function composeFilmClip(work, active, shot, cast, motionOverride = null) {
  const composed = composeFilmShot(work, active, shot, { ...cast, clip: true, motionOverride });
  const startFrameLayout = active.finishing?.shots?.[shot.sceneId]?.startFrameLayout === true;
  return startFrameLayout ? { ...composed, startFrameLayout, inputs: [...composed.inputs, 'layout'] } : composed;
}

// Resolve against the saved shot for both preview and submit. A missing selection must never silently use another take.
function startFrame(shot, filename) {
  return filename
    ? shot.takes.find(take => !take.video && take.filename === filename && !isRejectedFilmTake(take))
    : filmDefaultTake(shot, { kind: 'still' });
}

function skipReason(shot, { stable, rendering, onlyApproved, allowExistingClip = false, startStill }) {
  if (shot.creditsCard) return 'is a credits card';
  if (!stable.has(shot.sceneId)) return 'needs its own [[SHOT]] note before a clip can be filed under it';
  if (rendering.has(shot.sceneId)) return 'a clip is already rendering';
  if (!allowExistingClip && hasUsableFilmClip(shot)) return 'already has a clip';
  const still = startFrame(shot, startStill);
  if (!still && startStill) return 'the selected frame is missing or rejected on this shot';
  if (!still) return shot.takes.some(take => !take.video && isRejectedFilmTake(take)) ? 'its still is rejected' : 'no still yet';
  if (onlyApproved && still.review !== 'approved') return 'its still is not approved';
  if (!resolveGalleryImage(still.filename)) return 'its still is not in the gallery';
  return null;
}

/**
 * The shots a batch queues and the ones it leaves out with the reason, in script order, checked against the
 * saved draft the dialog read. `shotIds` targets specific shots (allowing another clip take on shots that
 * already have a clip); otherwise `fromShot`/`toShot` bound an inclusive range of the script's shots (shots
 * outside it are not mentioned). Past FILM_CLIPS_MAX_BATCH eligible shots the rest are skipped for a second batch.
 */
export function filmClipsPlan(work, body, input, { characters = [], places = [], inFlight = new Set() } = {}) {
  const { active, plan, stable } = checkedFilmScript(work, body, input);
  const eligible = [];
  const skipped = [];
  const onlyApproved = input.onlyApproved !== false;
  if (input.shotIds) {
    const byId = new Map(plan.scenes.map(shot => [shot.sceneId, shot]));
    const named = [...new Set(input.shotIds)].map((id) => {
      if (!byId.has(id)) throw fail(`Shot ${id} is no longer in the saved script.`, 409, 'FILM_STILLS_STALE');
      return byId.get(id);
    });
    for (const shot of named) {
      const reason = skipReason(shot, { stable, rendering: inFlight, onlyApproved, allowExistingClip: true, startStill: input.startStill });
      if (reason) skipped.push({ shotId: shot.sceneId, reason });
      else eligible.push(shot);
    }
  } else {
    const order = plan.scenes.map(shot => shot.sceneId);
    const bound = (id, fallback) => {
      if (id === undefined) return fallback;
      const at = order.indexOf(id);
      if (at < 0) throw fail(`Shot ${id} is no longer in the saved script.`, 409, 'FILM_STILLS_STALE');
      return at;
    };
    const from = bound(input.fromShot, 0);
    const to = bound(input.toShot, order.length - 1);
    if (from > to) throw fail('The To shot comes before the From shot. Choose a To shot at or after it.', 422, 'FILM_CLIPS_RANGE');
    for (const [index, shot] of plan.scenes.entries()) {
      if (index < from || index > to) continue;
      const reason = skipReason(shot, { stable, rendering: inFlight, onlyApproved });
      if (reason) skipped.push({ shotId: shot.sceneId, reason });
      else eligible.push(shot);
    }
  }
  const over = eligible.slice(FILM_CLIPS_MAX_BATCH);
  skipped.push(...over.map(shot => ({ shotId: shot.sceneId, reason: `beyond the ${FILM_CLIPS_MAX_BATCH}-clip batch limit; queue another batch` })));
  return {
    draftId: active.id,
    frame: frameSize(generationFrame(active.finishing?.frame)),
    houseRules: input.houseRules,
    pinnedStill: Boolean(input.startStill),
    motionOverride: input.motionOverride,
    skipped,
    shots: eligible.slice(0, FILM_CLIPS_MAX_BATCH).map(shot => ({
      ...clipReferencesOnly(composeFilmClip(work, active, shot, { characters, places }, input.motionOverride)),
      motionSource: input.motionOverride ?? shotMotionText(shot, active.finishing?.shots?.[shot.sceneId]),
      hasClip: hasUsableFilmClip(shot),
      ...clipNeed(shot, active.finishing),
      still: startFrame(shot, input.startStill).filename,
      endFrame: shotEndFrame(shot, active.finishing?.shots?.[shot.sceneId])?.filename ?? null,
    })),
  };
}

// The catalog row a lane renders on and why a model cannot start a clip from a still.
function resolveLaneModel(lane, model, installModels) {
  const missing = label => fail(`${label} is not a ${LANE_LABELS[lane]} image-to-video model`, 422, 'FILM_CLIPS_MODEL');
  switch (lane) {
    case VIDEO_GEN_MODE.FAL: {
      const row = getFalVideoModel(model || FAL_DEFAULT_IMAGE_VIDEO_MODEL);
      if (!row || !FAL_IMAGE_VIDEO_MODELS.some(candidate => candidate.id === row.id)) throw missing(model);
      return row.id;
    }
    case VIDEO_GEN_MODE.RUNWAY: {
      const row = getRunwayVideoModel(model || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL);
      if (!row) throw missing(model);
      return row.id;
    }
    case VIDEO_GEN_MODE.HIGGSFIELD: {
      const row = getHiggsfieldVideoModel(model || HIGGSFIELD_DEFAULT_VIDEO_MODEL);
      if (!row?.endpoints.image) throw missing(model);
      return row.id;
    }
    case VIDEO_GEN_MODE.GOOGLE: {
      const row = getGoogleVideoModel(model || GOOGLE_DEFAULT_VIDEO_MODEL);
      if (!row) throw missing(model);
      return row.id;
    }
    case VIDEO_GEN_MODE.VIVIX: {
      const row = getVivixVideoModel(model || VIVIX_DEFAULT_VIDEO_MODEL);
      if (!row) throw missing(model);
      return row.id;
    }
    case VIDEO_GEN_MODE.LOCAL: {
      if (!model) throw fail('Choose a local video model for Film clips', 400, 'FILM_CLIPS_MODEL');
      const row = installModels.find(candidate => candidate.id === model);
      if (!row?.supportedModes?.includes('image')) throw fail(`${model} is not a local image-to-video model on this install`, 422, 'FILM_CLIPS_MODEL');
      return row.id;
    }
    default: return null;
  }
}

/** The renderer the director chose, refused when its lane is unusable on this install or its model cannot start from a still. */
async function resolveClipTarget(settings, { lane, model = null }) {
  if (!FILM_CLIP_LANES.includes(lane)) throw fail('Choose a video renderer for Film clips', 400, 'FILM_CLIPS_LANE');
  const [{ isVideoModeUsable }, { getVideoModels }] = await Promise.all([import('../videoGen/modes.js'), import('../../lib/mediaModels.js')]);
  if (!isVideoModeUsable(settings, lane)) throw fail(`${LANE_LABELS[lane]} video is not enabled on this install`, 409, 'FILM_CLIPS_LANE');
  const localModel = lane === VIDEO_GEN_MODE.LOCAL ? getVideoModels().find(candidate => candidate.id === model) : null;
  return { lane, modelId: resolveLaneModel(lane, model, getVideoModels()), localModel };
}

/**
 * What one clip of `seconds` costs and sends on the chosen lane: the provider-named request fields, the
 * length it renders (`clipSec`), whether that covers the shot and its list price (null when the lane has none).
 * The hosted lanes size and price a shot with the same takes the Music Video shot card uses.
 */
function laneTake(target, seconds) {
  const scene = { startSec: 0, endSec: seconds };
  switch (target.lane) {
    case VIDEO_GEN_MODE.FAL: {
      const take = falSceneTake({ scene, videoSettings: { falModelId: target.modelId } });
      return { fields: falTakeRequestFields(take), clipSec: take.seconds, costUsd: take.costUsd };
    }
    case VIDEO_GEN_MODE.RUNWAY: {
      const take = runwaySceneTake({ scene, videoSettings: { runwayModelId: target.modelId } });
      return { fields: runwayTakeRequestFields(take), clipSec: take.seconds, resolution: take.resolution, costUsd: take.costUsd };
    }
    case VIDEO_GEN_MODE.GOOGLE: {
      const take = googleSceneTake({ scene, videoSettings: { googleModelId: target.modelId } });
      return { fields: googleShotRequestFields({ googleModelId: target.modelId }, seconds), clipSec: take.seconds, costUsd: take.costUsd };
    }
    case VIDEO_GEN_MODE.HIGGSFIELD: {
      const settings = { higgsfieldModelId: target.modelId };
      const take = higgsfieldSceneTake({ scene, videoSettings: settings });
      // Over the family's longest clip: no length covers it, and the take above is unpriced.
      if (take.seconds === null) {
        throw fail(`${getHiggsfieldVideoModel(target.modelId).label} takes at most ${getHiggsfieldVideoModel(target.modelId).duration.max} seconds`, 422, 'FILM_CLIPS_TOO_LONG');
      }
      return { fields: higgsfieldShotRequestFields(settings, seconds), clipSec: take.seconds, resolution: take.resolution, costUsd: take.costUsd };
    }
    case VIDEO_GEN_MODE.VIVIX: {
      const settings = { vivixModelId: target.modelId };
      const take = vivixSceneTake({ scene, videoSettings: settings });
      if (take.seconds === null) throw fail(`${getVivixVideoModel(target.modelId).label} takes at most ${getVivixVideoModel(target.modelId).duration.max} seconds`, 422, 'FILM_CLIPS_TOO_LONG');
      return { fields: vivixShotRequestFields(settings, seconds), clipSec: take.seconds, resolution: take.resolution, costUsd: take.costUsd };
    }
    case VIDEO_GEN_MODE.GEMINI:
      return { fields: {}, clipSec: GEMINI_OMNI_WEB_MODEL.clipSeconds, costUsd: null };
    case VIDEO_GEN_MODE.GROK: {
      const { requestSec, needsSplit } = grokCoverage(seconds);
      return { fields: { grokDuration: requestSec }, clipSec: needsSplit ? null : requestSec, costUsd: null };
    }
    default: {
      const fps = nearestOption(LOCAL_CLIP_FPS, fpsOptionsForModel(target.localModel));
      const fit = framesCoveringShot(target.localModel, fps, seconds);
      return { fields: { modelId: target.modelId, numFrames: fit?.frames, fps }, clipSec: fit?.covers ? fit.frames / fps : null, costUsd: 0 };
    }
  }
}

/** What a clip of this planned shot is rendered for; a failed clip with another record no longer fits the shot. */
const plannedExpectation = shot => ({ seconds: shot.seconds, still: shot.still, promptHash: shotPromptHash(shot) });

// The catalog row that says which extra pictures the lane's model takes.
function laneModel({ lane, modelId, localModel }) {
  switch (lane) {
    case VIDEO_GEN_MODE.FAL: return getFalVideoModel(modelId);
    case VIDEO_GEN_MODE.RUNWAY: return getRunwayVideoModel(modelId);
    case VIDEO_GEN_MODE.HIGGSFIELD: return getHiggsfieldVideoModel(modelId);
    case VIDEO_GEN_MODE.GOOGLE: return getGoogleVideoModel(modelId);
    case VIDEO_GEN_MODE.VIVIX: return getVivixVideoModel(modelId);
    default: return localModel;
  }
}

// Why a saved "layout only" choice does not reach this clip, or null when it was not chosen or is sent.
function layoutSkippedReason(asked, lane, references) {
  if (!asked) return null;
  if (lane !== VIDEO_GEN_MODE.GROK) return 'Only Grok can use the start frame for layout only';
  return references ? null : 'Grok needs a clip reference to use the start frame for layout only';
}

/**
 * The end frame and picked references this model takes beside the start frame, as request fields and labelled chips,
 * with what stays behind and why. A shot renders without them rather than being refused. The end frame goes first where
 * a model cannot send both.
 */
function clipPictures(shot, target) {
  const { lane, modelId } = target;
  const model = laneModel(target);
  const scene = { endImageId: shot.endFrame };
  const options = {
    backend: lane, mode: 'image', localRuntime: model?.runtime ?? null,
    falModelId: modelId, runwayModelId: modelId, googleModelId: modelId, higgsfieldModelId: modelId, vivixModelId: modelId,
  };
  const endPlan = sceneEndFramePlan(scene, options);
  const endMissing = endPlan.used && !resolveGalleryImage(shot.endFrame);
  const endUsed = endPlan.used && !endMissing;
  const layoutAsked = shot.startFrameLayout === true;
  // A local first-and-last-frame render takes no other pictures.
  const capacity = endUsed && lane === VIDEO_GEN_MODE.LOCAL ? 0
    : musicVideoClipReferenceCapacity(lane, model, { endFrame: endUsed, startFrameLayout: layoutAsked });
  const sent = [];
  const skippedReferences = [];
  for (const reference of shot.references) {
    if (reference.filename === shot.still) continue;
    // A clip request takes gallery files only; a still also takes the reference store's.
    if (!resolveGalleryImage(reference.filename)) skippedReferences.push({ ...reference, reason: resolveImageInputPath(reference.filename) ? 'stills-only' : 'missing' });
    else if (sent.length >= capacity) skippedReferences.push({ ...reference, reason: 'unsupported' });
    else sent.push(reference);
  }
  const layoutSkipped = layoutSkippedReason(layoutAsked, lane, sent.length);
  const layout = layoutAsked && !layoutSkipped;
  return {
    fields: {
      ...(endUsed ? sceneEndFrameRequestFields(scene, options) : {}), ...(sent.length ? { referenceImageFiles: sent.map(reference => reference.filename) } : {}),
      ...(layout ? { grokOpening: 'layout' } : {}),
    },
    chips: [
      ...(layout ? [{ ...promptAddition('start-frame-layout', 'Start frame for layout only', `Sent as the first reference, for place and blocking only: ${shot.still}`), referenceImages: [shot.still] }] : []),
      ...(endUsed ? [{ ...promptAddition('end-frame', 'End frame', `Sent as the last picture of this clip: ${shot.endFrame}`), referenceImages: [shot.endFrame] }] : []),
      ...sent.map(({ name, filename }, index) => ({
        ...promptAddition(`reference-sheet-${index + 1}`, `Reference: ${name}`, `Sent as a reference image with this clip: ${filename}`), referenceImages: [filename],
      })),
    ],
    skippedReferences,
    endFrameSkipped: endMissing ? 'The end frame is not in the gallery' : endPlan.reason,
    layoutSkipped,
    startFrameGuides: clipStartFrameIsGuide({ backend: lane, model, references: sent.length, startFrameLayout: layout }),
  };
}

/** The clip's price with the extra pictures it sends: Runway and Vivix charge for them and Higgsfield renders references on a dearer route. */
function priceWithPictures({ lane, modelId }, take, { references, endFrame }) {
  const quote = { modelId, seconds: take.clipSec, resolution: take.resolution };
  if (!references && !endFrame) return take.costUsd;
  if (lane === VIDEO_GEN_MODE.RUNWAY) return estimateRunwayVideoCostUsd({ ...quote, inputImages: 1 + references + (endFrame ? 1 : 0) });
  if (references && lane === VIDEO_GEN_MODE.HIGGSFIELD) return higgsfieldVideoClipQuote({ ...quote, route: 'reference' })?.costUsd ?? null;
  if (references && lane === VIDEO_GEN_MODE.VIVIX) return vivixVideoClipQuote({ ...quote, referenceImages: 1 + references })?.costUsd ?? null;
  return take.costUsd;
}

/** The request one clip is rendered from, shaped like the Video Gen form's, plus its price and length. */
function clipRequest(plan, shot, target, workId) {
  let take;
  try {
    take = laneTake(target, shot.seconds);
  } catch (err) {
    return { refused: err.message };
  }
  if (take.clipSec === null || take.clipSec < shot.seconds - 1e-6) {
    return { refused: `longer than one ${LANE_LABELS[target.lane]} clip can cover (${shot.seconds} s)` };
  }
  if (target.lane === VIDEO_GEN_MODE.GEMINI && !geminiWebRendersCanvas(null, plan.frame.width, plan.frame.height)) {
    return { refused: 'Gemini needs a 16:9 or 9:16 source. Enable widescreen capture in Project or choose another renderer' };
  }
  const { fields, chips, ...pictures } = clipPictures(shot, target);
  const promptAdditions = [...shot.promptAdditions, ...chips];
  const recipe = filmClipRecipeSchema.safeParse({
    lane: target.lane, model: target.modelId, startStill: shot.still,
    motion: shot.motionSource?.length <= FILM_SHOT_PROMPT_MAX && shot.motionSource.trim() ? shot.motionSource : null,
    references: fields.referenceImageFiles ?? [], endFrame: fields.lastImageFile ?? null, layout: fields.grokOpening === 'layout',
    houseRules: plan.houseRules !== false, ...clipSize(plan.frame), clipSec: take.clipSec,
  });
  const body = {
    backend: target.lane, mode: 'image', sourceImageFile: shot.still,
    prompt: shot.prompt, ...(promptAdditions.length ? { promptAdditions } : {}),
    ...clipSize(plan.frame),
    ...take.fields,
    ...fields,
    filmShot: {
      workId, draftId: plan.draftId, shotId: shot.shotId, houseRules: plan.houseRules,
      ...(recipe.success ? { clipRecipe: recipe.data } : {}),
      ...(plan.pinnedStill ? { pinnedStill: true } : {}), ...(plan.motionOverride !== undefined ? { motionOverride: plan.motionOverride } : {}), expected: plannedExpectation(shot),
    },
  };
  const parsed = generateBodySchema.safeParse(body);
  if (!parsed.success) failValidation(parsed);
  const costUsd = priceWithPictures(target, take, { references: fields.referenceImageFiles?.length ?? 0, endFrame: Boolean(fields.lastImageFile) });
  return { body: parsed.data, costUsd, clipSec: take.clipSec, ...pictures };
}

async function loadClipsInput(workId, input) {
  const [{ getWorkWithBody }, { loadWorkCast }, { getSettings }] = await Promise.all([
    import('./local.js'), import('./workCast.js'), import('../settings.js'),
  ]);
  const { manifest, body } = await getWorkWithBody(workId);
  const [{ characters, places }, settings, jobs] = await Promise.all([loadWorkCast(workId), getSettings(), workFilmJobs(workId, 'video')]);
  const inFlight = new Set(jobs.filter(isInFlight).map(job => job.params.filmShot.shotId));
  const plan = filmClipsPlan(manifest, body, input, { characters, places, inFlight });
  const target = await resolveClipTarget(settings, input);
  // A shot this lane cannot cover moves from the queue list to the skipped list, so the count the director confirms is the count queued.
  const planned = new Map(plan.shots.map(shot => [shot.shotId, shot]));
  const lineage = draftLineage(manifest.drafts || [], plan.draftId);
  const accepted = input.shotIds ? new Map() : await collectableFilmShotJobs(jobs, ({ params: { filmShot } }) => lineage.includes(filmShot.draftId)
    && filmShot.motionOverride === undefined && planned.has(filmShot.shotId) && !expectationChanged(filmShot.expected, plannedExpectation(planned.get(filmShot.shotId))));
  const shots = [];
  const collect = [];
  for (const shot of plan.shots) {
    if (accepted.has(shot.shotId)) {
      collect.push({ shotId: shot.shotId, heading: shot.heading, direction: shot.direction, job: accepted.get(shot.shotId) });
      continue;
    }
    const request = clipRequest(plan, shot, target, workId);
    if (request.refused) plan.skipped.push({ shotId: shot.shotId, reason: request.refused });
    else {
      const { renderedRate, ...queued } = shot;
      const longer = renderedRate && request.clipSec > shot.seconds + 1e-6;
      shots.push({ ...queued, ...request, ...(longer ? { lengthReason: rendererReason(target, shot.seconds, request.clipSec, renderedRate) } : {}) });
    }
  }
  return { plan: { ...plan, shots, collect }, target };
}

const totalUsd = shots => (shots.some(shot => shot.costUsd === null) ? null : round4(shots.reduce((sum, shot) => sum + shot.costUsd, 0)));

/** What the batch would send, per shot, with its price, the paid clips it would `collect` and the shots it leaves out; nothing is queued. */
export async function previewFilmClips(workId, input) {
  const { plan, target } = await loadClipsInput(workId, input);
  const { previewVideoPrompt } = await import('../videoGen/promptPreview.js');
  // Show the dimensions of the actual request, including the source viewport and the edge limit.
  const shots = await mapWithConcurrency(plan.shots, 4, async ({ body, ...shot }) => ({
    ...shot, ...(await previewVideoPrompt(body)), width: body.width, height: body.height,
  }));
  const unpriced = shots.filter(shot => shot.costUsd === null).length;
  return {
    draftId: plan.draftId, lane: target.lane, model: target.modelId, count: shots.length, skipped: plan.skipped,
    collect: plan.collect.map(({ job: _job, ...shot }) => shot),
    maxBatch: FILM_CLIPS_MAX_BATCH, unpriced, estimateUsd: shots.length ? totalUsd(shots) : 0, shots,
  };
}

/** Queue one tagged clip per shot, or check its accepted clip again. A batch the queue cannot hold, or an unpriced one nobody accepted, is refused before any clip is queued. */
export async function queueFilmClips(workId, input) {
  const { plan, target } = await loadClipsInput(workId, input);
  if (!plan.shots.length && !plan.collect.length) {
    const single = input.shotIds && plan.skipped.length === 1 ? plan.skipped[0] : null;
    throw fail(single ? `Shot ${single.shotId}: ${single.reason}.` : 'No shot has an approved still waiting for a clip.', 409, 'FILM_CLIPS_EMPTY');
  }
  if (totalUsd(plan.shots) === null && input.acceptUnpriced !== true) {
    throw fail(`${LANE_LABELS[target.lane]} has no price for these clips. Confirm that you accept an unpriced batch.`, 409, 'FILM_CLIPS_PRICE_UNKNOWN');
  }
  const [{ submitVideoGenJob }, { enqueueMediaBatch }, { retryMediaJob }] = await Promise.all([
    import('../videoGen/submitJob.js'), import('../mediaJobQueue/admission.js'), import('../mediaJobRetry/retryMediaJob.js'),
  ]);
  const jobs = await enqueueMediaBatch([...plan.collect, ...plan.shots], {
    noun: 'clips',
    enqueue: async shot => ({ jobId: (await (shot.job ? retryMediaJob(shot.job, { collectOnly: true }) : submitVideoGenJob(shot.body, {}))).jobId, shotId: shot.shotId }),
    // Clips already queued keep rendering; tell the caller which ones landed.
    partialContext: queued => ({ jobs: queued }),
  });
  console.log(`🎬 Film clips ${workId}: ${plan.shots.length} queued lane=${target.lane}, ${plan.collect.length} collected`);
  return { draftId: plan.draftId, lane: target.lane, model: target.modelId, collected: plan.collect.length, jobs };
}

// An extension job stands while the take it was made from does; a clip render while its inputs do.
const clipExpectation = (shot, { work, active, characters, places, filmShot }) => (filmShot.expected?.extendedFrom ? {
  extendedFrom: shot.takes.find(take => take.video && take.filename === filmShot.expected.extendedFrom && take.review !== 'rejected')?.filename,
} : {
  seconds: clipNeed(shot, active.finishing).seconds,
  still: startFrame(shot, filmShot.pinnedStill ? filmShot.expected?.still : undefined)?.filename,
  promptHash: shotPromptHash(composeFilmClip(work, active, shot, { characters, places }, filmShot.motionOverride)),
});

/** This work's clips: see `listFilmShotJobs`. */
export const listFilmClipJobs = workId => listFilmShotJobs(workId, 'video', clipExpectation);

export const cancelQueuedFilmClips = workId => cancelQueuedFilmShotJobs(workId, 'video');

/**
 * Re-queue each shot's failed clip, an accepted render that can still be collected first; a shot that has a usable (not rejected) clip take now is skipped (see `retryFailedFilmShotJobs`),
 * as is one whose clip prompt changed since (an edited motion text or visual prompt, or Motion from still switched).
 */
export const retryFailedFilmClips = workId => retryFailedFilmShotJobs(workId, 'video', hasUsableFilmClip, clipExpectation);

/** The recorded prompt of one saved take, with a retry draft only when its original clip inputs can still be prepared. */
export async function getFilmClipProvenance(workId, shotId, filename) {
  const [{ getWorkWithBody }, { getHistoryItem, readHistorySnapshot }, { getJob }] = await Promise.all([
    import('./local.js'), import('../videoGen/history.js'), import('../mediaJobQueue/index.js'),
  ]);
  const { manifest, body } = await getWorkWithBody(workId);
  const active = manifest.drafts.find(draft => draft.id === manifest.activeDraftVersionId);
  const { plan } = checkedFilmScript(manifest, body, { draftVersionId: active.id, expectedContentHash: active.contentHash });
  const shot = plan.scenes.find(item => item.sceneId === shotId);
  if (!shot?.takes.some(take => take.video && take.filename === filename)) throw fail('That clip is not a saved take on this shot.', 404);
  const unavailable = { model: null, prompt: null, sentPrompt: null, retry: null, retryBlocked: 'No verified generated render provenance is recorded for this take.' };
  const stem = filename.replace(/\.[^.]+$/, '');
  let row = await getHistoryItem(stem);
  const canonical = Boolean(row);
  // A canonical history ID wins over a duplicate filename elsewhere. An existing ID pointing at
  // another file is not authority to read that other row, nor to fall back to a filename alias.
  if (row && (row.id !== stem || row.filename !== filename)) return unavailable;
  if (!row) {
    const candidates = (await readHistorySnapshot()).filter(item => item.filename === filename);
    if (candidates.length !== 1) return unavailable;
    const candidate = candidates[0];
    row = candidate.id ? await getHistoryItem(candidate.id) : null;
    if (!row || row.id !== candidate.id || row.filename !== filename) return unavailable;
  }
  if (row.source === 'upload' || !row.modelId) return unavailable;

  const job = getJob(row.id);
  const tag = job?.params?.filmShot;
  // No shot check: a split or "Use in shot" lists one clip on several shots of the work.
  const matches = candidate => candidate?.workId === workId && draftLineage(manifest.drafts, active.id).includes(candidate.draftId);
  const archived = job?.id === row.id && job.status === 'completed' && job.result?.filename === filename
    && (!job.result.generationId || job.result.generationId === row.id) && matches(tag) ? job : null;
  const stored = matches(row.filmClipProvenance) && row.filmClipProvenance.historyId === row.id && row.filmClipProvenance.filename === filename ? row.filmClipProvenance : null;
  // Explicit conflicting Film provenance takes precedence over a name match, and a noncanonical
  // filename match needs corroborating origin evidence. Exact canonical legacy history can still
  // describe its own recorded prompt when the bounded job archive is no longer available.
  if ((tag && !archived) || (row.filmClipProvenance && !stored) || (!canonical && !archived && !stored)) return unavailable;
  let recipe = stored?.recipe ?? archived?.params?.filmShot?.clipRecipe ?? null;
  // Older plain Grok clips retain the exact source, override and dimensions in the bounded job archive.
  // Do not infer the motion from the assembled provider prompt, or guess at absent reference inputs.
  if (!recipe && archived?.params.mode === 'grok' && tag.motionOverride && tag.expected?.still === row.sourceImageFile
    && !archived.params.referenceImagePaths?.length && !archived.params.castReferences?.length
    && !archived.params.lastImagePath && !archived.params.grokOpening && !row.castReferenceFiles?.length && !row.startFrameLayout) {
    recipe = { lane: 'grok', model: null, motion: tag.motionOverride, startStill: tag.expected.still, references: [], endFrame: null, layout: false,
      houseRules: tag.houseRules !== false, width: archived.params.width, height: archived.params.height, clipSec: archived.params.duration };
  }
  const parsed = filmClipRecipeSchema.safeParse(recipe);
  const actual = parsed.success ? parsed.data : null;
  const result = {
    model: row.modelId, prompt: stored ? stored.prompt : archived?.params?.prompt ?? row.prompt ?? null,
    promptSource: stored || archived?.params?.prompt ? 'render' : 'history', sentPrompt: stored ? stored.sentPrompt : row.sentPrompt ?? null,
    motion: actual?.motion ?? archived?.params?.filmShot?.motionOverride ?? null,
    custom: stored?.custom ?? Boolean(archived?.params?.filmShot?.motionOverride), retry: null,
    retryBlocked: 'The original motion or clip settings were not recorded. Use the regular render controls instead.',
  };
  if (!actual?.motion) return result;
  const input = {
    draftVersionId: active.id, expectedContentHash: active.contentHash, expectedFinishingRevision: active.finishing?.revision ?? null,
    shotIds: [shotId], startStill: actual.startStill, motionOverride: actual.motion, lane: actual.lane, model: actual.model,
    houseRules: actual.houseRules, onlyApproved: false,
  };
  try {
    const { plan: prepared } = await loadClipsInput(workId, input);
    const planned = prepared.shots[0]?.body.filmShot.clipRecipe;
    if (!planned) return { ...result, retryBlocked: prepared.skipped[0]?.reason ?? 'The original clip cannot be prepared now.' };
    const keys = ['lane', 'model', 'startStill', 'references', 'endFrame', 'layout', 'houseRules', 'width', 'height', 'clipSec'];
    if (keys.some(key => JSON.stringify(planned[key]) !== JSON.stringify(actual[key]))) {
      return { ...result, retryBlocked: 'The original clip inputs or render size/length differ from this shot now. Use the regular render controls to choose new inputs.' };
    }
    return { ...result, retry: { lane: actual.lane, model: actual.model, startStill: actual.startStill, motion: actual.motion, houseRules: actual.houseRules, expectedContentHash: active.contentHash, expectedFinishingRevision: active.finishing?.revision ?? null }, retryBlocked: null };
  } catch (error) {
    return { ...result, retryBlocked: error.message || 'The original renderer or frame is unavailable.' };
  }
}
