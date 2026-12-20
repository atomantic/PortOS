/**
 * Pure Music Video batch helpers: `videoBatchPreview` cost estimate, `scenesWaitingForFrame`,
 * `videosButtonLabel`, `batchSummary`, `batchActive` and `batchSceneName`.
 *
 * Pure helpers for the Music Video missing-frame / missing-clip batches (#10153): `videoBatchPreview`
 * (count + paid-lane estimate summed from `meteredSceneTake`, unpriced count), `scenesWaitingForFrame`,
 * `videosButtonLabel`, `batchSummary`, `batchActive`, `batchSceneName`. Used by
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

/** The name a confirm line gives a paid lane's backend. */
const METERED_BACKEND_LABELS = Object.freeze({ fal: 'fal', runway: 'Runway', google: 'Google Veo', higgsfield: 'Higgsfield' });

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

/** "Videos: 6 of 14 done · 2 failed" plus the canceled tally once there is one. */
export function batchSummary(noun, state) {
  const parts = [`${noun}: ${state.done} of ${state.total} done`];
  if (state.failed > 0) parts.push(`${state.failed} failed`);
  if (state.canceled > 0) parts.push(`${state.canceled} canceled`);
  return parts.join(' · ');
}

/** True while at least one submitted scene has no outcome yet. */
export const batchActive = (state) => !!state && state.done + state.failed + state.canceled < state.total;
