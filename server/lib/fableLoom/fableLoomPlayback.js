/**
 * FableLoom node playback semantics shared by persistence, prompts, and UI.
 *
 * FableLoom runtime version, node playback modes, audio occupancy and `evaluateFableLoomLiveInput`:
 * shared live-input admission for connected decision holds, offscreen presence and safe audio, with
 * legacy playback defaults.
 *
 * Supports entry clips, hold loops in order, transition exit clips,
 * live interaction windows, audio-occupancy manifests, and production
 * readiness inspection. Legacy nodes default to decision mode and single
 * videoHistoryId playback.
 */

import { LOOM_LIMITS } from './fableLoomLimits.js';
import { resolveSceneClips, sceneTakesChoice } from './fableLoomClips.js';
import { computeGraphLayers } from './fableLoomGraph.js';
import { asFableLoomAudienceConnection, liveAnswersOff } from './fableLoomParticipation.js';
import { clamp } from '../vectorMath.js';
import { isNonBlankStr, trimTo } from '../textUtils.js';
import { FILM_LOOK_CONTROLS, FILM_LOOK_PRESET_IDS } from '../film/filmLook.js';
import { PHOTOGRAPHY_FIELDS, VISUAL_PROFILE_TEXT_MAX } from '../universe/universeVisualProfile.js';

// Version of server/services/fableLoom/runtime-v1.md, independent of package schema versions.
export const FABLELOOM_RUNTIME_VERSION = '1.0.0';

export const FABLELOOM_PLAYBACK_MODES = Object.freeze(['cut', 'decision']);
export const FABLELOOM_PLAYBACK_MODE_DEFAULT = 'decision';

export const FABLELOOM_PROTAGONIST_PRESENCE = Object.freeze(['offscreen', 'onscreen']);
export const FABLELOOM_PROTAGONIST_PRESENCE_DEFAULT = 'offscreen';

/**
 * Resolve the visual presence contract for one scene. Explicit live-window
 * presence wins because hosted playback must obey that safety setting. Helper
 * decision scenes default to an off-screen audience conversation; a loom with
 * a canonical protagonist defaults other scenes to on-screen until the author
 * marks them otherwise.
 */
export const resolveFableLoomProtagonistPresence = (node, loom = null) => {
  if (node?.interactionWindow?.enabled
    && FABLELOOM_PROTAGONIST_PRESENCE.includes(node.interactionWindow.protagonistPresence)) {
    return node.interactionWindow.protagonistPresence;
  }
  if (FABLELOOM_PROTAGONIST_PRESENCE.includes(node?.protagonistPresence)) {
    return node.protagonistPresence;
  }
  if (loom?.participationMode === 'helper'
    && sceneTakesChoice(node)
    && node?.audienceConnection === 'connected') {
    return 'offscreen';
  }
  return loom?.protagonistCharacterId ? 'onscreen' : null;
};

/** True when the scene names no presence itself and only the rules of its story give it one. */
export const inheritsProtagonistPresence = (node, loom) => !resolveFableLoomProtagonistPresence(node)
  && Boolean(resolveFableLoomProtagonistPresence(node, loom));

/**
 * The character who answers in a scene: the protagonist from Story settings, or null. Only a story without one
 * uses the character chosen for a scene whose live conversation is on. Older scenes can hold a stale copy.
 */
export const liveCharacterId = (node, loom = null) => loom?.protagonistCharacterId
  || (node?.interactionWindow?.enabled && node.interactionWindow.protagonistCharacterId) || null;

export const FABLELOOM_AUDIO_TARGETS = Object.freeze(['host', 'audience']);
export const FABLELOOM_AUDIO_TARGET_DEFAULT = 'host';

// Loops always play in order. The field stays readable for older installs and exported players.
export const FABLELOOM_HOLD_ROTATION_MODES = Object.freeze(['deterministic', 'shuffle', 'sequential']);
export const FABLELOOM_HOLD_ROTATION_MODE_DEFAULT = 'deterministic';

export const isFableLoomPlaybackMode = (value) => FABLELOOM_PLAYBACK_MODES.includes(value);
export const asFableLoomPlaybackMode = (value) => (
  isFableLoomPlaybackMode(value) ? value : FABLELOOM_PLAYBACK_MODE_DEFAULT
);

export const isSafeVideoHistoryId = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value);

const SAFE_PRODUCTION_PARAMETER_KEYS = new Set([
  'width', 'height', 'numFrames', 'fps', 'steps', 'guidance', 'guidanceScale',
  'seed', 'imageStrength', 'quantize', 'effort', 'mode', 'videoMode',
  'aspectRatio', 'disableAudio', 'tiling',
]);
const REPLAY_INPUT_ROOTS = new Set(['images', 'imageRefs', 'visualTemplates', 'imageCleanTmp', 'federatedMediaInbox']);
const REPLAY_ADAPTER_SOURCES = new Set(['Canon adapter', 'Request adapter']);
const REQUEST_INPUT_ROLES = new Set(['request-init', 'request-reference']);
const REPLAY_PROMPT_MAX = 131072;
const has = (value, key) => Object.hasOwn(value, key);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const knownKeys = (value, keys) => Object.keys(value).every(key => keys.includes(key));
const safeFilename = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && value !== '.' && value !== '..' && !/[\u0000-\u001f\u007f/\\]/.test(value);
const safeRelativePath = value => typeof value === 'string' && value.length > 0 && value.length <= 1024
  && !/[\u0000-\u001f\u007f\\:]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..');
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const exactPrompt = value => typeof value === 'string' && value.length <= REPLAY_PROMPT_MAX && !value.includes('\0');

