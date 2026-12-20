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
import { frameSize } from '../../lib/film/filmFrame.js';
import { filmScript, stableFilmShotIds } from '../../lib/film/filmScript.js';
import { composeShotPrompt, scriptShotPrompt } from '../../lib/film/filmShotPrompt.js';
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES } from '../../lib/generationModes.js';
import { isEditCapableMode, maxInputImages } from '../../lib/image/imageGenCapabilities.js';
import { fitLocalImageSize, localImageInputLimits } from '../../lib/localImageInputRules.js';
import { promptAddition } from '../../lib/modelInput.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../lib/pathSafety.js';
import { IMAGE_REFERENCE_REQUEST_LIMIT } from '../../lib/referenceLimits.js';
import { estimateAgyImageCost, estimateGrokImagineCost } from '../../lib/modelPricing.js';
import { buildFalImageRequest } from '../../lib/falImageModels.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';

const MAX_STILL_ERROR_CHARS = 300;
const STILL_ALREADY_RENDERING = 'already rendering';

const fail = (message, status = 422, code = 'FILM_STILLS') => new ServerError(message, { status, code });

/** The text a shot's still is rendered from: the director's saved prompt (#24564), else the script's own wording the shot panel starts from. */
function shotVisual(shot, saved) {
  if (typeof saved === 'string' && saved.trim()) return { text: saved.trim(), composed: false };
  return { text: scriptShotPrompt(shot), composed: true };
}

/**
 * The shots a batch renders, each with the prompt the shot panel composes (`composeShotPrompt`),
 * its labelled additions (world style, title, place and cast) and the cast's reference sheets,
 * checked against the saved draft the panel read. `shotIds` absent means every timed shot
 * without a picture that is not already rendering; a named shot that is already rendering
 * comes back in `skipped` instead of `shots`. A provisional shot has no SHOT note to file a take under.
 */
export function filmStillsPlan(work, body, input, { characters = [], places = [], inFlight = new Set() } = {}) {
  const active = work.drafts?.find(draft => draft.id === work.activeDraftVersionId);
  if (active?.id !== input.draftVersionId || active.contentHash !== input.expectedContentHash
      || createHash('sha256').update(body).digest('hex') !== input.expectedContentHash) {
    throw fail('The script changed. Reload the film before rendering stills.', 409, 'FILM_STILLS_STALE');
  }
  const plan = filmScript(body);
  if (plan.issues.length) throw fail(plan.issues[0]);
  const stable = stableFilmShotIds(plan.scenes);
  let shots;
  const skipped = [];
  if (input.shotIds) {
    const byId = new Map(plan.scenes.map(shot => [shot.sceneId, shot]));
    const named = [...new Set(input.shotIds)].map((id) => {
      if (!byId.has(id)) throw fail(`Shot ${id} is no longer in the saved script.`, 409, 'FILM_STILLS_STALE');
      if (!stable.has(id)) throw fail(`Shot ${id} needs its own [[SHOT …]] note before a still can be filed under it.`);
      return byId.get(id);
    });
    shots = named.filter((shot) => {
      if (!inFlight.has(shot.sceneId)) return true;
      skipped.push({ shotId: shot.sceneId, reason: STILL_ALREADY_RENDERING });
      return false;
    });
  } else {
    shots = plan.scenes.filter(shot => stable.has(shot.sceneId) && !shot.takes.length && !inFlight.has(shot.sceneId));
  }
  const style = work.imageStyle?.prompt || '';
  return {
    draftId: active.id,
    frame: frameSize(active.finishing?.frame),
    negativePrompt: work.imageStyle?.negativePrompt || '',
    skipped,
    shots: shots.map((shot) => {
      const visual = shotVisual(shot, active.finishing?.shots?.[shot.sceneId]?.prompt);
      const { prompt, additions, referenceFiles, references } = composeShotPrompt({
        title: work.title, shot, text: visual.text, worldStyle: style, characters, places,
      });
      return {
        shotId: shot.sceneId, number: shot.number, heading: shot.heading, direction: shot.direction,
        hasTake: shot.takes.length > 0, composed: visual.composed, prompt, promptAdditions: additions, referenceFiles, references,
      };
    }),
  };
}

