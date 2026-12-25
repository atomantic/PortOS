/**
 * FableLoom record sanitization — pure normalizers that coerce any raw loom
 * (client payload, disk record or federated peer) into the canonical shape,
 * plus the content signatures that decide approval invalidation. No storage
 * or network access: every write funnels through these before persisting.
 */

import { sanitizeShot } from '../../lib/fableLoom/fableLoomShots.js';
import { randomUUID } from 'node:crypto';
import { sanitizeLlmRoutePin } from '../../lib/llmRoutePin.js';
import { sanitizeCharacterEvolutionList } from '../../lib/characterEvolution.js';
import { sanitizeSeriesDesign } from '../../lib/story/storyArc.js';
import { sanitizeSoftDeleteFields } from '../../lib/syncWire.js';
import { LOOM_LIMITS } from '../../lib/fableLoom/fableLoomLimits.js';
import { asLoomFormat, isLoomFormat } from '../../lib/fableLoom/fableLoomFormats.js';
import { asFableLoomPlaybackMode, FABLELOOM_PROTAGONIST_PRESENCE, isSafeVideoHistoryId, sanitizeInteractionWindow, sanitizePlaybackAssets, sanitizeVisualConditioning } from '../../lib/fableLoom/fableLoomPlayback.js';
import {
  asFableLoomAudienceConnection, asFableLoomParticipationMode, openDraftedAnswers, opensLiveAnswers,
} from '../../lib/fableLoom/fableLoomParticipation.js';
import { normalizeFableLoomCameraMovement } from '../../lib/fableLoom/fableLoomCameraMovements.js';
import { checkEpisodeOutline, FABLELOOM_CHALLENGE_PHASES, fableLoomPlotPointKind, sanitizeOutlineValidation, sanitizeStoryOutline, settleExpandedEpisode } from '../../lib/fableLoom/fableLoomOutline.js';
import { sanitizeFableLoomRenderSettings } from '../../lib/fableLoom/fableLoomProduction.js';
import { isStr, trimTo } from '../../lib/textUtils.js';

export const isSafeImageFilename = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpg|jpeg|webp)$/i.test(value);

export const nullableRef = (value) => (isStr(value) && value.trim() ? value.trim().slice(0, LOOM_LIMITS.REF_ID_MAX) : null);

const sanitizePos = (raw) => (raw && typeof raw === 'object'
  && Number.isFinite(raw.x) && Number.isFinite(raw.y)
  ? { x: Math.round(raw.x), y: Math.round(raw.y) }
  : null);

const sanitizeVisualCanon = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const appearances = (Array.isArray(raw.characterAppearances) ? raw.characterAppearances : [])
    .filter((item) => item && typeof item === 'object' && nullableRef(item.characterId))
    .slice(0, LOOM_LIMITS.VISUAL_BINDINGS_MAX)
    .map((item) => ({
      characterId: nullableRef(item.characterId),
      wardrobeId: nullableRef(item.wardrobeId),
      ...(isSafeImageFilename(item.referenceImage) ? { referenceImage: item.referenceImage } : {}),
      expression: trimTo(item.expression, LOOM_LIMITS.VISUAL_NOTE_MAX),
      continuityNotes: trimTo(item.continuityNotes, LOOM_LIMITS.VISUAL_NOTE_MAX),
    }));
  return {
    mode: raw.mode === 'draft' ? 'draft' : 'locked',
    characterAppearances: appearances,
    placeId: nullableRef(raw.placeId),
    objectIds: (Array.isArray(raw.objectIds) ? raw.objectIds : [])
      .map(nullableRef).filter(Boolean).slice(0, LOOM_LIMITS.VISUAL_BINDINGS_MAX),
    continuitySourceNodeId: nullableRef(raw.continuitySourceNodeId),
    shotNotes: trimTo(raw.shotNotes, LOOM_LIMITS.VISUAL_NOTE_MAX),
    storyboardImageApproved: raw.storyboardImageApproved === true,
  };
};