// Unlike normalization for a new request, persisted replay evidence must not
// turn malformed values into defaults or clamp them to a different input.
function validReplayProfile(profile) {
  if (profile === null) return true;
  if (!plain(profile) || profile.version !== 1 || !knownKeys(profile, ['version', 'generation', 'finishing'])) return false;
  const fields = PHOTOGRAPHY_FIELDS.map(field => field.id).concat('avoid');
  if (profile.generation !== undefined && (!plain(profile.generation)
    || !knownKeys(profile.generation, ['enabled', ...fields])
    || (has(profile.generation, 'enabled') && typeof profile.generation.enabled !== 'boolean')
    || fields.some(key => has(profile.generation, key) && (typeof profile.generation[key] !== 'string'
      || profile.generation[key].length > VISUAL_PROFILE_TEXT_MAX || profile.generation[key].includes('\0'))))) return false;
  const finishing = profile.finishing;
  if (finishing === undefined) return true;
  if (!plain(finishing) || !knownKeys(finishing, ['mode', 'look', 'colorAmount', 'textureAmount'])
    || (has(finishing, 'mode') && !['off', 'preview', 'save'].includes(finishing.mode))
    || ['colorAmount', 'textureAmount'].some(key => has(finishing, key) && (!Number.isFinite(finishing[key]) || finishing[key] < 0 || finishing[key] > 1))) return false;
  const look = finishing.look;
  if (look == null) return true;
  if (!plain(look) || !knownKeys(look, ['version', 'preset', ...FILM_LOOK_CONTROLS.map(control => control.id)])
    || (has(look, 'version') && ![1, 2, 3].includes(look.version))
    || (has(look, 'preset') && ![...FILM_LOOK_PRESET_IDS, 'custom'].includes(look.preset))) return false;
  return FILM_LOOK_CONTROLS.every(control => {
    if (!has(look, control.id)) return true;
    const value = look[control.id];
    if (control.type === 'color') return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
    if (control.type === 'toggle') return typeof value === 'boolean';
    if (control.type === 'select') return control.options.some((option) => option.id === value);
    return Number.isFinite(value) && value >= control.min && value <= control.max;
  });
}

function validReplayEvidence(raw) {
  if (['authoredPrompt', 'authoredNegativePrompt', 'renderedPrompt', 'compiledPrompt', 'compiledNegativePrompt']
    .some(key => has(raw, key) && !exactPrompt(raw[key]))) return false;
  if (['visualProfile', 'visualProfileOverride'].some(key => has(raw, key) && !validReplayProfile(raw[key]))) return false;
  const hasReplay = ['authoredPrompt', 'authoredNegativePrompt', 'renderedPrompt', 'visualProfile', 'visualProfileOverride'].some(key => has(raw, key))
    || (Array.isArray(raw.assets) && raw.assets.some(item => plain(item) && has(item, 'inputRoot')))
    || (Array.isArray(raw.adapters) && raw.adapters.some(item => plain(item) && has(item, 'source')));
  if (hasReplay && ((Array.isArray(raw.assets) && raw.assets.length > LOOM_LIMITS.VISUAL_PROVENANCE_ASSETS_MAX)
    || (Array.isArray(raw.adapters) && raw.adapters.length > 8)
    || (Array.isArray(raw.referenceImageStrengths) && (raw.referenceImageStrengths.length > LOOM_LIMITS.VISUAL_PROVENANCE_ASSETS_MAX
      || raw.referenceImageStrengths.some(value => !Number.isFinite(value) || value < 0 || value > 1))))) return false;
  // Request inputs and (since schema v13) canon images carry a root + digest; neither may be partial.
  const invalidAsset = (Array.isArray(raw.assets) ? raw.assets : []).some(item => {
    if (!plain(item)) return false;
    if (!['inputRoot', 'sha256', 'strength'].some(key => has(item, key))) return false; // legacy incomplete record
    return !safeFilename(item.filename) || !REPLAY_INPUT_ROOTS.has(item.inputRoot) || !validDigest(item.sha256)
      || (has(item, 'strength') && (item.role !== 'request-init' || !Number.isFinite(item.strength) || item.strength < 0 || item.strength > 1));
  });
  const invalidAdapter = (Array.isArray(raw.adapters) ? raw.adapters : []).some(item => {
    if (!plain(item) || (!has(item, 'source') && !has(item, 'relativePath'))) return false;
    const needsPath = item.source === 'Request adapter' || has(item, 'relativePath');
    return !REPLAY_ADAPTER_SOURCES.has(item.source) || !safeFilename(item.filename)
      || (needsPath && (!safeRelativePath(item.relativePath) || item.relativePath.split('/').at(-1) !== item.filename))
      || !validDigest(item.sha256)
      || !Number.isFinite(item.scale) || item.scale < 0 || item.scale > 2;
  });
  return !invalidAsset && !invalidAdapter;
}