/** The renderer the user chose (or the install default), refused unless it can queue a text-to-image render. */
async function resolveStillsTarget(settings, { mode = null, model = null }) {
  const [{ resolveRenderTargetConfig }, { selectLocalImageModelFromSettings }] = await Promise.all([
    import('../imageGen/cloudProviderConfig.js'), import('../imageGen/prepareParams.js'),
  ]);
  // Film has no render-target pin: an unpinned request renders on the install's Image Gen default.
  const target = resolveRenderTargetConfig(settings, null, {
    mode, model: mode === IMAGE_GEN_MODE.LOCAL ? null : model, usableInstallFallback: true, needsInputImages: false,
  });
  if (target.mode === IMAGE_GEN_MODE.EXTERNAL || !QUEUEABLE_IMAGE_MODES.includes(target.mode)) {
    throw fail('Choose a queueable image renderer for Film stills', 400, 'FILM_STILLS_RENDERER');
  }
  if (mode && target.mode !== mode) throw fail(`The ${mode} image renderer is not available`, 409, 'FILM_STILLS_RENDERER');
  const cloud = target.cloud;
  if (cloud && !cloud.enabled) throw cloud.disabledError;
  const local = target.mode === IMAGE_GEN_MODE.LOCAL
    ? selectLocalImageModelFromSettings(settings, model || undefined, undefined, target.modelCandidates) : null;
  return { mode: target.mode, local, cloud, model: local?.id || cloud?.modelId || null };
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
  const [{ getWorkWithBody }, { listCharacters }, { listPlaces }, { getSettings }] = await Promise.all([
    import('./local.js'), import('./characters.js'), import('./places.js'), import('../settings.js'),
  ]);
  const { manifest, body } = await getWorkWithBody(workId);
  const [characters, places, settings] = await Promise.all([listCharacters(workId), listPlaces(workId), getSettings()]);
  const inFlight = new Set((await workStillJobs(workId)).filter(isInFlight).map(job => job.params.filmShot.shotId));
  const plan = filmStillsPlan(manifest, body, input, { characters, places, inFlight });
  const target = await resolveStillsTarget(settings, input);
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
    const exists = Boolean(resolveGalleryImage(reference.filename) || resolveImageInputPath(reference.filename));
    if (!exists) skipped.push({ ...reference, reason: 'missing' });
    else if (sent.length >= capacity) skipped.push({ ...reference, reason: 'unsupported' });
    else sent.push(reference);
  }
  return { sent, skipped };
}

/** The request one still is rendered from: the film's frame size, the panel's prompt and the cast's reference sheets. */
function stillBody(plan, shot, target) {
  const { mode, local, cloud } = target;
  const { sent } = splitReferences(shot, target);
  // A reference chip carries the sheet it attaches, so the preview shows it beside the text additions.
  const sheets = sent.map(({ name, filename }, index) => ({
    ...promptAddition(`reference-sheet-${index + 1}`, `Reference sheet: ${name}`, `Sent as a reference image with this still: ${filename}`),
    referenceImages: [filename],
  }));
  return {
    mode, ...(local ? { modelId: local.id } : {}), ...(cloud ? { cloudModel: cloud.modelId } : {}),
    ...(local ? fitLocalImageSize(local, plan.frame) : plan.frame),
    prompt: shot.prompt, promptAdditions: [...shot.promptAdditions, ...sheets],
    ...(sent.length ? { referenceImageFiles: sent.map(reference => reference.filename) } : {}),
    ...(plan.negativePrompt ? { negativePrompt: plan.negativePrompt } : {}),
  };
}