function sanitizeTransition(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const intent = trimTo(raw.intent, LOOM_LIMITS.INTENT_MAX);
  const targetNodeId = isStr(raw.targetNodeId) ? raw.targetNodeId : '';
  if (!targetNodeId) return null;
  return {
    id: isStr(raw.id) && raw.id ? raw.id : `tr-${randomUUID()}`,
    targetNodeId,
    intent,
    triggers: (Array.isArray(raw.triggers) ? raw.triggers : [])
      .map((t) => trimTo(t, LOOM_LIMITS.TRIGGER_MAX))
      .filter(Boolean)
      .slice(0, LOOM_LIMITS.TRIGGERS_MAX),
    description: trimTo(raw.description, LOOM_LIMITS.TRANSITION_DESC_MAX),
  };
}

function sanitizeNode(raw) {
  if (!raw || typeof raw !== 'object' || !isStr(raw.id) || !raw.id) return null;
  return {
    id: raw.id,
    title: trimTo(raw.title, LOOM_LIMITS.NODE_TITLE_MAX),
    prose: trimTo(raw.prose, LOOM_LIMITS.PROSE_MAX),
    ...(raw.shot ? { shot: sanitizeShot(raw.shot) } : {}),
    plotPointId: isStr(raw.plotPointId)
      ? raw.plotPointId.trim().slice(0, LOOM_LIMITS.OUTLINE_KEY_MAX)
      : null,
    challengePhase: FABLELOOM_CHALLENGE_PHASES.includes(raw.challengePhase)
      ? raw.challengePhase
      : null,
    imagePrompt: trimTo(raw.imagePrompt, LOOM_LIMITS.IMAGE_PROMPT_MAX),
    image: isSafeImageFilename(raw.image) ? raw.image : null,
    imageJobId: isStr(raw.imageJobId) && raw.imageJobId ? raw.imageJobId.slice(0, 200) : null,
    videoPrompt: trimTo(raw.videoPrompt, LOOM_LIMITS.VIDEO_PROMPT_MAX),
    cameraMovement: trimTo(normalizeFableLoomCameraMovement(raw.cameraMovement), LOOM_LIMITS.CAMERA_MOVEMENT_MAX),
    visualCanon: sanitizeVisualCanon(raw.visualCanon),
    visualConditioning: sanitizeVisualConditioning(raw.visualConditioning),
    playbackMode: asFableLoomPlaybackMode(raw.playbackMode),
    audienceConnection: asFableLoomAudienceConnection(raw.audienceConnection),
    protagonistPresence: FABLELOOM_PROTAGONIST_PRESENCE.includes(raw.protagonistPresence)
      ? raw.protagonistPresence
      : null,
    videoHistoryId: isSafeVideoHistoryId(raw.videoHistoryId) ? raw.videoHistoryId : null,
    playbackAssets: sanitizePlaybackAssets(raw.playbackAssets),
    interactionWindow: sanitizeInteractionWindow(raw.interactionWindow),
    isEnding: raw.isEnding === true,
    // The format this scene's text is actually WRITTEN in — server-set, not
    // patchable. `null` means unknown (authored before the field existed, or
    // by hand), which a reformat treats as "needs converting". Without it a
    // rewrite that stopped at the per-request ceiling would re-send the scenes
    // it already converted and never reach the ones it didn't.
    format: isLoomFormat(raw.format) ? raw.format : null,
    endingLabel: trimTo(raw.endingLabel, LOOM_LIMITS.ENDING_LABEL_MAX),
    transitions: (Array.isArray(raw.transitions) ? raw.transitions : [])
      .map(sanitizeTransition)
      .filter(Boolean)
      .slice(0, LOOM_LIMITS.TRANSITIONS_MAX),
    pos: sanitizePos(raw.pos),
  };
}

