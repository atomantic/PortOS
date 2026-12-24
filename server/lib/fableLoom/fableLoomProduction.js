/**
 * FableLoom production batch planning and topological orchestration.
 *
 * Pure, side-effect-free helpers for enumerating planned production assets
 * across reachable graph nodes, computing topological execution batches and
 * evaluating readiness gates.
 */

import { analyzeEpisodeShots } from './fableLoomShots.js';
import { computeGraphLayers, computeIncomingScenes, resolveContinuitySources } from './fableLoomGraph.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { castWithoutIdentity, resolveSceneCast } from './fableLoomCast.js';
import { isAssetSafeForLiveVoice, liveCharacterId, selectLiveVoice } from './fableLoomPlayback.js';
import { productionAssetId, resolveSceneClips, sceneClipSlots } from './fableLoomClips.js';
import { composeFableLoomPrompt } from './fableLoomPromptAdditions.js';
import { QUEUEABLE_IMAGE_MODES, VIDEO_GEN_MODES } from '../generationModes.js';
import { isNonBlankStr } from '../textUtils.js';
import { isPlainObject } from '../objects.js';

// One format owns both storyboard stills and motion renders so an episode
// cannot accidentally mix a portrait image with a landscape clip. These are
// deliberately concrete render sizes, not ratio labels alone: every provider
// receives an explicit width/height instead of falling through to its own
// (often square or portrait) default. 16:9 is the FableLoom default because the
// hosted experience is composed as a cinematic screen.
export const FABLELOOM_RENDER_FORMATS = Object.freeze([
  Object.freeze({ formatId: 'landscape-16-9', label: '16:9 landscape', aspectRatio: '16:9', width: 1024, height: 576 }),
  Object.freeze({ formatId: 'portrait-9-16', label: '9:16 portrait', aspectRatio: '9:16', width: 576, height: 1024 }),
  Object.freeze({ formatId: 'square-1-1', label: '1:1 square', aspectRatio: '1:1', width: 1024, height: 1024 }),
  Object.freeze({ formatId: 'classic-4-3', label: '4:3 landscape', aspectRatio: '4:3', width: 1024, height: 768 }),
]);
export const FABLELOOM_RENDER_FORMAT_IDS = Object.freeze(
  FABLELOOM_RENDER_FORMATS.map((format) => format.formatId),
);
export const FABLELOOM_DEFAULT_RENDER_FORMAT_ID = 'landscape-16-9';

// These preferences are intentionally part of the loom's persisted render
// settings rather than the production panel's transient request controls. A
// story can therefore render the same way from a scene card, a batch, or a
// fresh page load; the production panel may still override them for one run.
export const FABLELOOM_RENDER_PREFERENCE_KEYS = Object.freeze([
  'imageMode', 'imageModel', 'videoMode', 'videoModel', 'effort',
]);

const hasOwn = (value, key) => Object.hasOwn(value, key);
const trimModelId = (value) => (typeof value === 'string' && value.trim()
  ? value.trim().slice(0, 64)
  : null);

/**
 * Normalize the optional provider/model preferences on a loom render pin.
 * Image and video model ids are local-model selections; cloud backends use
 * their configured model, so a cloud mode clears an accidentally retained
 * local model rather than presenting a misleading pin to the planner.
 */
export function asFableLoomRenderPreferences(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const imageMode = QUEUEABLE_IMAGE_MODES.includes(source.imageMode) ? source.imageMode : null;
  const videoMode = VIDEO_GEN_MODES.includes(source.videoMode) ? source.videoMode : null;
  return {
    imageMode,
    imageModel: imageMode && imageMode !== 'local' ? null : trimModelId(source.imageModel),
    videoMode,
    videoModel: videoMode && videoMode !== 'local' ? null : trimModelId(source.videoModel),
    effort: EFFORT_LEVELS.includes(source.effort) ? source.effort : null,
  };
}

/**
 * Sanitize the full persisted render-settings shape while keeping legacy
 * records byte-compatible when they have no provider preferences yet.
 */
export function sanitizeFableLoomRenderSettings(raw) {
  const geometry = asFableLoomRenderSettings(raw);
  if (!isPlainObject(raw) || !FABLELOOM_RENDER_PREFERENCE_KEYS.some((key) => hasOwn(raw, key))) {
    return geometry;
  }
  return { ...geometry, ...asFableLoomRenderPreferences(raw) };
}

