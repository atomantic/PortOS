/**
 * Pure Music Video batch helpers: `videoBatchPreview` cost estimate, `frameBatchText`, `scenesWaitingForFrame`,
 * `videosButtonLabel`, `summarizeSceneRenders` and `batchSceneName`.
 *
 * Pure helpers for the Music Video missing-frame / missing-clip batches (#10153): `videoBatchPreview`
 * (count + paid-lane estimate summed from `meteredSceneTake`, unpriced count), `scenesWaitingForFrame`,
 * `videosButtonLabel`, `summarizeSceneRenders`, `batchSceneName`. Used by
 * `components/musicVideo/ProjectActionGroups.jsx`.
 */

import { GEMINI_OMNI_WEB_MODEL } from '../../../server/lib/geminiWebVideo.js';
import { renderTierVideoSettings, sceneRenderTierPlan } from '../../../server/lib/musicVideo/musicVideoRenderTier.js';
import { METERED_TAKE_BACKENDS, meteredModelLabel, meteredSceneTake } from './musicVideoShotTiming.js';
import { formatUsd } from './formatters.js';
import { pluralize } from './textUtils.js';

/**
 * Pure helpers for the Music Video "generate the missing frames / clips"
 * batches (#10153): what a batch would submit, what it would cost, and the
 * running summary line. Nothing here touches the network.
 */

/** A scene's display name for a status line — the card's own heading. */
export const batchSceneName = (scene) => scene.sectionLabel || scene.label || `Scene ${(scene.order ?? 0) + 1}`;

/**
 * Footage scenes still waiting on a reference frame before a clip can be made.
 * They no longer block the Videos batch — only name themselves in its label.
 */
export const scenesWaitingForFrame = (footageScenes) =>
  footageScenes.filter((scene) => !scene.referenceImageId && !scene.videoHistoryId);

/** "Videos 9/10 (1 waiting for a frame: Chorus)" — the Videos button label. */
export function videosButtonLabel({ renderableCount, footageCount, waiting }) {
  const base = `Videos ${renderableCount}/${footageCount}`;
  if (waiting.length === 0) return base;
  const names = waiting.slice(0, 2).map(batchSceneName).join(', ');
  return `${base} (${waiting.length} waiting for a frame: ${names}${waiting.length > 2 ? ', …' : ''})`;
}

/** The confirm line for a frame batch; `price` is the server's `{ service, costUsd, unpriced }`, null until it answers. */
export function frameBatchText(count, price) {
  const text = `Generate ${pluralize(count, 'reference frame')}`;
  if (!price?.service) return text;
  const { service, costUsd, unpriced } = price;
  if (unpriced === count) return `${text} on ${service} · price unknown`;
  return `${text} on ${service} · est. ${formatUsd(costUsd)}${unpriced > 0 ? ` (${unpriced} unpriced)` : ''}`;
}

/** The name a confirm line gives a paid lane's backend. */
const METERED_BACKEND_LABELS = Object.freeze({ fal: 'fal', runway: 'Runway', google: 'Google Veo', higgsfield: 'Higgsfield', vivix: 'Vivix' });

/**
 * The confirm line for a clip batch. Paid takes (METERED_TAKE_BACKENDS) are
 * priced per scene with the same `meteredSceneTake` the scene card shows, and
 * name their backend and model; a scene it cannot price is counted as unpriced.
 * Local and Grok renders show the count only; Gemini also says where the images
 * go, since no key or price signals it. A model with resolution tiers is priced
 * at the draft tier the batch renders (#16136).
 */
export function videoBatchPreview({ scenes, backend, videoSettings, songDurationSec = null }) {
  const count = scenes.length;
  if (backend === 'gemini') {
    return { count, backend, text: `Generate ${pluralize(count, 'clip')} on ${GEMINI_OMNI_WEB_MODEL.label}: sends prompts and images to Google and uses the video quota of the account signed in to the PortOS Browser` };
  }
  if (!METERED_TAKE_BACKENDS.includes(backend)) return { count, backend, text: `Generate ${pluralize(count, 'clip')} on ${backend === 'grok' ? 'Grok' : 'the local renderer'}` };
  const takes = scenes.map((scene) => meteredSceneTake(backend, {
    scene, songDurationSec, videoSettings: renderTierVideoSettings(backend, { scene, videoSettings, tier: 'draft' }),
  }));
  const drafts = scenes.some((scene) => sceneRenderTierPlan(backend, { scene, videoSettings }));
  const priced = takes.filter((take) => take.costUsd != null);
  const costUsd = priced.reduce((sum, take) => sum + take.costUsd, 0);
  const modelIds = [...new Set(takes.map((take) => take.modelId))];
  const model = modelIds.length === 1 ? (meteredModelLabel(modelIds[0]) || modelIds[0]) : `${modelIds.length} models`;
  const resolutions = [...new Set(takes.map((take) => take.resolution).filter(Boolean))];
  const unpriced = takes.length - priced.length;
  return {
    count, backend, costUsd, unpriced,
    text: `Generate ${pluralize(count, drafts ? 'draft clip' : 'clip')} on ${METERED_BACKEND_LABELS[backend]} / ${model}${resolutions.length === 1 ? ` ${resolutions[0]}` : ''}`
      + ` · est. ${formatUsd(costUsd)}${unpriced > 0 ? ` (${unpriced} unpriced)` : ''}`,
  };
}

/**
 * The Renders strip's counts from the server's project render list (#24583): `jobs` are the live scene
 * renders (a sequence clip appears once per shot it covers, so count job ids) and `failed` the archive's
 * failed and canceled ones. A row the queue holds (#24705) carries `held: { holdId, cause }`: `holds`
 * lists each distinct hold once. A row parked for a busy provider's retry carries `waitingUntil` (ISO):
 * `nextTryAt` is the earliest of them, or null.
 */
export function summarizeSceneRenders(jobs, failed) {
  const countJobs = (status) => new Set(jobs.filter((job) => job.status === status).map((job) => job.jobId)).size;
  const holds = [...new Map(jobs.filter((job) => job.held?.holdId).map((job) => [job.held.holdId, job.held])).values()];
  const waits = jobs.map((job) => job.waitingUntil).filter((at) => Number.isFinite(Date.parse(at))).sort((a, b) => Date.parse(a) - Date.parse(b));
  return { queued: countJobs('queued'), running: countJobs('running'), failed, holds, nextTryAt: waits[0] ?? null };
}