function sanitizeEpisode(raw, participationMode = 'protagonist', opensOldAnswers = false) {
  if (!raw || typeof raw !== 'object' || !isStr(raw.id) || !raw.id) return null;
  const nodes = (Array.isArray(raw.nodes) ? raw.nodes : [])
    .map(sanitizeNode)
    .filter(Boolean)
    .slice(0, LOOM_LIMITS.NODES_MAX)
    .map((node) => (opensOldAnswers && opensLiveAnswers({ participationMode }, node)
      ? { ...node, audienceConnection: 'connected' } : node));
  const nodeIds = new Set(nodes.map((n) => n.id));
  // Dangling transitions (a target dropped by the node cap, or authored to a
  // since-deleted id) are deliberately KEPT — the graph validation surfaces
  // them as errors the author resolves, rather than silently rewriting edges.
  const now = new Date().toISOString();
  const savedOutline = sanitizeStoryOutline(raw.storyOutline, { participationMode });
  const storyOutline = savedOutline && opensOldAnswers
    ? openDraftedAnswers({ participationMode }, savedOutline) : savedOutline;
  return {
    id: raw.id,
    number: Number.isFinite(raw.number) ? Math.max(1, Math.round(raw.number)) : 1,
    title: trimTo(raw.title, LOOM_LIMITS.EPISODE_TITLE_MAX),
    synopsis: trimTo(raw.synopsis, LOOM_LIMITS.SYNOPSIS_MAX),
    startNodeId: isStr(raw.startNodeId) && nodeIds.has(raw.startNodeId) ? raw.startNodeId : (nodes[0]?.id ?? null),
    nodes,
    ...(storyOutline ? { storyOutline } : {}),
    createdAt: isStr(raw.createdAt) && raw.createdAt ? raw.createdAt : now,
    updatedAt: isStr(raw.updatedAt) && raw.updatedAt ? raw.updatedAt : now,
  };
}

const planItemId = (prefix, value, seenIds) => {
  const candidate = isStr(value) && value.trim() ? value.trim().slice(0, 80) : '';
  const id = candidate && !seenIds.has(candidate) ? candidate : `${prefix}-${randomUUID()}`;
  seenIds.add(id);
  return id;
};

const planEpisodeRef = (value, episodeIds) => (
  isStr(value) && episodeIds.has(value) ? value : null
);

