/**
 * FableLoom editorial patching: LLM evaluation sanitization and structural
 * series-plan/scene/continuity patch application. Split from editorial.js.
 */

import { asArray } from '../../lib/arrayUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { analyzeSeriesStoryOutlines, analyzeStoryOutline, analyzeStoryOutlineTeleplaySync, fableLoomEpisodeChallenges, sanitizeStoryOutline } from '../../lib/fableLoom/fableLoomOutline.js';
import { analyzeLoomPlaythroughs } from '../../lib/fableLoom/fableLoomPlaytest.js';
import { computeTopologicalNodeOrder } from '../../lib/fableLoom/fableLoomProduction.js';
import { isFableLoomPlaybackMode, FABLELOOM_PROTAGONIST_PRESENCE } from '../../lib/fableLoom/fableLoomPlayback.js';
import { normalizeFableLoomCameraMovement } from '../../lib/fableLoom/fableLoomCameraMovements.js';
import { sanitizeLoom } from './records.js';
import { trimTo, isNonBlankStr } from '../../lib/textUtils.js';
import { isPlainObject } from '../../lib/objects.js';
import { editorialFingerprint } from './editorialContext.js';
import {
  continuityBlockerIdentities,
  continuityBlockers,
  countGraphErrors,
  graphErrorIdentities,
  hasIntroducedIdentity,
  outlineErrorIdentities,
  playthroughErrorIdentities,
} from './editorialDiagnostics.js';

const REVIEW_SEVERITIES = new Set(['high', 'medium', 'low']);
const REVIEW_CATEGORIES = new Set([
  'coherence', 'character', 'choice', 'pacing', 'ending', 'continuity', 'canon', 'structure',
]);
const INSTRUCTION_PLACEHOLDER_VALUES = new Set([
  'concise whole-series editorial assessment',
  'episode_id_from_input',
  'only when changed',
  'complete replacement only when changed',
  'existing scene id, only when changed',
  'existing scene id or null',
  'existing episode id or null',
  'existing transition id',
  'scene_id_from_input',
  "sharpened one scene's sensory detail without changing its beat.",
  'specific strength worth preserving',
  'the signal shivers through the flooded tunnel walls.',
]);

const hasOwn = (value, key) => Object.hasOwn(value, key);
const clampScore = (value) => (Number.isFinite(value)
  ? Math.max(0, Math.min(10, Math.round(value * 10) / 10))
  : null);

export const aiShapeError = (message) => new ServerError(message, {
  status: 502,
  code: 'AI_RESPONSE_INVALID',
});

export const analysisStrings = (value) => asArray(value)
  .filter((item) => typeof item === 'string')
  .map((item) => trimTo(item, 1000))
  .filter(Boolean)
  .slice(0, 20);

export const sanitizeEvaluation = (content, loom) => {
  const episodeIds = new Set(loom.episodes.map((episode) => episode.id));
  const nodesByEpisode = new Map(loom.episodes.map((episode) => [
    episode.id,
    new Set(episode.nodes.map((node) => node.id)),
  ]));
  const findings = asArray(content?.findings)
    .filter((finding) => finding && typeof finding === 'object' && isNonBlankStr(finding.problem))
    .slice(0, 40)
    .map((finding) => {
      const episodeId = episodeIds.has(finding.episodeId) ? finding.episodeId : null;
      const nodeId = episodeId && nodesByEpisode.get(episodeId).has(finding.nodeId)
        ? finding.nodeId
        : null;
      return {
        severity: REVIEW_SEVERITIES.has(finding.severity) ? finding.severity : 'medium',
        category: REVIEW_CATEGORIES.has(finding.category) ? finding.category : 'coherence',
        episodeId,
        nodeId,
        problem: trimTo(finding.problem, 1200),
        suggestion: trimTo(finding.suggestion, 1200),
      };
    });
  return {
    summary: trimTo(content?.summary, 2500),
    strengths: analysisStrings(content?.strengths),
    findings,
  };
};