/**
 * Sanitize an audio interval (dialogue, music, or effect).
 */
export function sanitizeAudioInterval(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const startMs = Number.isFinite(raw.startMs) && raw.startMs >= 0 ? Math.round(raw.startMs) : 0;
  const endMs = Number.isFinite(raw.endMs) && raw.endMs >= startMs ? Math.round(raw.endMs) : startMs;
  return {
    startMs,
    endMs,
    ...(isNonBlankStr(raw.characterId) ? { characterId: trimTo(raw.characterId, 80) } : {}),
    ...(isNonBlankStr(raw.speaker) ? { speaker: trimTo(raw.speaker, 100) } : {}),
    ...(raw.blocking === true ? { blocking: true } : {}),
    ...(isNonBlankStr(raw.name) ? { name: trimTo(raw.name, 100) } : {}),
  };
}

/**
 * Sanitize and validate an audio occupancy manifest.
 * `safeForLiveVoice` is strictly computed/enforced:
 * - A hold asset containing character dialogue CANNOT open a live voice window.
 * - An asset with author-marked blocking effects CANNOT open a live voice window.
 */
export function validateAudioOccupancy(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      durationMs: 0,
      characterDialogue: [],
      music: [],
      effects: [],
      safeForLiveVoice: true,
    };
  }

  const durationMs = Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    ? Math.round(raw.durationMs)
    : 0;

  const characterDialogue = (Array.isArray(raw.characterDialogue) ? raw.characterDialogue : [])
    .map(sanitizeAudioInterval)
    .filter(Boolean)
    .slice(0, LOOM_LIMITS.AUDIO_INTERVALS_MAX);

  const music = (Array.isArray(raw.music) ? raw.music : [])
    .map(sanitizeAudioInterval)
    .filter(Boolean)
    .slice(0, LOOM_LIMITS.AUDIO_INTERVALS_MAX);

  const effects = (Array.isArray(raw.effects) ? raw.effects : [])
    .map(sanitizeAudioInterval)
    .filter(Boolean)
    .slice(0, LOOM_LIMITS.AUDIO_INTERVALS_MAX);

  const hasCharacterDialogue = characterDialogue.length > 0;
  const hasBlockingEffects = effects.some((e) => e.blocking === true);
  const peakDb = Number.isFinite(raw.truePeakDb)
    ? raw.truePeakDb
    : (Number.isFinite(raw.peakDb) ? raw.peakDb : null);
  const clipping = raw.clipping === true
    || raw.clipped === true
    || raw.clippingDetected === true
    || (peakDb !== null && peakDb > 0);

  // safeForLiveVoice is false if any dialogue, blocking effects, or clipping
  // exists. A caller cannot override these derived safety fields with a stale
  // `safeForLiveVoice: true` value from an older manifest.
  const safeForLiveVoice = !hasCharacterDialogue && !hasBlockingEffects && !clipping;

  return {
    durationMs,
    characterDialogue,
    music,
    effects,
    clipping,
    ...(peakDb !== null ? { peakDb } : {}),
    safeForLiveVoice,
  };
}

/**
 * Sanitize the path-free visual conditioning manifest attached to a scene or
 * typed playback asset. The playback module owns this shape so the node
 * sanitizer can safely handle one manifest per rendered clip without a
 * records-module import cycle.
 *
 * `asSchemaVersion` projects the manifest to what an older `fableLoom` sync
 * peer can represent: <12 has no request replay evidence, 12 has no canon
 * image fingerprints.
 */