function sanitizeSeriesPlan(raw, episodes) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const episodeIds = new Set(episodes.map((episode) => episode.id));
  const plotIds = new Set();
  const questIds = new Set();
  const hasDeliveryPlan = source.deliveryOptions && typeof source.deliveryOptions === 'object'
    || Array.isArray(source.interEpisodeVoicemails)
    || source.nextSeasonTeaser !== undefined;
  const deliveryOptions = source.deliveryOptions && typeof source.deliveryOptions === 'object'
    ? {
      overnightVoicemails: source.deliveryOptions.overnightVoicemails === true,
      nextSeasonTeaser: source.deliveryOptions.nextSeasonTeaser === true,
    }
    : { overnightVoicemails: false, nextSeasonTeaser: false };
  const voicemailIds = new Set();
  const interEpisodeVoicemails = (Array.isArray(source.interEpisodeVoicemails)
    ? source.interEpisodeVoicemails : [])
    .slice(0, LOOM_LIMITS.EPISODES_MAX)
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      id: planItemId('voicemail', item.id, voicemailIds),
      fromEpisodeId: planEpisodeRef(item.fromEpisodeId, episodeIds),
      toEpisodeId: planEpisodeRef(item.toEpisodeId, episodeIds),
      title: trimTo(item.title, LOOM_LIMITS.PLAN_ITEM_TITLE_MAX),
      transcript: trimTo(item.transcript, LOOM_LIMITS.DELIVERY_MESSAGE_MAX),
    }));
  const teaser = source.nextSeasonTeaser && typeof source.nextSeasonTeaser === 'object'
    ? {
      title: trimTo(source.nextSeasonTeaser.title, LOOM_LIMITS.PLAN_ITEM_TITLE_MAX),
      transcript: trimTo(source.nextSeasonTeaser.transcript, LOOM_LIMITS.DELIVERY_MESSAGE_MAX),
    }
    : null;
  // The OPTIONAL five-stage character evolution lens (#6440), one per
  // character, keyed by the canon `chr-` id. Evidence anchors (episodeId /
  // sceneKey) are PRESERVED as authored even when they no longer resolve —
  // `fableLoomEvolutionEvidenceRefs` lets a reader derive `stale` on read,
  // the same way `sanitizeStoryOutline` keeps an unknown `targetKey` so
  // DANGLING_TRANSITION can report it. Absent on every pre-#6440 plan.
  const characterEvolutions = sanitizeCharacterEvolutionList(source.characterEvolutions);
  const seriesDesign = sanitizeSeriesDesign(source.seriesDesign);
  return {
    storyArc: trimTo(source.storyArc, LOOM_LIMITS.STORY_ARC_MAX),
    plotPoints: (Array.isArray(source.plotPoints) ? source.plotPoints : [])
      .filter((item) => item && typeof item === 'object')
      .slice(0, LOOM_LIMITS.PLAN_ITEMS_MAX)
      .map((item) => ({
        id: planItemId('plot', item.id, plotIds),
        kind: fableLoomPlotPointKind(item),
        title: trimTo(item.title, LOOM_LIMITS.PLAN_ITEM_TITLE_MAX),
        description: trimTo(item.description, LOOM_LIMITS.PLAN_ITEM_DESCRIPTION_MAX),
        episodeId: planEpisodeRef(item.episodeId, episodeIds),
      })),
    sideQuests: (Array.isArray(source.sideQuests) ? source.sideQuests : [])
      .filter((item) => item && typeof item === 'object')
      .slice(0, LOOM_LIMITS.PLAN_ITEMS_MAX)
      .map((item) => ({
        id: planItemId('quest', item.id, questIds),
        title: trimTo(item.title, LOOM_LIMITS.PLAN_ITEM_TITLE_MAX),
        description: trimTo(item.description, LOOM_LIMITS.PLAN_ITEM_DESCRIPTION_MAX),
        status: ['idea', 'planned', 'active', 'resolved'].includes(item.status) ? item.status : 'idea',
        startEpisodeId: planEpisodeRef(item.startEpisodeId, episodeIds),
        endEpisodeId: planEpisodeRef(item.endEpisodeId, episodeIds),
      })),
    ...(hasDeliveryPlan ? {
      deliveryOptions,
      interEpisodeVoicemails,
      nextSeasonTeaser: teaser,
    } : {}),
    // Omitted entirely when no lens is authored, so a pre-#6440 plan is
    // byte-identical after a round trip (same shape rule the delivery plan
    // above follows) and `preserveLegacyCharacterEvolutions` can tell "this
    // sender cannot represent the field" from "the author cleared it".
    ...(characterEvolutions.length ? { characterEvolutions } : {}),
    // Keep legacy omission byte-identical while preserving an explicit null as
    // a clear on current-version records and sync payloads.
    ...(source.seriesDesign !== undefined ? { seriesDesign } : {}),
  };
}

/**
 * Reference sets a FableLoom evolution lens's evidence anchors resolve
 * against — every episode id, and every scene an anchor can name across the
 * loom: expanded teleplay node ids AND authored outline keys. The sync
 * contract makes those the same string once an outline is expanded, so the
 * union only widens for a graph-first episode whose outline was never written
 * — where a live scene must not read as a deleted one.
 * Hand it to `evolutionEvidenceStatus` so a stage pointing at a deleted
 * episode or a renamed scene reports `stale` rather than passing as proof.
 */
export function fableLoomEvolutionEvidenceRefs(loom) {
  const episodes = Array.isArray(loom?.episodes) ? loom.episodes : [];
  const sceneKeys = new Set();
  for (const episode of episodes) {
    for (const node of episode?.nodes || []) {
      if (node?.id) sceneKeys.add(node.id);
    }
    for (const scene of episode?.storyOutline?.scenes || []) {
      if (scene?.key) sceneKeys.add(scene.key);
    }
  }
  return { episodeIds: new Set(episodes.map((episode) => episode.id)), sceneKeys };
}