const allowedEpisodeFields = ['title', 'synopsis', 'startNodeId'];
const allowedSceneFields = [
  'title', 'prose', 'imagePrompt', 'videoPrompt', 'cameraMovement', 'playbackMode',
  'audienceConnection', 'protagonistPresence', 'isEnding', 'endingLabel',
];
const allowedTransitionFields = ['targetNodeId', 'intent', 'triggers', 'description'];
const clearableSeriesPlanFields = new Set([
  'plotPoints', 'sideQuests', 'deliveryOptions', 'interEpisodeVoicemails', 'nextSeasonTeaser',
]);

const containsInstructionPlaceholder = (value) => {
  if (typeof value === 'string') return INSTRUCTION_PLACEHOLDER_VALUES.has(value.trim().toLowerCase());
  if (Array.isArray(value)) return value.some(containsInstructionPlaceholder);
  if (value && typeof value === 'object') return Object.values(value).some(containsInstructionPlaceholder);
  return false;
};

const collectionHasContent = (value) => (
  (Array.isArray(value) && value.length > 0)
  || (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0)
);

const isOptionalId = (value) => value === undefined
  || (typeof value === 'string' && value.trim().length > 0);
const isPlanItem = (value) => isPlainObject(value)
  && isOptionalId(value.id)
  && typeof value.title === 'string'
  && typeof value.description === 'string';
const isEpisodeRef = (value, episodeIds) => value === undefined
  || value === null
  || (typeof value === 'string' && episodeIds.has(value));

const seriesPlanFieldValueIsValid = (key, value, episodeIds) => {
  if (key === 'storyArc') return typeof value === 'string';
  if (key === 'plotPoints') {
    return Array.isArray(value) && value.every((item) => (
      isPlanItem(item) && isEpisodeRef(item.episodeId, episodeIds)
    ));
  }
  if (key === 'sideQuests') {
    return Array.isArray(value) && value.every((item) => (
      isPlanItem(item)
      && ['idea', 'planned', 'active', 'resolved'].includes(item.status)
      && isEpisodeRef(item.startEpisodeId, episodeIds)
      && isEpisodeRef(item.endEpisodeId, episodeIds)
    ));
  }
  if (key === 'deliveryOptions') {
    return isPlainObject(value)
      && Object.keys(value).every((field) => ['overnightVoicemails', 'nextSeasonTeaser'].includes(field))
      && Object.values(value).every((field) => typeof field === 'boolean');
  }
  if (key === 'interEpisodeVoicemails') {
    return Array.isArray(value) && value.every((item) => (
      isPlainObject(item)
      && isOptionalId(item.id)
      && isEpisodeRef(item.fromEpisodeId, episodeIds)
      && isEpisodeRef(item.toEpisodeId, episodeIds)
      && typeof item.title === 'string'
      && typeof item.transcript === 'string'
    ));
  }
  if (key === 'nextSeasonTeaser') {
    return value === null || (isPlainObject(value)
      && typeof value.title === 'string'
      && typeof value.transcript === 'string');
  }
  return false;
};

const seriesPlanFieldValueIsClear = (key, value) => (
  (['plotPoints', 'sideQuests', 'interEpisodeVoicemails'].includes(key)
    && Array.isArray(value) && value.length === 0)
  || (key === 'deliveryOptions'
    && value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)
  || (key === 'nextSeasonTeaser' && (
    value === null
    || (isPlainObject(value)
      && !value.title.trim()
      && !value.transcript.trim())
  ))
);

const applySeriesPlanPatch = (currentPlan, raw, explicitClears, episodeIds) => {
  if (!raw || typeof raw !== 'object') return currentPlan;
  const next = { ...currentPlan };
  for (const key of [
    'storyArc', 'plotPoints', 'sideQuests', 'deliveryOptions',
    'interEpisodeVoicemails', 'nextSeasonTeaser',
  ]) {
    if (!hasOwn(raw, key)) continue;
    if (!seriesPlanFieldValueIsValid(key, raw[key], episodeIds)) {
      throw aiShapeError(`The model returned an invalid value for seriesPlan.${key}`);
    }
    if (clearableSeriesPlanFields.has(key)
      && seriesPlanFieldValueIsClear(key, raw[key])
      && collectionHasContent(currentPlan?.[key])
      && !explicitClears.has(`seriesPlan.${key}`)) {
      throw aiShapeError(`The model tried to clear seriesPlan.${key} without listing it in clears`);
    }
    next[key] = key === 'deliveryOptions' && !seriesPlanFieldValueIsClear(key, raw[key])
      ? { ...(currentPlan?.deliveryOptions || {}), ...raw[key] }
      : raw[key];
  }
  return next;
};