export function sanitizeVisualConditioning(raw, { asSchemaVersion = Infinity } = {}) {
  const legacyV11 = asSchemaVersion < 12;
  const canonFingerprints = asSchemaVersion >= 13;
  if (!raw || typeof raw !== 'object' || raw.version !== 1) return null;
  if (!legacyV11 && !validReplayEvidence(raw)) return null;
  const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);
  const nullableRef = (value) => (isNonBlankStr(value) ? trimTo(value, LOOM_LIMITS.REF_ID_MAX) : null);
  const capability = raw.capability && typeof raw.capability === 'object' ? raw.capability : {};
  const bindings = raw.bindings && typeof raw.bindings === 'object' ? raw.bindings : {};
  const protagonistBinding = bindings.protagonist && typeof bindings.protagonist === 'object'
    && nullableRef(bindings.protagonist.characterId)
    ? {
      characterId: nullableRef(bindings.protagonist.characterId),
      wardrobeId: nullableRef(bindings.protagonist.wardrobeId),
      presence: FABLELOOM_PROTAGONIST_PRESENCE.includes(bindings.protagonist.presence)
        ? bindings.protagonist.presence
        : null,
    }
    : null;
  const productionParameters = raw.render?.parameters && typeof raw.render.parameters === 'object'
    ? Object.fromEntries(Object.entries(raw.render.parameters).flatMap(([key, value]) => {
      if (!SAFE_PRODUCTION_PARAMETER_KEYS.has(key)) return [];
      if (typeof value === 'number' && Number.isFinite(value)) return [[key.slice(0, 40), value]];
      if (typeof value === 'boolean') return [[key.slice(0, 40), value]];
      if (isNonBlankStr(value)) return [[key.slice(0, 40), trimTo(value, 200)]];
      return [];
    }))
    : {};
  return {
    version: 1,
    compilerVersion: trimTo(raw.compilerVersion, 40),
    status: ['locked', 'draft', 'degraded'].includes(raw.status) ? raw.status : 'degraded',
    universeId: nullableRef(raw.universeId),
    capability: {
      version: Number.isInteger(capability.version) ? capability.version : 1,
      kind: capability.kind === 'video' ? 'video' : 'image',
      backend: trimTo(capability.backend, 40),
      modelId: nullableRef(capability.modelId),
      modelRevision: nullableRef(capability.modelRevision),
      referenceRoles: list(capability.referenceRoles, 24)
        .map((item) => trimTo(item, 64)).filter(Boolean),
      referenceBudget: Number.isInteger(capability.referenceBudget)
        ? Math.max(0, Math.min(24, capability.referenceBudget)) : 0,
      supportsLora: capability.supportsLora === true,
      loraCompatKey: nullableRef(capability.loraCompatKey),
      loraBudget: Number.isInteger(capability.loraBudget)
        ? Math.max(0, Math.min(8, capability.loraBudget)) : 0,
      multiCharacterPreservation: capability.multiCharacterPreservation === true,
      ...(capability.kind === 'video' ? {
        firstFrame: capability.firstFrame === true,
        lastFrame: capability.lastFrame === true,
        extension: capability.extension === true,
      } : {}),
    },
    bindings: {
      inferred: bindings.inferred === true,
      characterAppearances: list(bindings.characterAppearances, LOOM_LIMITS.VISUAL_BINDINGS_MAX)
        .filter((item) => item && typeof item === 'object' && nullableRef(item.characterId))
        .map((item) => ({
          characterId: nullableRef(item.characterId),
          wardrobeId: nullableRef(item.wardrobeId),
          expression: trimTo(item.expression, LOOM_LIMITS.VISUAL_NOTE_MAX),
          continuityNotes: trimTo(item.continuityNotes, LOOM_LIMITS.VISUAL_NOTE_MAX),
        })),
      placeId: nullableRef(bindings.placeId),
      objectIds: list(bindings.objectIds, LOOM_LIMITS.VISUAL_BINDINGS_MAX)
        .map(nullableRef).filter(Boolean),
      ...(protagonistBinding ? { protagonist: protagonistBinding } : {}),
    },
    assets: list(raw.assets, LOOM_LIMITS.VISUAL_PROVENANCE_ASSETS_MAX)
      .filter((item) => item && typeof item === 'object')
      .map((item) => {
        const fingerprinted = REPLAY_INPUT_ROOTS.has(item.inputRoot) && validDigest(item.sha256);
        const evidence = !legacyV11 && (REQUEST_INPUT_ROLES.has(item.role) || (canonFingerprints && fingerprinted));
        return {
          role: trimTo(item.role, 64), bindingId: nullableRef(item.bindingId),
          required: item.required === true, filename: evidence && safeFilename(item.filename) ? item.filename : trimTo(item.filename, 256),
          ...(evidence && fingerprinted ? { inputRoot: item.inputRoot, sha256: item.sha256,
            ...(has(item, 'strength') ? { strength: item.strength } : {}) } : {}),
        };
      }),
    adapters: list(raw.adapters, 8)
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        characterId: nullableRef(item.characterId), filename: !legacyV11 && REPLAY_ADAPTER_SOURCES.has(item.source) ? item.filename : trimTo(item.filename, 256),
        scale: Number.isFinite(item.scale) ? Math.max(0, Math.min(2, item.scale)) : 1,
        sha256: typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.sha256) ? item.sha256 : null,
        ...(!legacyV11 && REPLAY_ADAPTER_SOURCES.has(item.source) ? {
          source: item.source, ...(has(item, 'relativePath') ? { relativePath: item.relativePath } : {}),
        } : {}),
      })),
    omitted: list(raw.omitted, LOOM_LIMITS.VISUAL_PROVENANCE_MESSAGES_MAX)
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        role: trimTo(item.role, 64), bindingId: nullableRef(item.bindingId),
        reason: trimTo(item.reason, 80),
        ...(item.filename ? { filename: trimTo(item.filename, 256) } : {}),
      })),
    warnings: (Array.isArray(raw.warnings) ? raw.warnings : [])
      .map((item) => trimTo(item, LOOM_LIMITS.VISUAL_NOTE_MAX)).filter(Boolean)
      .slice(0, LOOM_LIMITS.VISUAL_PROVENANCE_MESSAGES_MAX),
    temporalSourceNodeId: nullableRef(raw.temporalSourceNodeId),
    ...(typeof raw.compiledPrompt === 'string' ? { compiledPrompt: legacyV11 ? trimTo(raw.compiledPrompt, 8000) : raw.compiledPrompt } : {}),
    ...(typeof raw.compiledNegativePrompt === 'string' ? { compiledNegativePrompt: legacyV11 ? trimTo(raw.compiledNegativePrompt, 8000) : raw.compiledNegativePrompt } : {}),
    ...(!legacyV11 ? Object.fromEntries(['authoredPrompt', 'authoredNegativePrompt', 'renderedPrompt', 'visualProfile', 'visualProfileOverride']
      .filter(key => has(raw, key)).map(key => [key, raw[key]])) : {}),
    referenceImageStrengths: (Array.isArray(raw.referenceImageStrengths) ? raw.referenceImageStrengths : [])
      .filter((value) => Number.isFinite(value))
      .map((value) => Math.max(0, Math.min(1, value)))
      .slice(0, LOOM_LIMITS.VISUAL_PROVENANCE_ASSETS_MAX),
    ...(isNonBlankStr(raw.assetId) ? { assetId: nullableRef(raw.assetId) } : {}),
    ...(raw.render && typeof raw.render === 'object' ? {
      render: {
        provider: trimTo(raw.render.provider, 40),
        modelId: nullableRef(raw.render.modelId),
        modelRevision: nullableRef(raw.render.modelRevision),
        parameters: productionParameters,
      },
    } : {}),
    compiledAt: isNonBlankStr(raw.compiledAt) ? raw.compiledAt : null,
  };
}