export function sanitizeLoomHeader(raw) {
  if (!raw || typeof raw !== 'object' || !isStr(raw.id) || !raw.id) return null;
  const name = trimTo(raw.name, LOOM_LIMITS.NAME_MAX);
  if (!name) return null;
  const now = new Date().toISOString();
  return {
    id: raw.id,
    name,
    logline: trimTo(raw.logline, LOOM_LIMITS.LOGLINE_MAX),
    format: asLoomFormat(raw.format),
    participationMode: asFableLoomParticipationMode(raw.participationMode),
    audienceCommunicationMedium: trimTo(
      raw.audienceCommunicationMedium,
      LOOM_LIMITS.AUDIENCE_COMMUNICATION_MEDIUM_MAX,
    ),
    universeId: nullableRef(raw.universeId),
    seriesId: nullableRef(raw.seriesId),
    createdAt: isStr(raw.createdAt) && raw.createdAt ? raw.createdAt : now,
    updatedAt: isStr(raw.updatedAt) && raw.updatedAt ? raw.updatedAt : now,
  };
}

export function sanitizeLoomEpisodes(raw, participationMode, opensOldAnswers = false) {
  return (Array.isArray(raw) ? raw : [])
    .map((episode) => sanitizeEpisode(episode, participationMode, opensOldAnswers))
    .filter(Boolean)
    .slice(0, LOOM_LIMITS.EPISODES_MAX)
    .sort((a, b) => a.number - b.number || a.createdAt.localeCompare(b.createdAt));
}

/** `outlinesBefore` (`matchingOutlines` of the record as it was) lets a write update the outlines of the scenes it changed. */
export function sanitizeLoom(raw, { outlinesBefore = null } = {}) {
  const header = sanitizeLoomHeader(raw);
  if (!header) return null;
  const { deleted, deletedAt } = sanitizeSoftDeleteFields(raw);
  const { participationMode } = header;
  const episodes = sanitizeLoomEpisodes(raw.episodes, participationMode, raw.answersSettled !== true)
    .map((episode) => settleExpandedEpisode(episode, { participationMode, before: outlinesBefore?.get(episode.id) }));
  const seriesPlan = sanitizeSeriesPlan(raw.seriesPlan, episodes);
  for (const episode of episodes) {
    // A draft waits for its author. Every other status is the current result of the check, so an edit that
    // repairs what an earlier one broke also brings the outline back.
    const validation = episode.storyOutline?.validation;
    if (!validation || validation.status === 'draft') continue;
    const { issues, stats } = checkEpisodeOutline({ participationMode, seriesPlan, episodes }, episode);
    episode.storyOutline.validation = sanitizeOutlineValidation({
      ...validation, status: stats.errorCount ? 'invalid' : 'valid', issues,
    });
  }
  const protagonistCharacterId = nullableRef(raw.protagonistCharacterId);
  const protagonistWardrobeId = nullableRef(raw.protagonistWardrobeId);
  const productionStatus = raw.productionStatus && typeof raw.productionStatus === 'object'
    ? {
      editorialApprovedAt: isStr(raw.productionStatus.editorialApprovedAt)
        ? raw.productionStatus.editorialApprovedAt.slice(0, 80)
        : null,
      editorialApprovalSource: ['manual', 'autopilot'].includes(raw.productionStatus.editorialApprovalSource)
        ? raw.productionStatus.editorialApprovalSource
        : null,
      deliveryApprovedAt: isStr(raw.productionStatus.deliveryApprovedAt)
        ? raw.productionStatus.deliveryApprovedAt.slice(0, 80)
        : null,
    }
    : {
      editorialApprovedAt: null,
      editorialApprovalSource: null,
      deliveryApprovedAt: null,
    };
  return {
    ...header,
    schemaVersion: 3,
    // Releases up to v10.0.0 stored typed answers "off" in decision scenes where nobody chose it. A record
    // without this mark comes from one of them, and older machines drop it, so its defaults are opened once.
    answersSettled: true,
    premise: trimTo(raw.premise, LOOM_LIMITS.PREMISE_MAX),
    styleNotes: trimTo(raw.styleNotes, LOOM_LIMITS.STYLE_NOTES_MAX),
    // The loom's route pin for the play stage — which provider/model/effort
    // turns a reader's free text into a path. An unset dimension stays null
    // ('fall through to the stage pin / active provider').
    playSettings: sanitizeLlmRoutePin(raw.playSettings),
    renderSettings: sanitizeFableLoomRenderSettings(raw.renderSettings),
    protagonistCharacterId,
    protagonistWardrobeId,
    protagonistWardrobeLocked: Boolean(protagonistWardrobeId && raw.protagonistWardrobeLocked !== false),
    seriesPlan,
    productionStatus,
    episodes,
    deleted,
    deletedAt,
  };
}