const outlineRelevantEpisodeFingerprint = (episode) => JSON.stringify({
  title: episode.title,
  synopsis: episode.synopsis,
  startNodeId: episode.startNodeId,
  nodes: episode.nodes.map((node) => ({
    id: node.id,
    title: node.title,
    playbackMode: node.playbackMode,
    audienceConnection: node.audienceConnection,
    protagonistPresence: node.protagonistPresence,
    isEnding: node.isEnding,
    endingLabel: node.endingLabel,
    transitions: asArray(node.transitions).map((transition) => ({
      targetNodeId: transition.targetNodeId,
      intent: transition.intent,
    })),
  })),
});

const assertOutlineMatchesExpandedEpisode = (episode, outline, participationMode) => {
  const sync = analyzeStoryOutlineTeleplaySync(episode, outline, { participationMode });
  if (sync.stats.matches) return;
  throw aiShapeError(`The model returned a stale outline for episode ${episode.id}: ${sync.issues[0].message}`);
};

const applyScenePatch = (episode, scene, rawScene) => {
  for (const key of allowedSceneFields) {
    if (!hasOwn(rawScene, key)) continue;
    const value = rawScene[key];
    if (['title', 'prose', 'imagePrompt', 'videoPrompt', 'endingLabel'].includes(key)
      && typeof value === 'string') scene[key] = value;
    if (key === 'cameraMovement' && typeof value === 'string') {
      scene.cameraMovement = normalizeFableLoomCameraMovement(value);
    }
    if (key === 'playbackMode' && isFableLoomPlaybackMode(value)) scene.playbackMode = value;
    if (key === 'audienceConnection' && ['connected', 'disconnected'].includes(value)) {
      scene.audienceConnection = value;
    }
    if (key === 'protagonistPresence' && FABLELOOM_PROTAGONIST_PRESENCE.includes(value)) {
      scene.protagonistPresence = value;
    }
    if (key === 'isEnding' && typeof value === 'boolean') scene.isEnding = value;
  }

  const transitionsById = new Map(asArray(scene.transitions).map((transition) => [transition.id, transition]));
  const nodeIds = new Set(episode.nodes.map((node) => node.id));
  if (hasOwn(rawScene, 'transitions') && !Array.isArray(rawScene.transitions)) {
    throw aiShapeError(`The model returned invalid transitions for scene ${scene.id}`);
  }
  const returnedTransitionIds = new Set();
  for (const rawTransition of asArray(rawScene.transitions)) {
    if (!isPlainObject(rawTransition) || !isNonBlankStr(rawTransition.id)) {
      throw aiShapeError(`The model returned a transition without an existing id for scene ${scene.id}`);
    }
    const transition = transitionsById.get(rawTransition?.id);
    if (!transition) {
      throw aiShapeError(`The model returned unknown transition id ${rawTransition.id} for scene ${scene.id}`);
    }
    if (returnedTransitionIds.has(transition.id)) {
      throw aiShapeError(`The model returned duplicate transition id ${transition.id} for scene ${scene.id}`);
    }
    returnedTransitionIds.add(transition.id);
    for (const key of allowedTransitionFields) {
      if (!hasOwn(rawTransition, key)) continue;
      const value = rawTransition[key];
      if (key === 'targetNodeId') {
        if (typeof value !== 'string' || !nodeIds.has(value)) {
          throw aiShapeError(`The model returned an invalid transition target for ${transition.id}`);
        }
        transition.targetNodeId = value;
      }
      if (['intent', 'description'].includes(key) && typeof value === 'string') transition[key] = value;
      if (key === 'triggers') {
        if (!Array.isArray(value) || value.some((trigger) => typeof trigger !== 'string')) {
          throw aiShapeError(`The model returned invalid triggers for transition ${transition.id}`);
        }
        transition.triggers = value;
      }
    }
  }
};