/**
 * Check if a manifest or asset is safe for live voice. Occupancy is optional: a clip without a
 * manifest is safe, and only a manifest that records speech or loud sound blocks.
 */
export function isAssetSafeForLiveVoice(manifest) {
  if (!manifest) return true;
  return validateAudioOccupancy(manifest).safeForLiveVoice === true;
}

/**
 * The voice a character speaks with in live conversation. `profiles` are the approved ones enabled for live
 * use, and `voiceId` is the character's built-in voice, which counts when there is none. `status` is `ready`,
 * `live-use-off` when a voice is approved but not enabled for live use, or `missing`.
 */
export function selectLiveVoice(profiles, { characterId, universeId = null, voiceId = null }) {
  const approved = (Array.isArray(profiles) ? profiles : []).filter((profile) => (
    profile?.approval?.status === 'approved'
    && profile.binding?.characterId === characterId
    && (universeId === null || profile.binding?.universeId === universeId)
  ));
  const live = approved.filter((profile) => profile.routes?.interactive?.enabled === true);
  const status = live.length || voiceId ? 'ready' : approved.length ? 'live-use-off' : 'missing';
  return { profiles: live, status };
}

/**
 * Transport-neutral live-input admission for runtime v1. A missing playback
 * mode retains the persisted legacy decision default; an explicit cut never
 * opens a conversation even if a stale player reports the hold phase.
 *
 * A scene's `protagonistPresence` says who is in the picture. It refuses input only in a helper story, where
 * the viewer talks to that person. An enabled live window that says `onscreen` refuses in every story.
 * `liveInputAllowed` in the exported player must give the same answers.
 */
export function evaluateFableLoomLiveInput({ node, phase, asset, participationMode } = {}) {
  if (!node) return { allowed: false, reason: 'NODE_NOT_FOUND' };
  if (node.isEnding) return { allowed: false, reason: 'STORY_ENDED' };
  if (node.audienceConnection !== 'connected') {
    return { allowed: false, reason: 'AUDIENCE_DISCONNECTED' };
  }
  if (asFableLoomPlaybackMode(node.playbackMode) !== 'decision') {
    return { allowed: false, reason: 'PLAYBACK_NOT_DECISION' };
  }
  if (phase !== 'hold') {
    return { allowed: false, reason: 'PLAYBACK_NOT_IN_HOLD_PHASE' };
  }
  const presenceSource = participationMode === 'helper' ? node : { interactionWindow: node.interactionWindow };
  if (resolveFableLoomProtagonistPresence(presenceSource) === 'onscreen') {
    return { allowed: false, reason: 'PROTAGONIST_ONSCREEN' };
  }
  if (asset) {
    const occupancy = asset.manifest || asset.audioOccupancy || asset;
    if (asset.safeForLiveVoice === false
      || occupancy.safeForLiveVoice === false || !isAssetSafeForLiveVoice(occupancy)) {
      return { allowed: false, reason: 'HOLD_ASSET_OCCUPIED_BY_DIALOGUE' };
    }
  }
  return { allowed: true };
}

