/**
 * Film stills batch (#24606): one queued Image Gen still per Film shot, each
 * tagged `filmShot = { workId, draftId, shotId }` so the film take hook files
 * the finished still back onto its shot as a TAKE note.
 *
 * The confirm panel previews first (nothing is queued), then queues the same
 * shots on the same renderer. Both refuse a draft that changed since the panel
 * read it. A shot that had no picture when it was queued is tagged
 * `onlyWithoutTake`, so a picture that lands on it meanwhile is never joined by
 * a second, unasked-for take: the still then stays in the gallery only.
 */
import { createHash } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { filmScript, stableFilmShotIds } from '../../lib/film/filmScript.js';
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES } from '../../lib/generationModes.js';
import { buildPlaceByKey, buildCharByKey, buildScenePromptParts, matchSceneCharacters, matchScenePlace } from '../../lib/scenePrompt.js';
import { estimateAgyImageCost, estimateGrokImagineCost } from '../../lib/modelPricing.js';
import { buildFalImageRequest } from '../../lib/falImageModels.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';

const fail = (message, status = 422, code = 'FILM_STILLS') => new ServerError(message, { status, code });

// A speaker line names the character with Fountain extensions such as (V.O.) or (CONT'D).
const speakerName = (name) => name.replace(/\([^)]*\)/g, '').trim();

/** The prompt a shot's still is rendered from: the director's saved one (#24564), else direction or heading with the action. */
function shotVisual(shot, saved) {
  if (typeof saved === 'string' && saved.trim()) return { text: saved.trim(), composed: false };
  return { text: [shot.direction || shot.heading, shot.action].filter(Boolean).join('\n'), composed: true };
}

/**
 * The shots a batch renders, each with its composed prompt and labelled additions (world style,
 * title, place and cast), checked against the saved draft the panel read. `shotIds` absent means
 * every timed shot without a picture. A provisional shot has no SHOT note to file a take under.
 */
export function filmStillsPlan(work, body, input, { characters = [], places = [] } = {}) {
  const active = work.drafts?.find(draft => draft.id === work.activeDraftVersionId);
  if (active?.id !== input.draftVersionId || active.contentHash !== input.expectedContentHash
      || createHash('sha256').update(body).digest('hex') !== input.expectedContentHash) {
    throw fail('The script changed. Reload the film before rendering stills.', 409, 'FILM_STILLS_STALE');
  }
  const plan = filmScript(body);
  if (plan.issues.length) throw fail(plan.issues[0]);
  const stable = stableFilmShotIds(plan.scenes);
  let shots;
  if (input.shotIds) {
    const byId = new Map(plan.scenes.map(shot => [shot.sceneId, shot]));
    shots = [...new Set(input.shotIds)].map((id) => {
      if (!byId.has(id)) throw fail(`Shot ${id} is no longer in the saved script.`, 409, 'FILM_STILLS_STALE');
      if (!stable.has(id)) throw fail(`Shot ${id} needs its own [[SHOT …]] note before a still can be filed under it.`);
      return byId.get(id);
    });
  } else {
    shots = plan.scenes.filter(shot => stable.has(shot.sceneId) && !shot.takes.length);
  }
  const charByKey = buildCharByKey(characters);
  const placeByKey = buildPlaceByKey(places);
  const style = work.imageStyle?.prompt || '';
  return {
    draftId: active.id,
    negativePrompt: work.imageStyle?.negativePrompt || '',
    shots: shots.map((shot) => {
      const visual = shotVisual(shot, active.finishing?.shots?.[shot.sceneId]?.prompt);
      const speakers = [...shot.dialogue, ...shot.narration].map(line => speakerName(line.name));
      const { prompt, additions } = buildScenePromptParts(work.title, { visualPrompt: visual.text },
        matchSceneCharacters(speakers, charByKey), style, matchScenePlace(shot.heading, placeByKey));
      return {
        shotId: shot.sceneId, number: shot.number, heading: shot.heading, direction: shot.direction,
        hasTake: shot.takes.length > 0, composed: visual.composed, prompt, promptAdditions: additions,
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
  const plan = filmStillsPlan(manifest, body, input, { characters, places });
  const target = await resolveStillsTarget(settings, input);
  return { plan, target, settings };
}

const stillBody = (plan, shot, { mode, local, cloud }) => ({
  mode, ...(local ? { modelId: local.id } : {}), ...(cloud ? { cloudModel: cloud.modelId } : {}),
  prompt: shot.prompt, promptAdditions: shot.promptAdditions,
  ...(plan.negativePrompt ? { negativePrompt: plan.negativePrompt } : {}),
});

/** What the batch would send, per shot, without queueing anything. */
export async function previewFilmStills(workId, input) {
  const { plan, target } = await loadStillsInput(workId, input);
  const { previewImagePrompt } = await import('../imageGen/promptPreview.js');
  const shots = await mapWithConcurrency(plan.shots, 4, async shot => ({
    ...shot, ...(await previewImagePrompt(stillBody(plan, shot, target))),
  }));
  const usd = perImageUsd(target);
  return {
    draftId: plan.draftId, mode: target.mode, model: target.model, count: shots.length,
    perImageUsd: usd, estimateUsd: usd === null ? null : Math.round(usd * shots.length * 10000) / 10000, shots,
  };
}

/** Queue one tagged still per shot. A batch that cannot fit the queue is refused before any still is queued. */
export async function queueFilmStills(workId, input) {
  const { plan, target, settings } = await loadStillsInput(workId, input);
  if (!plan.shots.length) throw fail('Every shot already has a picture.', 409, 'FILM_STILLS_EMPTY');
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

/** Stills of this work still queued or rendering, so a reloaded page shows its spinners again. */
export async function listFilmStillJobs(workId) {
  const { listJobs } = await import('../mediaJobQueue/index.js');
  return listJobs({ kind: 'image' })
    .filter(job => (job.status === 'queued' || job.status === 'running') && job.params?.filmShot?.workId === workId)
    .map(job => ({ jobId: job.id, shotId: job.params.filmShot.shotId, draftId: job.params.filmShot.draftId, status: job.status }));
}