/** Merge a partial format/preferences PATCH before the record is re-sanitized. */
export function mergeFableLoomRenderSettings(current, patch) {
  if (!isPlainObject(patch)) return patch;
  return { ...(isPlainObject(current) ? current : {}), ...patch };
}

export function asFableLoomRenderSettings(raw) {
  const requestedId = typeof raw === 'string' ? raw : raw?.formatId;
  const selected = FABLELOOM_RENDER_FORMATS.find((format) => format.formatId === requestedId)
    || FABLELOOM_RENDER_FORMATS.find((format) => format.formatId === FABLELOOM_DEFAULT_RENDER_FORMAT_ID);
  return {
    formatId: selected.formatId,
    aspectRatio: selected.aspectRatio,
    width: selected.width,
    height: selected.height,
  };
}

export const FABLELOOM_ASSET_TYPES = Object.freeze([
  'image',
  'video_entry',
  'video_hold',
  'video_exit',
  'dialogue',
]);

export const isLockedCanon = (node) => Boolean(node?.visualCanon && node.visualCanon.mode !== 'draft');

/**
 * Compute the topological ordering of reachable nodes in an episode graph,
 * respecting graph convergence and path-specific predecessors.
 */
export function computeTopologicalNodeOrder(episode) {
  const nodes = Array.isArray(episode?.nodes) ? episode.nodes : [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const startId = episode?.startNodeId;

  if (!startId || !nodeById.has(startId)) {
    return {
      orderedNodes: [],
      depthById: new Map(),
      convergenceNodeIds: new Set(),
      unreachableNodeIds: new Set(nodes.map((n) => n.id)),
    };
  }

  const { depthById } = computeGraphLayers(episode);
  const incomingByNodeId = computeIncomingScenes(episode, { depthById });
  const convergenceNodeIds = new Set(nodes
    .filter(({ id }) => depthById.has(id) && incomingByNodeId.get(id).length > 1)
    .map(({ id }) => id));

  // Sort reachable nodes by BFS layer depth, then by array position for deterministic ordering
  const orderedNodes = nodes
    .filter((n) => depthById.has(n.id))
    .sort((a, b) => {
      const depthDiff = (depthById.get(a.id) ?? 0) - (depthById.get(b.id) ?? 0);
      if (depthDiff !== 0) return depthDiff;
      return nodes.indexOf(a) - nodes.indexOf(b);
    });

  const unreachableNodeIds = new Set(
    nodes.filter((n) => !depthById.has(n.id)).map((n) => n.id),
  );

  return {
    orderedNodes,
    depthById,
    convergenceNodeIds,
    unreachableNodeIds,
  };
}

/**
 * Keep episodic storyboard production in narrative order. A later episode may
 * be planned at any time, but it cannot start rendering until every reachable
 * scene in the preceding episodes has a still that can serve as the visual
 * continuity baseline for the next production pass.
 *
 * The check intentionally follows the loom's episode array (the same ordered
 * sequence used by the player and series plan), not numeric labels that an
 * author may have edited independently.
 */
export function inspectEpisodeProductionOrder(loom, episode) {
  const episodes = Array.isArray(loom?.episodes) ? loom.episodes : [];
  const currentIndex = episodes.findIndex((candidate) => candidate?.id === episode?.id);
  if (currentIndex < 0) {
    return {
      ready: false,
      currentEpisodeId: episode?.id || null,
      currentEpisodeNumber: episode?.number || null,
      previousEpisodeCount: 0,
      blockedBy: [],
      missingScenes: [],
      reason: 'The selected episode is not present in the loom episode order.',
    };
  }

  const missingScenes = [];
  const blockedBy = [];
  for (const [index, priorEpisode] of episodes.slice(0, currentIndex).entries()) {
    const { orderedNodes } = computeTopologicalNodeOrder(priorEpisode);
    if (!orderedNodes.length) {
      blockedBy.push({
        episodeId: priorEpisode.id,
        episodeNumber: priorEpisode.number || index + 1,
        episodeTitle: priorEpisode.title || `Episode ${priorEpisode.number || index + 1}`,
        reason: 'no-reachable-scenes',
      });
      continue;
    }
    for (const node of orderedNodes) {
      if (isNonBlankStr(node.image)) continue;
      const missing = {
        episodeId: priorEpisode.id,
        episodeNumber: priorEpisode.number || index + 1,
        episodeTitle: priorEpisode.title || `Episode ${priorEpisode.number || index + 1}`,
        nodeId: node.id,
        nodeTitle: node.title || node.id,
      };
      missingScenes.push(missing);
      if (!blockedBy.some((item) => item.episodeId === priorEpisode.id)) {
        blockedBy.push({
          episodeId: priorEpisode.id,
          episodeNumber: missing.episodeNumber,
          episodeTitle: missing.episodeTitle,
          reason: 'missing-storyboard-images',
        });
      }
    }
  }

  const currentEpisodeNumber = episode.number || currentIndex + 1;
  const firstBlocker = blockedBy[0];
  return {
    ready: blockedBy.length === 0,
    currentEpisodeId: episode.id,
    currentEpisodeNumber,
    previousEpisodeCount: currentIndex,
    blockedBy,
    missingScenes,
    reason: firstBlocker
      ? `Finish storyboard images for Episode ${firstBlocker.episodeNumber} before generating Episode ${currentEpisodeNumber}.`
      : `Episode ${currentEpisodeNumber} is next in the ordered storyboard production sequence.`,
  };
}

// One status policy for the still/entry/hold/exit media assets. `reuseAllowed` is supplied per asset
// (it is deliberately not derived from `ready`: an existing still or entry stays reusable without a prompt).
const plannedMediaAssetStatus = ({ existingAssetId, reuseAllowed, ready }) => {
  if (existingAssetId && reuseAllowed) return 'already_rendered';
  return ready ? 'ready' : 'blocked';
};

export const LOCKED_STORYBOARD_APPROVAL_BLOCKER = 'Locked canon video requires an author-approved storyboard image.';

export const needsStoryboardApproval = (node) => isLockedCanon(node) && node.visualCanon.storyboardImageApproved !== true;

/**
 * Blocks the clips that a locked scene would render without an approved image. Existing clips stay usable.
 * An image that this batch makes can only be approved afterwards. Its clips get `awaitsApproval`: a batch
 * leaves them for the next one and renders the rest.
 */
export function holdClipsForApproval(plannedAssets, nodes) {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const newImages = new Set(plannedAssets
    .filter(({ type, status }) => type === 'image' && status === 'ready').map(({ nodeId }) => nodeId));
  for (const clip of plannedAssets) {
    const node = nodeById.get(clip.nodeId);
    if (!clip.type.startsWith('video_') || clip.status === 'already_rendered' || !isLockedCanon(node)) continue;
    if (!newImages.has(node.id) && !needsStoryboardApproval(node)) continue;
    const others = clip.readiness.reasons.filter((reason) => reason !== LOCKED_STORYBOARD_APPROVAL_BLOCKER);
    clip.status = 'blocked';
    clip.readiness = { ready: false, reasons: [...others, LOCKED_STORYBOARD_APPROVAL_BLOCKER] };
    clip.awaitsApproval = newImages.has(node.id) && !others.length;
  }
}

/**
 * Blocks each new image of a locked scene that the render would refuse: a character in the picture has no
 * complete identity images, or the provider cannot keep several characters apart, or it takes fewer pictures
 * than the compiler requires (one for each character, and the scene before). An image that exists stays usable.
 * `provider` is `{ name, capability }`, known only once the run's provider is.
 */
export function blockUnrenderableImages(plannedAssets, { loom, nodes, universe, provider = null }) {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const characterById = new Map((universe?.characters || []).map((character) => [character.id, character]));
  for (const image of plannedAssets) {
    const node = nodeById.get(image.nodeId);
    if (image.type !== 'image' || image.status !== 'ready' || !isLockedCanon(node)) continue;
    const { appearances } = resolveSceneCast(node.visualCanon.characterAppearances || [], { node, loom, characterById });
    const reasons = castWithoutIdentity(appearances, characterById).map((character) => (
      `${character.name || character.id} needs one approved neutral, profile and full-body image in the Universe before a locked scene can show them.`
    ));
    if (provider) {
      const { name, capability: { multiCharacterPreservation, referenceBudget } } = provider;
      const characterCount = appearances.filter(({ characterId }) => characterById.has(characterId)).length;
      const pictureCount = characterCount + (image.temporalSourceNodeId ? 1 : 0);
      if (characterCount > 1 && !multiCharacterPreservation) {
        reasons.push(`${name} cannot keep several characters apart in a locked scene. Choose Runway or a local FLUX.2 model for images, or allow a degraded draft in the scene.`);
      }
      if (pictureCount > referenceBudget) {
        const needs = [characterCount && 'one for each character', image.temporalSourceNodeId && 'one of the scene before it'].filter(Boolean);
        reasons.push(`This locked scene needs ${pictureCount} reference picture${pictureCount === 1 ? '' : 's'} (${needs.join(' and ')}), but ${name} takes ${referenceBudget}. Choose an image model that takes more, or allow a degraded draft in the scene.`);
      }
    }
    if (!reasons.length) continue;
    image.status = 'blocked';
    image.readiness = { ready: false, reasons };
  }
}

// Episode-invariant: the Universe lookup table and the canonical protagonist /
// wardrobe blockers are identical for every node, so resolve them once.
function resolveEpisodeProtagonistContext(loom, universe) {
  const universeCharacters = Array.isArray(universe?.characters) ? universe.characters : [];
  const characterById = new Map(universeCharacters.map((character) => [character.id, character]));
  const canonicalProtagonistId = isNonBlankStr(loom?.protagonistCharacterId)
    ? loom.protagonistCharacterId
    : null;
  const canonicalProtagonist = canonicalProtagonistId
    ? characterById.get(canonicalProtagonistId)
    : null;

  const canonicalProtagonistBlockers = [];
  if (canonicalProtagonistId && !universe) {
    canonicalProtagonistBlockers.push('The canonical protagonist cannot be resolved because the linked Universe is unavailable.');
  } else if (canonicalProtagonistId && !canonicalProtagonist) {
    canonicalProtagonistBlockers.push(`Canonical protagonist "${canonicalProtagonistId}" is not present in the linked Universe.`);
  } else if (canonicalProtagonist?.id && loom.protagonistWardrobeId
    && !canonicalProtagonist.wardrobes?.some((wardrobe) => wardrobe.id === loom.protagonistWardrobeId)) {
    canonicalProtagonistBlockers.push(`Canonical wardrobe "${loom.protagonistWardrobeId}" is not present on protagonist "${canonicalProtagonistId}".`);
  }
  return { characterById, canonicalProtagonistId, canonicalProtagonistBlockers };
}

function collectBoundVisualCanonBlockers({ loom, node, universe, characterById }) {
  const { visualCanon } = node;
  const blockers = [];
  const { appearances } = resolveSceneCast(visualCanon.characterAppearances || [], { node, loom, characterById });
  for (const appearance of appearances) {
    const character = characterById.get(appearance.characterId);
    if (!character) {
      blockers.push(`Bound character "${appearance.characterId}" is not present in the linked Universe.`);
    } else if (appearance.wardrobeId
      // canonicalProtagonistBlockers already names a missing outfit of the story.
      && appearance.wardrobeId !== loom?.protagonistWardrobeId
      && !character.wardrobes?.some((wardrobe) => wardrobe.id === appearance.wardrobeId)) {
      blockers.push(`Bound wardrobe "${appearance.wardrobeId}" is not present on character "${appearance.characterId}".`);
    }
  }
  if (visualCanon.placeId && !universe.places?.some((place) => place.id === visualCanon.placeId)) {
    blockers.push(`Bound place "${visualCanon.placeId}" is not present in the linked Universe.`);
  }
  for (const objectId of (Array.isArray(visualCanon.objectIds) ? visualCanon.objectIds : [])) {
    if (!universe.objects?.some((object) => object.id === objectId)) {
      blockers.push(`Bound object "${objectId}" is not present in the linked Universe.`);
    }
  }
  return blockers;
}

/** Why no picture of a scene can be made from the canon it names, for the plan, a batch and the scene buttons. */
export function sceneCanonBlockers({ loom, node, universe, protagonist = resolveEpisodeProtagonistContext(loom, universe) }) {
  const { characterById, canonicalProtagonistBlockers } = protagonist;
  return [
    ...(node.visualCanon && !universe ? ['The scene is bound to Universe canon, but its Universe is unavailable.'] : []),
    ...canonicalProtagonistBlockers,
    ...(node.visualCanon && universe ? collectBoundVisualCanonBlockers({ loom, node, universe, characterById }) : []),
  ];
}

// Convergent scenes never inherit an arbitrary predecessor. Drafts may still
// render from their own prompt, while locked canon must choose an explicit
// incoming source before continuity can be approved.
const CONTINUITY_PROBLEMS = Object.freeze({
  'invalid-explicit-source': {
    remediation: 'Its continuity source does not lead into it. Choose one that does.',
    lockedBlocker: 'Locked visual canon names a predecessor that does not lead into this scene.',
  },
  'circular-source': {
    remediation: 'Its continuity source follows from this scene. Choose an earlier scene.',
    lockedBlocker: 'Locked visual canon names a continuity source that follows from this scene. Choose an earlier scene.',
  },
  'ambiguous-convergence': {
    remediation: 'Choose a continuity source for it.',
    lockedBlocker: 'Locked convergent scene needs an explicit temporal continuity source.',
  },
});

function evaluateNodeVisualAndConvergence({ loom, node, continuity, universe, protagonist }) {
  const nodeBlockers = [
    ...analyzeEpisodeShots({ nodes: [node] }).issues.map((issue) => issue.message),
    ...sceneCanonBlockers({ loom, node, universe, protagonist }),
  ];
  const lockedCanon = isLockedCanon(node);
  const { source, reason, incomingCount } = continuity;
  const problem = CONTINUITY_PROBLEMS[reason];
  if (problem && lockedCanon) nodeBlockers.push(problem.lockedBlocker);
  return {
    nodeBlockers,
    temporalSourceNodeId: source?.id || null,
    convergenceDetail: problem ? {
      nodeId: node.id, nodeTitle: node.title || node.id, predecessorCount: incomingCount, reason, remediation: problem.remediation,
    } : null,
  };
}

function collectLiveInteractionBlockers({
  loom, node, universe, characterById, canonicalProtagonistId, localVoiceProfiles,
}) {
  const blockers = [];
  const interactionCharacterId = liveCharacterId(node, loom);
  const interactionCharacter = characterById.get(interactionCharacterId);
  if (!interactionCharacterId) {
    blockers.push('Live interaction is enabled without a protagonist character binding.');
  } else if (!universe || !interactionCharacter) {
    blockers.push(`Live interaction protagonist "${interactionCharacterId}" is not present in the linked Universe.`);
  }
  if (canonicalProtagonistId && interactionCharacterId && interactionCharacterId !== canonicalProtagonistId) {
    blockers.push(`Live interaction protagonist "${interactionCharacterId}" differs from the loom's canonical protagonist "${canonicalProtagonistId}".`);
  }

  const voice = selectLiveVoice(localVoiceProfiles, {
    characterId: interactionCharacterId, universeId: universe?.id, voiceId: interactionCharacter?.voiceId,
  });
  if (voice.status !== 'ready') {
    blockers.push(`Live interaction protagonist "${interactionCharacterId || 'unknown'}" ${voice.status === 'live-use-off'
      ? 'has an approved voice, but live use is off for it. Qualify its interactive route in Voice Lab.'
      : 'has no approved voice binding.'}`);
  }

  // A missing hold loop is a clip to render, not a blocker. One that exists has to leave room for the voice.
  for (const holdId of resolveSceneClips(node).holds) {
    if (!isAssetSafeForLiveVoice(node.playbackAssets?.audioOccupancy?.[holdId])) {
      blockers.push(`Hold loop "${holdId}" is not safe for live voice.`);
    }
  }
  return blockers;
}

/**
 * The text of one image or clip, from the scene as it is given. The plan shows it, the scene buttons send it,
 * and a batch asks again just before each job, so an edit in between is rendered. `missing` says why there is nothing to render.
 */
export function plannedAssetPrompt(loom, node, { role, transition = null }) {
  // The prose is the script of the entry clip. A path without a text shows its choice, and a hold loop
  // without one holds the start image.
  const [imagePrompt, videoPrompt, prose] = [node.imagePrompt, node.videoPrompt, node.prose].map((value) => (value || '').trim());
  const authored = (role === 'image' ? imagePrompt || prose
    : transition ? transition.description || videoPrompt || transition.intent
      : videoPrompt || (role !== 'hold' && prose)) || '';
  // Readiness reads the scene's own text: style notes alone never make an empty scene ready.
  const isReady = authored || (role === 'hold' && prose);
  const missing = role === 'image'
    ? 'Scene has neither imagePrompt nor prose.'
    : transition
      ? 'Transition has no description or scene video prompt.'
      : 'Scene has neither videoPrompt nor prose for video.';
  const { prompt, promptAdditions = [] } = composeFableLoomPrompt(authored, {
    loom, cameraMovement: role === 'image' || transition ? null : node.cameraMovement,
  });
  return { prompt, promptAdditions, missing: isReady ? null : missing };
}

function buildNodePlannedAssets({
  loom, node, depth, temporalSourceNodeId, nodeBlockers,
}) {
  const planned = [];
  const nodeBase = { nodeId: node.id, nodeTitle: node.title || node.id };
  const existingStill = isNonBlankStr(node.image) ? node.image : null;

  // 1. Image still asset
  const imageAssetId = productionAssetId({ nodeId: node.id, role: 'image' });
  const imageDependencies = temporalSourceNodeId ? [productionAssetId({ nodeId: temporalSourceNodeId, role: 'image' })] : [];
  const { missing: imageMissing, ...imageText } = plannedAssetPrompt(loom, node, { role: 'image' });
  const imageBlockers = [...nodeBlockers, ...(imageMissing ? [imageMissing] : [])];
  const imageReady = imageBlockers.length === 0;

  planned.push({
    id: imageAssetId,
    ...nodeBase,
    depth,
    type: 'image',
    role: 'image',
    ...imageText,
    temporalSourceNodeId,
    dependencies: imageDependencies,
    existingAssetId: existingStill,
    status: plannedMediaAssetStatus({
      existingAssetId: existingStill,
      reuseAllowed: nodeBlockers.length === 0,
      ready: imageReady,
    }),
    readiness: {
      ready: imageReady,
      reasons: imageBlockers,
    },
  });

  // 2. The clips this scene plays: an entry clip, and for a decision scene a hold loop and one exit per choice
  for (const { role, transition, videoHistoryId } of sceneClipSlots(node)) {
    const { missing, ...clipText } = plannedAssetPrompt(loom, node, { role, transition });
    const clipBlockers = [...nodeBlockers, ...(missing ? [missing] : [])];
    const clipReady = clipBlockers.length === 0;
    planned.push({
      id: productionAssetId({ nodeId: node.id, role, transitionId: transition?.id }),
      ...nodeBase,
      ...(transition ? { transitionId: transition.id, intent: transition.intent || '' } : {}),
      depth,
      type: `video_${role}`,
      role,
      ...clipText,
      dependencies: [imageAssetId],
      existingAssetId: videoHistoryId,
      status: plannedMediaAssetStatus({
        existingAssetId: videoHistoryId,
        reuseAllowed: nodeBlockers.length === 0,
        ready: clipReady,
      }),
      readiness: {
        ready: clipReady,
        reasons: clipBlockers,
      },
    });
  }

  // 3. Dialogue assets if character interaction is configured
  const charId = node.interactionWindow?.enabled && liveCharacterId(node, loom);
  if (charId) {
    // Protagonist and voice-binding blockers are already in nodeBlockers.
    const dialogueBlocked = nodeBlockers.length > 0;
    planned.push({
      id: `asset-${node.id}-dialogue-${charId}`,
      ...nodeBase,
      characterId: charId,
      depth,
      type: 'dialogue',
      role: 'dialogue',
      dependencies: [imageAssetId],
      existingAssetId: null,
      status: dialogueBlocked ? 'blocked' : 'skipped',
      skipReason: dialogueBlocked ? null : 'Live dialogue is generated per hosted interaction; no standalone batch audio is created.',
      readiness: {
        ready: !dialogueBlocked,
        reasons: dialogueBlocked
          ? [...nodeBlockers]
          : ['Live dialogue is generated per hosted interaction; no standalone batch audio is created.'],
      },
    });
  }
  return planned;
}

// An asset belongs one stage after the last asset it depends on, wherever the
// two are listed. Stamps `stageIndex` onto each asset.
function buildExecutionStages(plannedAssets) {
  const assetById = new Map(plannedAssets.map((asset) => [asset.id, asset]));
  const stageOf = (asset) => {
    asset.stageIndex ??= 1 + Math.max(-1, ...asset.dependencies.map((id) => stageOf(assetById.get(id))));
    return asset.stageIndex;
  };
  plannedAssets.forEach(stageOf);
  const stageGroups = new Map();
  for (const asset of plannedAssets) {
    const stage = stageGroups.get(asset.stageIndex) || [];
    stage.push(asset);
    stageGroups.set(asset.stageIndex, stage);
  }
  return [...stageGroups].sort(([a], [b]) => a - b).map(([stageIndex, stageAssets]) => ({
    stageIndex,
    depth: Math.min(...stageAssets.map((asset) => asset.depth)),
    assetCount: stageAssets.length,
    assetIds: stageAssets.map((asset) => asset.id),
  }));
}

export function countAssetsByStatus(plannedAssets) {
  const count = (status) => plannedAssets.filter((asset) => asset.status === status).length;
  return {
    readyAssetsCount: count('ready'),
    alreadyRenderedCount: count('already_rendered'),
    skippedAssetsCount: count('skipped'),
    blockedAssetsCount: count('blocked'),
  };
}

/**
 * Enumerate and plan all production assets for an episode.
 * Pure deterministic preflight and DAG generation.
 */
export function buildEpisodeProductionPlan({
  loom = null,
  episode = null,
  universe = null,
  localVoiceProfiles = [],
} = {}) {
  const {
    orderedNodes,
    depthById,
    unreachableNodeIds,
  } = computeTopologicalNodeOrder(episode);
  const continuityByNodeId = resolveContinuitySources(episode);

  const plannedAssets = [];
  const convergenceDetails = [];
  const planningIssues = [];

  if (!orderedNodes.length) {
    planningIssues.push('Episode has no reachable scenes from a valid start node.');
  }

  const protagonist = resolveEpisodeProtagonistContext(loom, universe);
  const { characterById, canonicalProtagonistId } = protagonist;
  for (const node of orderedNodes) {
    const {
      nodeBlockers, temporalSourceNodeId, convergenceDetail,
    } = evaluateNodeVisualAndConvergence({
      loom,
      node,
      continuity: continuityByNodeId.get(node.id),
      universe,
      protagonist,
    });
    if (convergenceDetail) convergenceDetails.push(convergenceDetail);

    if (node.interactionWindow?.enabled) {
      nodeBlockers.push(...collectLiveInteractionBlockers({
        loom, node, universe, characterById, canonicalProtagonistId, localVoiceProfiles,
      }));
    }

    plannedAssets.push(...buildNodePlannedAssets({
      loom,
      node,
      depth: depthById.get(node.id) ?? 0,
      temporalSourceNodeId,
      nodeBlockers,
    }));
  }
  blockUnrenderableImages(plannedAssets, { loom, nodes: orderedNodes, universe });
  holdClipsForApproval(plannedAssets, orderedNodes);

  const executionStages = buildExecutionStages(plannedAssets);

  const countByType = (...types) => plannedAssets.filter((asset) => types.includes(asset.type)).length;
  const statusCounts = countAssetsByStatus(plannedAssets);

  return {
    totalNodes: (episode?.nodes || []).length,
    reachableNodeCount: orderedNodes.length,
    unreachableNodeCount: unreachableNodeIds.size,
    unreachableNodeIds: Array.from(unreachableNodeIds),
    totalAssets: plannedAssets.length,
    assetsByType: {
      image: countByType('image'),
      video: countByType('video_entry', 'video_hold', 'video_exit'),
      dialogue: countByType('dialogue'),
    },
    ...statusCounts,
    isFullyReady: statusCounts.blockedAssetsCount === 0 && planningIssues.length === 0,
    planningIssues,
    convergenceIssues: convergenceDetails,
    plannedAssets,
    executionStages,
  };
}