const applyContinuitySourcePatch = (scene, sourceId, predecessorsByNodeId) => {
  const validPredecessors = new Set(
    asArray(predecessorsByNodeId.get(scene.id)).map((item) => item.nodeId),
  );
  if (sourceId !== null && (!isNonBlankStr(sourceId) || !validPredecessors.has(sourceId))) {
    throw aiShapeError(`The model selected an invalid continuity predecessor for scene ${scene.id}`);
  }
  scene.visualCanon = {
    ...(scene.visualCanon || {}),
    continuitySourceNodeId: sourceId,
  };
};

/**
 * Apply a model response to an in-memory loom while preserving graph
 * membership. Exported for focused contract tests and the persistence wrapper.
 */
export function applyFableLoomEditorialPatch(
  loom,
  content,
  { universe = null, voiceProfiles = [] } = {},
) {
  if (!content || typeof content !== 'object') throw aiShapeError('The model returned no editorial response');
  if (containsInstructionPlaceholder(content)) {
    throw aiShapeError('The model copied an instructional placeholder instead of returning authored story data');
  }
  const candidate = structuredClone(loom);
  const beforeGraphErrors = countGraphErrors(candidate);
  const beforeOutlineErrors = analyzeSeriesStoryOutlines(candidate).stats.errorCount;
  const beforePlaythrough = analyzeLoomPlaythroughs(candidate);
  const beforeContinuityBlockers = continuityBlockers(candidate, { universe, voiceProfiles });
  const beforeGraphErrorIdentities = graphErrorIdentities(candidate);
  const beforeOutlineErrorIdentities = outlineErrorIdentities(candidate);
  const beforePlaythroughErrorIdentities = playthroughErrorIdentities(beforePlaythrough);
  const beforeContinuityBlockerIdentities = continuityBlockerIdentities(beforeContinuityBlockers);
  const explicitClears = new Set(asArray(content.clears).filter((value) => typeof value === 'string'));
  if (hasOwn(content, 'episodes') && !Array.isArray(content.episodes)) {
    throw aiShapeError('The model returned an invalid episode patch list');
  }

  if (content.seriesPlan && typeof content.seriesPlan === 'object') {
    const episodeIds = new Set(candidate.episodes.map((episode) => episode.id));
    candidate.seriesPlan = applySeriesPlanPatch(
      candidate.seriesPlan,
      content.seriesPlan,
      explicitClears,
      episodeIds,
    );
  }
  const episodesById = new Map(candidate.episodes.map((episode) => [episode.id, episode]));
  const returnedEpisodeIds = new Set();
  for (const rawEpisode of asArray(content.episodes)) {
    if (!isPlainObject(rawEpisode) || !isNonBlankStr(rawEpisode.id)) {
      throw aiShapeError('The model returned an episode patch without an existing id');
    }
    const episode = episodesById.get(rawEpisode?.id);
    if (!episode) throw aiShapeError(`The model returned unknown episode id ${rawEpisode.id}`);
    if (returnedEpisodeIds.has(episode.id)) {
      throw aiShapeError(`The model returned duplicate episode id ${episode.id}`);
    }
    returnedEpisodeIds.add(episode.id);
    const beforeOutlineContract = outlineRelevantEpisodeFingerprint(episode);
    const replacementOutline = hasOwn(rawEpisode, 'storyOutline')
      ? rawEpisode.storyOutline
      : undefined;
    for (const key of allowedEpisodeFields) {
      if (!hasOwn(rawEpisode, key)) continue;
      const value = rawEpisode[key];
      if (['title', 'synopsis'].includes(key) && typeof value === 'string') episode[key] = value;
      if (key === 'startNodeId') {
        if (typeof value !== 'string' || !episode.nodes.some((node) => node.id === value)) {
          throw aiShapeError(`The model returned an invalid opening scene for episode ${episode.id}`);
        }
        episode.startNodeId = value;
      }
    }
    const scenesById = new Map(episode.nodes.map((scene) => [scene.id, scene]));
    const continuitySourcePatches = [];
    if (hasOwn(rawEpisode, 'scenes') && !Array.isArray(rawEpisode.scenes)) {
      throw aiShapeError(`The model returned an invalid scene patch list for episode ${episode.id}`);
    }
    const returnedSceneIds = new Set();
    for (const rawScene of asArray(rawEpisode.scenes)) {
      if (!isPlainObject(rawScene) || !isNonBlankStr(rawScene.id)) {
        throw aiShapeError(`The model returned a scene patch without an existing id for episode ${episode.id}`);
      }
      const scene = scenesById.get(rawScene?.id);
      if (!scene) throw aiShapeError(`The model returned unknown scene id ${rawScene.id}`);
      if (returnedSceneIds.has(scene.id)) {
        throw aiShapeError(`The model returned duplicate scene id ${scene.id}`);
      }
      returnedSceneIds.add(scene.id);
      applyScenePatch(episode, scene, rawScene);
      if (rawScene.visualCanon && typeof rawScene.visualCanon === 'object'
        && hasOwn(rawScene.visualCanon, 'continuitySourceNodeId')) {
        continuitySourcePatches.push({
          scene,
          sourceId: rawScene.visualCanon.continuitySourceNodeId,
        });
      }
    }
    // Transition targets are patchable, so predecessor validation must run
    // against the resulting graph rather than the graph the model inspected.
    const { predecessorsByNodeId } = computeTopologicalNodeOrder(episode);
    for (const { scene, sourceId } of continuitySourcePatches) {
      applyContinuitySourcePatch(scene, sourceId, predecessorsByNodeId);
    }
    const outlineContractChanged = beforeOutlineContract !== outlineRelevantEpisodeFingerprint(episode);
    if (replacementOutline !== undefined) {
      const storyOutline = sanitizeStoryOutline(replacementOutline, {
        participationMode: candidate.participationMode,
      });
      if (!storyOutline) throw aiShapeError(`The model returned an unusable outline for episode ${episode.id}`);
      const analysis = analyzeStoryOutline(storyOutline, {
        participationMode: candidate.participationMode,
        requireAudienceIntroduction: candidate.episodes[0]?.id === episode.id,
        challenges: fableLoomEpisodeChallenges(candidate, episode.id),
      });
      if (analysis.stats.errorCount) {
        throw aiShapeError(`The model returned an invalid outline for episode ${episode.id}: ${analysis.issues.find((issue) => issue.severity === 'error')?.message}`);
      }
      assertOutlineMatchesExpandedEpisode(episode, storyOutline, candidate.participationMode);
      episode.storyOutline = {
        ...storyOutline,
        validation: {
          status: 'valid',
          issues: analysis.issues,
          validatedAt: new Date().toISOString(),
        },
      };
    } else if (outlineContractChanged && episode.storyOutline?.validation?.status === 'valid') {
      throw aiShapeError(`The model changed episode ${episode.id}'s outline contract without returning a synchronized storyOutline`);
    } else if (outlineContractChanged && episode.storyOutline) {
      episode.storyOutline.validation = { status: 'draft', issues: [] };
    }
  }

  for (const episode of candidate.episodes) {
    if (!episode.nodes.length || episode.storyOutline?.validation?.status !== 'valid') continue;
    const sync = analyzeStoryOutlineTeleplaySync(episode, episode.storyOutline, {
      participationMode: candidate.participationMode,
    });
    if (!sync.stats.matches) {
      throw aiShapeError(`Episode ${episode.id} has a stale validated outline; return a synchronized storyOutline before applying other edits`);
    }
  }

  const sanitized = sanitizeLoom(candidate);
  if (!sanitized) throw aiShapeError('The editorial response produced an invalid loom');
  const afterGraphErrors = countGraphErrors(sanitized);
  const afterOutlineErrors = analyzeSeriesStoryOutlines(sanitized).stats.errorCount;
  const afterPlaythrough = analyzeLoomPlaythroughs(sanitized);
  const afterContinuityBlockers = continuityBlockers(sanitized, { universe, voiceProfiles });
  const afterGraphErrorIdentities = graphErrorIdentities(sanitized);
  const afterOutlineErrorIdentities = outlineErrorIdentities(sanitized);
  const afterPlaythroughErrorIdentities = playthroughErrorIdentities(afterPlaythrough);
  const afterContinuityBlockerIdentities = continuityBlockerIdentities(afterContinuityBlockers);
  if (afterGraphErrors > beforeGraphErrors
    || hasIntroducedIdentity(beforeGraphErrorIdentities, afterGraphErrorIdentities)) {
    throw aiShapeError('The editorial response introduced new episode graph errors');
  }
  if (afterOutlineErrors > beforeOutlineErrors
    || hasIntroducedIdentity(beforeOutlineErrorIdentities, afterOutlineErrorIdentities)) {
    throw aiShapeError('The editorial response introduced new series-outline errors');
  }
  if ((beforePlaythrough.passed && !afterPlaythrough.passed)
    || afterPlaythrough.stats.errorCount > beforePlaythrough.stats.errorCount
    || afterPlaythrough.stats.nonEndingVariationCount > beforePlaythrough.stats.nonEndingVariationCount
    || hasIntroducedIdentity(beforePlaythroughErrorIdentities, afterPlaythroughErrorIdentities)) {
    throw aiShapeError('The editorial response introduced new playthrough failures');
  }
  if (afterContinuityBlockers.length > beforeContinuityBlockers.length
    || hasIntroducedIdentity(
      beforeContinuityBlockerIdentities,
      afterContinuityBlockerIdentities,
    )) {
    throw aiShapeError('The editorial response introduced new continuity blockers');
  }

  const before = editorialFingerprint(loom);
  const after = editorialFingerprint(sanitized);
  if (before === after && analysisStrings(content?.changes).length) {
    throw aiShapeError('The model claimed editorial changes but returned no applicable patch');
  }
  return {
    loom: sanitized,
    changed: before !== after,
    before: { graphErrors: beforeGraphErrors, outlineErrors: beforeOutlineErrors },
    after: { graphErrors: afterGraphErrors, outlineErrors: afterOutlineErrors },
  };
}