/**
 * Sanitize playbackAssets node field.
 */
export function sanitizePlaybackAssets(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const entryVideoHistoryId = isSafeVideoHistoryId(raw.entryVideoHistoryId)
    ? raw.entryVideoHistoryId
    : null;

  const holdLoopVideoHistoryIds = (Array.isArray(raw.holdLoopVideoHistoryIds) ? raw.holdLoopVideoHistoryIds : [])
    .filter(isSafeVideoHistoryId)
    .slice(0, LOOM_LIMITS.HOLD_LOOPS_MAX);

  const exitByTransition = {};
  if (raw.exitByTransition && typeof raw.exitByTransition === 'object') {
    for (const [trId, vid] of Object.entries(raw.exitByTransition)) {
      if (isNonBlankStr(trId) && isSafeVideoHistoryId(vid)) {
        exitByTransition[trId.slice(0, 80)] = vid;
      }
    }
  }

  const audioOccupancy = {};
  if (raw.audioOccupancy && typeof raw.audioOccupancy === 'object') {
    for (const [assetId, occ] of Object.entries(raw.audioOccupancy)) {
      if (isNonBlankStr(assetId) && occ && typeof occ === 'object') {
        audioOccupancy[assetId.slice(0, 200)] = validateAudioOccupancy(occ);
      }
    }
  }

  const visualConditioningByAsset = {};
  if (raw.visualConditioningByAsset && typeof raw.visualConditioningByAsset === 'object') {
    for (const [assetId, manifest] of Object.entries(raw.visualConditioningByAsset)) {
      if (!isSafeVideoHistoryId(assetId)) continue;
      const sanitized = sanitizeVisualConditioning(manifest);
      if (sanitized) visualConditioningByAsset[assetId] = sanitized;
    }
  }

  // If completely empty, return null
  if (!entryVideoHistoryId
    && !holdLoopVideoHistoryIds.length
    && !Object.keys(exitByTransition).length
    && !Object.keys(audioOccupancy).length
    && !Object.keys(visualConditioningByAsset).length) {
    return null;
  }

  return {
    entryVideoHistoryId,
    holdLoopVideoHistoryIds,
    exitByTransition,
    audioOccupancy,
    ...(Object.keys(visualConditioningByAsset).length ? { visualConditioningByAsset } : {}),
  };
}

/**
 * Sanitize interactionWindow node field.
 */
export function sanitizeInteractionWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const enabled = raw.enabled === true;
  const protagonistCharacterId = isNonBlankStr(raw.protagonistCharacterId)
    ? trimTo(raw.protagonistCharacterId, LOOM_LIMITS.REF_ID_MAX)
    : null;

  const protagonistPresence = FABLELOOM_PROTAGONIST_PRESENCE.includes(raw.protagonistPresence)
    ? raw.protagonistPresence
    : FABLELOOM_PROTAGONIST_PRESENCE_DEFAULT;

  const audioTarget = FABLELOOM_AUDIO_TARGETS.includes(raw.audioTarget)
    ? raw.audioTarget
    : FABLELOOM_AUDIO_TARGET_DEFAULT;

  const ambientDuckDb = Number.isFinite(raw.ambientDuckDb)
    ? clamp(
      Math.round(raw.ambientDuckDb),
      LOOM_LIMITS.AMBIENT_DUCK_DB_MIN,
      LOOM_LIMITS.AMBIENT_DUCK_DB_MAX,
    )
    : LOOM_LIMITS.AMBIENT_DUCK_DB_DEFAULT;

  const holdLoopRotation = FABLELOOM_HOLD_ROTATION_MODES.includes(raw.holdLoopRotation)
    ? raw.holdLoopRotation
    : FABLELOOM_HOLD_ROTATION_MODE_DEFAULT;

  return {
    enabled,
    protagonistCharacterId,
    protagonistPresence,
    audioTarget,
    ambientDuckDb,
    holdLoopRotation,
  };
}

/** The reason why a scene takes no answer in the viewer's own words, in any player, or null when it takes one. */
export const answersRefusedBecause = (loom, node) => evaluateFableLoomLiveInput({
  node, phase: 'hold', participationMode: loom?.participationMode,
}).reason || null;

/** True when a scene offers typed and spoken answers, but play refuses them because the protagonist is in the picture. */
export const onscreenProtagonistRefusesAnswers = (loom, node) => answersRefusedBecause(loom, node) === 'PROTAGONIST_ONSCREEN';