/** What the batch would send, per shot, without queueing anything. */
export async function previewFilmStills(workId, input) {
  const { plan, target } = await loadStillsInput(workId, input);
  const { previewImagePrompt } = await import('../imageGen/promptPreview.js');
  const shots = await mapWithConcurrency(plan.shots, 4, async shot => ({
    ...shot, skippedReferences: splitReferences(shot, target).skipped, ...(await previewImagePrompt(stillBody(plan, shot, target))),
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
  const [{ enqueueTaggedImage }, { assertMediaQueueRoom }, { partialBatchAdmissionError }] = await Promise.all([
    import('../catalog/catalogMediaRefinement.js'), import('../mediaJobQueue/index.js'), import('../mediaJobQueue/admission.js'),
  ]);
  assertMediaQueueRoom(plan.shots.length);
  const jobs = [];
  for (const shot of plan.shots) {
    const filmShot = { workId, draftId: plan.draftId, shotId: shot.shotId, ...(shot.hasTake ? {} : { onlyWithoutTake: true }) };
    try {
      const job = await enqueueTaggedImage(stillBody(plan, shot, target), { settings, local: target.local, cloud: target.cloud, tags: { filmShot } });
      jobs.push({ jobId: job.jobId, shotId: shot.shotId });
    } catch (err) {
      if (!jobs.length) throw err;
      // Stills already queued keep rendering; tell the caller which ones landed.
      const partial = partialBatchAdmissionError(err, { admitted: jobs.length, total: plan.shots.length, noun: 'stills' });
      throw new ServerError(partial === err ? `Queued ${jobs.length} of ${plan.shots.length} stills — ${err.message}` : partial.message, {
        status: err.status || 503, code: err.code, context: { ...(err.context || {}), jobs },
      });
    }
  }
  console.log(`🎬 Film stills ${workId}: ${jobs.length} queued mode=${target.mode}`);
  return { draftId: plan.draftId, mode: target.mode, model: target.model, jobs };
}

const isInFlight = job => job.status === 'queued' || job.status === 'running';
const stillAt = job => String(job.completedAt || job.queuedAt || '');

/** Every image job tagged with this work's `filmShot`, in any state the queue and its archive still hold. */
async function workStillJobs(workId) {
  const { listJobs } = await import('../mediaJobQueue/index.js');
  return listJobs({ kind: 'image' }).filter(job => job.params?.filmShot?.workId === workId);
}

/** The newest still job of each shot: a failure that a later still superseded is no longer the shot's state. */
function newestPerShot(jobs) {
  const newest = new Map();
  for (const job of jobs) {
    const held = newest.get(job.params.filmShot.shotId);
    if (!held || stillAt(job) > stillAt(held)) newest.set(job.params.filmShot.shotId, job);
  }
  return [...newest.values()];
}

/**
 * This work's stills: `jobs` still queued or rendering (so a reloaded page shows its spinners again) and
 * `failed`, the newest failed or canceled still of each shot that has no newer one, with a bounded error.
 */
export async function listFilmStillJobs(workId) {
  const jobs = await workStillJobs(workId);
  return {
    jobs: jobs.filter(isInFlight)
      .map(job => ({ jobId: job.id, shotId: job.params.filmShot.shotId, draftId: job.params.filmShot.draftId, status: job.status })),
    failed: newestPerShot(jobs).filter(job => job.status === 'failed' || job.status === 'canceled').map(job => ({
      jobId: job.id, shotId: job.params.filmShot.shotId, draftId: job.params.filmShot.draftId, status: job.status,
      error: typeof job.error === 'string' && job.error ? job.error.slice(0, MAX_STILL_ERROR_CHARS) : null,
    })),
  };
}

/** Cancel only this work's queued stills (running ones finish); the Render Queue's bulk cancel spans every project. */
export async function cancelQueuedFilmStills(workId) {
  const { cancelQueuedJobs } = await import('../mediaJobQueue/index.js');
  return cancelQueuedJobs({ kind: 'image', match: job => job.params?.filmShot?.workId === workId });
}

/**
 * Re-queue the newest failed (not canceled) still of each shot through the shared retry. A shot that
 * has a picture now (the board offers a retry only for shots without one) or that left the script is skipped. Answers `{ retried, skipped, failed, jobs, reason? }`: `jobs` are the new queue entries, `failed`
 * the retries the queue refused (`reason` is the first refusal), so one refusal never strands the rest.
 */
export async function retryFailedFilmStills(workId, { operatorHostControl = false } = {}) {
  const [{ getWorkWithBody }, { retryMediaJob }] = await Promise.all([import('./local.js'), import('../mediaJobRetry/retryMediaJob.js')]);
  const { body } = await getWorkWithBody(workId);
  const shots = new Map(filmScript(body).scenes.map(shot => [shot.sceneId, shot]));
  const out = { retried: 0, skipped: 0, failed: 0, jobs: [] };
  let reason = null;
  for (const job of newestPerShot(await workStillJobs(workId))) {
    if (job.status !== 'failed') continue;
    const { shotId } = job.params.filmShot;
    const shot = shots.get(shotId);
    if (!shot || shot.takes.length) {
      out.skipped += 1;
      continue;
    }
    try {
      const result = await retryMediaJob(job, {}, { operatorHostControl });
      out.jobs.push({ jobId: result.jobId, shotId, retriedFrom: job.id });
      out.retried += 1;
    } catch (err) {
      console.log(`⚠️ film stills retry-failed ${workId}/${shotId} skipped: ${err.message}`);
      reason ??= err.message;
      out.failed += 1;
    }
  }
  return { ...out, ...(reason ? { reason } : {}) };
}