export const sanitizePlaythroughReview = (content, loom, deterministic) => {
  const episodeById = new Map(loom.episodes.map((episode) => [episode.id, episode]));
  const pathsByEpisode = new Map(deterministic.episodes.map((episode) => [
    episode.episodeId,
    new Set(episode.paths.map((path) => path.id)),
  ]));
  const findings = asArray(content?.findings)
    .filter((finding) => finding && typeof finding === 'object' && isNonBlankStr(finding.problem))
    .slice(0, 60)
    .map((finding) => {
      const episode = episodeById.get(finding.episodeId);
      const episodeId = episode?.id || null;
      const nodeId = episode?.nodes.some((node) => node.id === finding.nodeId)
        ? finding.nodeId
        : null;
      const pathId = episodeId && pathsByEpisode.get(episodeId)?.has(finding.pathId)
        ? finding.pathId
        : null;
      return {
        severity: REVIEW_SEVERITIES.has(finding.severity) ? finding.severity : 'medium',
        category: REVIEW_CATEGORIES.has(finding.category) ? finding.category : 'coherence',
        episodeId,
        nodeId,
        pathId,
        problem: trimTo(finding.problem, 1200),
        suggestion: trimTo(finding.suggestion, 1200),
      };
    });
  const qualityScore = clampScore(content?.qualityScore);
  if (qualityScore === null || !isNonBlankStr(content?.summary)) {
    throw aiShapeError('The model returned no usable playthrough quality verdict');
  }
  return {
    passed: content?.passed === true,
    qualityScore,
    summary: trimTo(content.summary, 2500),
    strengths: analysisStrings(content?.strengths),
    findings,
  };
};