/** Resolve which video asset should be active for a given playback phase and node. */
export function resolvePlaybackPhaseAsset({
  node,
  phase = 'entry',
  activeHoldIndex = 0,
  transitionId = null,
} = {}) {
  if (!node) {
    return {
      phase: 'ended',
      videoHistoryId: null,
      audioOccupancy: null,
      safeForLiveVoice: true,
      isEntry: false,
      isHold: false,
      isExit: false,
    };
  }

  const { entry, holds, exits } = resolveSceneClips(node);
  let selectedVideoId = null;
  let effectivePhase = phase;

  if (effectivePhase === 'entry') {
    selectedVideoId = entry;
    // Without a main clip, a scene opens on its hold loop.
    if (!selectedVideoId && holds.length) {
      selectedVideoId = holds[0];
      effectivePhase = 'hold';
    }
  } else if (effectivePhase === 'hold') {
    const holdIds = holds.length ? holds : [entry].filter(Boolean);
    if (holdIds.length) selectedVideoId = holdIds[activeHoldIndex % holdIds.length];
  } else if (effectivePhase === 'exit') {
    selectedVideoId = exits[transitionId] || null;
  }

  const occupancy = selectedVideoId && node.playbackAssets?.audioOccupancy?.[selectedVideoId];
  const audioOccupancy = occupancy ? validateAudioOccupancy(occupancy) : null;

  return {
    phase: effectivePhase,
    videoHistoryId: selectedVideoId,
    audioOccupancy,
    safeForLiveVoice: isAssetSafeForLiveVoice(audioOccupancy),
    isEntry: effectivePhase === 'entry',
    isHold: effectivePhase === 'hold',
    isExit: effectivePhase === 'exit',
  };
}

/**
 * The clips that repeat while a scene waits for an answer, each with what its sound would talk over. Without a
 * hold loop, a live scene waits on its main clip (`isMain`). A clip without a sound record has nothing to report.
 */
export function inspectWaitingClips(node) {
  const { entry, holds } = resolveSceneClips(node);
  const isMain = !holds.length && Boolean(node.interactionWindow?.enabled && sceneTakesChoice(node) && entry);
  return (isMain ? [entry] : holds).flatMap((clipId) => {
    const occupancy = node.playbackAssets?.audioOccupancy?.[clipId];
    if (!occupancy) return [];
    const { characterDialogue, effects, clipping, peakDb } = validateAudioOccupancy(occupancy);
    return [{
      clipId, isMain, peakDb, isClipped: clipping,
      hasSpeech: characterDialogue.length > 0, hasBlockingEffects: effects.some((effect) => effect.blocking),
    }];
  });
}

/** Reader-facing scene shape for the play panel and hosted play. Trigger phrases stay out of it. */
export const publicNode = (node, loom = null) => ({
  id: node.id,
  title: node.title,
  prose: node.prose,
  ...(node.shot ? { shot: node.shot } : {}),
  image: node.image,
  videoHistoryId: node.videoHistoryId,
  playbackAssets: node.playbackAssets || null,
  interactionWindow: node.interactionWindow || null,
  protagonistPresence: resolveFableLoomProtagonistPresence(node, loom),
  playbackMode: node.playbackMode,
  audienceConnection: asFableLoomAudienceConnection(node.audienceConnection),
  isEnding: node.isEnding,
  endingLabel: node.endingLabel,
  choices: (node.transitions || []).map((t) => ({ id: t.id, intent: t.intent })),
});

/**
 * Inspect a scene node for production readiness and live voice safety.
 * Pure deterministic preflight check — NO AI / provider calls!
 * `voiceProfiles` null means that the caller has not read them, so the check says nothing about the voice, nor
 * about a character whose Universe is not given: it can still be loading. With them, no Universe means that it is gone.
 */