const editorialVisualCanon = (visualCanon) => {
  if (!visualCanon) return null;
  const { storyboardImageApproved: _storyboardImageApproved, ...storyCanon } = visualCanon;
  return storyCanon;
};

/** The authored part of an outline: its validation result is not something the author wrote. */
export const editorialOutlineContent = (outline) => (outline ? {
  version: outline.version,
  startKey: outline.startKey,
  scenes: outline.scenes,
} : null);

/** The authored part of an episode: what the story says, without rendered media, positions or timestamps. */
export const editorialEpisodeContent = (episode) => ({
  id: episode.id,
  number: episode.number,
  title: episode.title,
  synopsis: episode.synopsis,
  startNodeId: episode.startNodeId,
  storyOutline: editorialOutlineContent(episode.storyOutline),
  nodes: episode.nodes.map((node) => ({
    id: node.id,
    title: node.title,
    prose: node.prose,
    shot: node.shot,
    plotPointId: node.plotPointId,
    challengePhase: node.challengePhase,
    imagePrompt: node.imagePrompt,
    videoPrompt: node.videoPrompt,
    cameraMovement: node.cameraMovement,
    visualCanon: editorialVisualCanon(node.visualCanon),
    playbackMode: node.playbackMode,
    audienceConnection: node.audienceConnection,
    protagonistPresence: node.protagonistPresence,
    interactionWindow: node.interactionWindow,
    isEnding: node.isEnding,
    format: node.format,
    endingLabel: node.endingLabel,
    transitions: node.transitions,
  })),
});

// Approval invalidation is content-aware: authoring edits reopen editorial and
// final delivery, while a completed render only reopens delivery. This avoids
// using loom.updatedAt as a proxy, because media completion also updates it.
export const editorialContentSignature = (loom) => JSON.stringify({
  name: loom.name,
  logline: loom.logline,
  premise: loom.premise,
  styleNotes: loom.styleNotes,
  participationMode: loom.participationMode,
  audienceCommunicationMedium: loom.audienceCommunicationMedium,
  format: loom.format,
  protagonistCharacterId: loom.protagonistCharacterId,
  protagonistWardrobeId: loom.protagonistWardrobeId,
  protagonistWardrobeLocked: loom.protagonistWardrobeLocked,
  universeId: loom.universeId,
  seriesId: loom.seriesId,
  seriesPlan: loom.seriesPlan,
  episodes: loom.episodes.map(editorialEpisodeContent),
});

export const deliveryContentSignature = (loom) => JSON.stringify({
  renderSettings: loom.renderSettings,
  episodes: loom.episodes.map((episode) => ({
    id: episode.id,
    nodes: episode.nodes.map((node) => ({
      id: node.id,
      image: node.image,
      imageJobId: node.imageJobId,
      videoHistoryId: node.videoHistoryId,
      playbackAssets: node.playbackAssets,
      visualConditioning: node.visualConditioning,
      storyboardImageApproved: node.visualCanon?.storyboardImageApproved === true,
    })),
  })),
});