export function inspectNodeProductionReadiness(node, { universe = null, loom = null, voiceProfiles = null } = {}) {
  const findings = [];
  const push = (code, severity, message, remediation, extra = {}) => {
    findings.push({ code, severity, message, remediation, ...extra });
  };

  if (!node) {
    return { ready: false, findings: [{ code: 'NO_NODE', severity: 'error', message: 'No scene provided.', remediation: 'Select a scene.' }] };
  }

  const { entry, holds, exits } = resolveSceneClips(node);
  const interaction = node.interactionWindow;

  for (const { clipId, isMain, hasSpeech, hasBlockingEffects, isClipped } of inspectWaitingClips(node)) {
    const clip = isMain ? 'Main clip' : 'Hold loop';
    if (hasSpeech) {
      push(
        'HOLD_ASSET_HAS_DIALOGUE',
        'error',
        `${clip} "${clipId}" contains rendered character dialogue and cannot open a live voice window.`,
        isMain ? 'Render a hold loop for this scene.' : 'Render dialogue separately or remove speech lane from hold loop.',
        { assetId: clipId },
      );
    }
    if (hasBlockingEffects) {
      push(
        'HOLD_ASSET_HAS_BLOCKING_EFFECTS',
        interaction?.enabled ? 'error' : 'warning',
        `${clip} "${clipId}" contains author-marked voice-blocking sound effects.`,
        'Adjust effect intervals or unmark blocking flag.',
        { assetId: clipId },
      );
    }
    if (isClipped) {
      push(
        'HOLD_ASSET_HAS_CLIPPING',
        'error',
        `${clip} "${clipId}" contains clipped audio and cannot open a live voice window.`,
        'Remaster the clip below digital full scale.',
        { assetId: clipId },
      );
    }
  }

  // Check interaction window prerequisites
  if (interaction?.enabled) {
    if (node.isEnding) {
      push(
        'INTERACTION_ON_ENDING',
        'error',
        'Live interaction cannot be enabled on an ending scene.',
        'Disable live interaction on ending scene.',
      );
    }

    if (node.playbackMode === 'cut') {
      push(
        'INTERACTION_ON_CUT',
        'error',
        'Live conversation is on in an automatic cut, where it never opens.',
        'Turn live conversation off in this scene, or make it a decision.',
      );
    }

    if (interaction.protagonistPresence === 'onscreen') {
      push(
        'PROTAGONIST_ONSCREEN',
        'error',
        'Live conversation is on with the protagonist on screen, where it never opens.',
        'Set the protagonist presence to off-screen, or turn live conversation off.',
      );
    }

    const characterId = liveCharacterId(node, loom);
    if (!characterId) {
      push(
        'MISSING_PROTAGONIST_CHARACTER',
        'error',
        'Live interaction is enabled but no protagonist character is bound.',
        'Select a protagonist character in scene settings.',
      );
    } else if (voiceProfiles || Array.isArray(universe?.characters)) {
      const character = universe?.characters?.find((c) => c.id === characterId);
      const voice = character && voiceProfiles
        && selectLiveVoice(voiceProfiles, { characterId, universeId: universe.id, voiceId: character.voiceId }).status;
      if (voice === 'missing') {
        push(
          'LIVE_VOICE_MISSING',
          'error',
          `${character.name || characterId} has no approved voice for the live conversation.`,
          'Create and approve a voice for this character in Voice Lab.',
        );
      } else if (voice === 'live-use-off') {
        push(
          'LIVE_VOICE_USE_OFF',
          'error',
          `${character.name || characterId} has an approved voice, but live use is off for it.`,
          'Qualify its interactive route in Voice Lab on the character sheet.',
        );
      }
      if (!character) {
        push(
          'PROTAGONIST_NOT_IN_UNIVERSE',
          'error',
          `Bound protagonist character "${characterId}" does not exist in the linked Universe.`,
          loom?.protagonistCharacterId
            ? 'Choose another protagonist in Story settings, or restore the character.'
            : 'Choose another character for this scene, or restore the missing one.',
        );
      }
    }

    if (liveAnswersOff(loom, node)) {
      const helper = loom?.participationMode === 'helper';
      push(
        'DISCONNECTED_INTERACTION',
        'error',
        helper
          ? 'Live interaction is enabled while the audience communication channel is disconnected.'
          : 'Live conversation is on, but typed and spoken answers are off, so it never opens.',
        helper
          ? 'Set audience connection to connected or disable interaction.'
          : 'Turn "Typed and spoken answers" on in this scene, or turn live conversation off.',
      );
    }

    if (!holds.length && !entry) {
      push(
        'NO_HOLD_ASSET',
        'warning',
        'No hold loop or video asset is rendered for this live conversation scene.',
        'Generate or attach a hold loop video asset.',
      );
    }
  }

  if (!interaction?.enabled && onscreenProtagonistRefusesAnswers(loom, node)) {
    push(
      'PROTAGONIST_ONSCREEN',
      'warning',
      'The protagonist is on screen, so viewers can only use the choice buttons here.',
      'Set the visual protagonist presence to off-screen to accept typed and spoken answers.',
    );
  }

  // Optional transition exit check
  const transitions = node.transitions || [];
  const missingExits = transitions.filter((t) => !exits[t.id]);
  if (missingExits.length > 0 && Object.keys(exits).length > 0) {
    push(
      'PARTIAL_EXIT_CLIPS',
      'info',
      `${missingExits.length} of ${transitions.length} transition(s) do not have exit clips and will cut directly to target scene.`,
      'Render and attach matching exit clips if continuous transition is desired.',
    );
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    ready: errorCount === 0,
    errorCount,
    warningCount,
    findings,
  };
}

/**
 * Inspect the scenes of an episode that a viewer can reach for production readiness. `findings` lists every
 * scene's findings in scene order, and `liveSceneCount` is how many of the scenes have live conversation on.
 */
export function inspectEpisodeProductionReadiness(episode, { universe = null, loom = null, voiceProfiles = null } = {}) {
  const { depthById } = computeGraphLayers(episode);
  const nodes = (episode?.nodes || []).filter(({ id }) => depthById.has(id));
  const nodeResults = {};
  const findings = [];
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const node of nodes) {
    const res = inspectNodeProductionReadiness(node, { universe, loom, voiceProfiles });
    nodeResults[node.id] = res;
    findings.push(...res.findings.map((finding) => ({ ...finding, nodeId: node.id })));
    totalErrors += res.errorCount;
    totalWarnings += res.warningCount;
  }

  return {
    ready: totalErrors === 0,
    totalErrors,
    totalWarnings,
    liveSceneCount: nodes.filter(({ interactionWindow }) => interactionWindow?.enabled).length,
    findings,
    nodeResults,
  };
}
