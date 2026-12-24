/**
 * FableLoom episodic continuity review.
 *
 * FableLoom episodic continuity review: multi-vector deterministic checks for visual entity bindings,
 * convergence clarity, voice profile approval, pronunciation anchors, and playback safety.
 *
 * Deterministic, multi-vector continuity checks across an episode graph:
 * - Visual entity bindings (characters, wardrobes, places, objects)
 * - Graph convergence & temporal continuity source unambiguousness
 * - Voice profile approval for live interaction
 * - Pronunciation anchor coverage for Universe terminology
 * - Audio occupancy safety (no dialogue on hold loops, blocking effects)
 * - Live interaction window readiness & protagonist presence safety
 *
 * Produces structured findings without automatic mutations.
 */

import { asArray } from '../arrayUtils.js';
import { computeTopologicalNodeOrder, isLockedCanon } from './fableLoomProduction.js';
import { castWithoutIdentity, resolveSceneCast } from './fableLoomCast.js';
import { resolveContinuitySources } from './fableLoomGraph.js';
import { liveAnswersOff } from './fableLoomParticipation.js';
import {
  liveCharacterId,
  onscreenProtagonistRefusesAnswers,
  resolveFableLoomProtagonistPresence,
  selectLiveVoice,
  validateAudioOccupancy,
} from './fableLoomPlayback.js';
import { resolveSceneClips } from './fableLoomClips.js';
import { characterIdentityPackReadiness } from '../story/storyBible.js';
import { isNonBlankStr } from '../textUtils.js';

export const CONTINUITY_CODES = Object.freeze({
  MISSING_UNIVERSE_CHARACTER: 'MISSING_UNIVERSE_CHARACTER',
  MISSING_UNIVERSE_PLACE: 'MISSING_UNIVERSE_PLACE',
  MISSING_UNIVERSE_OBJECT: 'MISSING_UNIVERSE_OBJECT',
  MISSING_WARDROBE_REFERENCE: 'MISSING_WARDROBE_REFERENCE',
  CAST_IDENTITY_PACK_NOT_READY: 'CAST_IDENTITY_PACK_NOT_READY',
  WARDROBE_DRIFT: 'WARDROBE_DRIFT',
  CANONICAL_PROTAGONIST_UNRESOLVED: 'CANONICAL_PROTAGONIST_UNRESOLVED',
  CANONICAL_WARDROBE_UNRESOLVED: 'CANONICAL_WARDROBE_UNRESOLVED',
  CANONICAL_IDENTITY_PACK_NOT_READY: 'CANONICAL_IDENTITY_PACK_NOT_READY',
  PROTAGONIST_BINDING_MISMATCH: 'PROTAGONIST_BINDING_MISMATCH',
  PROTAGONIST_VISUAL_BINDING_WHILE_OFFSCREEN: 'PROTAGONIST_VISUAL_BINDING_WHILE_OFFSCREEN',
  CANONICAL_WARDROBE_DRIFT: 'CANONICAL_WARDROBE_DRIFT',
  AMBIGUOUS_CONVERGENCE: 'AMBIGUOUS_CONVERGENCE',
  NO_APPROVED_VOICE_PROFILE: 'NO_APPROVED_VOICE_PROFILE',
  LIVE_VOICE_USE_OFF: 'LIVE_VOICE_USE_OFF',
  LIVE_CHARACTER_NOT_CHOSEN: 'LIVE_CHARACTER_NOT_CHOSEN',
  LIVE_CHARACTER_UNRESOLVED: 'LIVE_CHARACTER_UNRESOLVED',
  BOUND_CANON_WITHOUT_UNIVERSE: 'BOUND_CANON_WITHOUT_UNIVERSE',
  MISSING_PRONUNCIATION_ANCHOR: 'MISSING_PRONUNCIATION_ANCHOR',
  HOLD_LOOP_HAS_DIALOGUE: 'HOLD_LOOP_HAS_DIALOGUE',
  HOLD_LOOP_HAS_BLOCKING_EFFECTS: 'HOLD_LOOP_HAS_BLOCKING_EFFECTS',
  HOLD_LOOP_HAS_CLIPPING: 'HOLD_LOOP_HAS_CLIPPING',
  PROTAGONIST_ONSCREEN_INTERACTION: 'PROTAGONIST_ONSCREEN_INTERACTION',
  ONSCREEN_PROTAGONIST_REFUSES_ANSWERS: 'ONSCREEN_PROTAGONIST_REFUSES_ANSWERS',
  INTERACTION_ON_ENDING_OR_CUT: 'INTERACTION_ON_ENDING_OR_CUT',
  DISCONNECTED_INTERACTION_CHANNEL: 'DISCONNECTED_INTERACTION_CHANNEL',
  UNREACHABLE_SCENE_CONTINUITY: 'UNREACHABLE_SCENE_CONTINUITY',
});

/** Errors that only the author can repair. The AI editor gets none of them and does not have to clear them. */
export const AUTHOR_ONLY_CONTINUITY_CODES = Object.freeze([
  CONTINUITY_CODES.MISSING_WARDROBE_REFERENCE,
  CONTINUITY_CODES.CAST_IDENTITY_PACK_NOT_READY,
  CONTINUITY_CODES.NO_APPROVED_VOICE_PROFILE,
  CONTINUITY_CODES.LIVE_VOICE_USE_OFF,
  CONTINUITY_CODES.LIVE_CHARACTER_NOT_CHOSEN,
  CONTINUITY_CODES.LIVE_CHARACTER_UNRESOLVED,
  CONTINUITY_CODES.BOUND_CANON_WITHOUT_UNIVERSE,
  CONTINUITY_CODES.HOLD_LOOP_HAS_DIALOGUE,
  CONTINUITY_CODES.HOLD_LOOP_HAS_BLOCKING_EFFECTS,
  CONTINUITY_CODES.HOLD_LOOP_HAS_CLIPPING,
  CONTINUITY_CODES.PROTAGONIST_ONSCREEN_INTERACTION,
]);

/**
 * Universe terminology (character names/aliases, places, objects) that scene
 * prose may mention, plus the terms that already carry a pronunciation anchor.
 */
function collectUniversePronunciationLexicon(universe) {
  const universeTerms = new Set();
  const definedPronunciations = new Set();
  if (!universe) return { universeTerms, definedPronunciations };

  for (const char of asArray(universe.characters)) {
    if (char.name) universeTerms.add(char.name.toLowerCase());
    for (const alias of asArray(char.aliases)) universeTerms.add(alias.toLowerCase());
    for (const p of asArray(char.voiceCanon?.pronunciations)) {
      if (p.term) definedPronunciations.add(p.term.toLowerCase());
    }
  }
  for (const place of asArray(universe.places)) {
    if (place.name) universeTerms.add(place.name.toLowerCase());
  }
  for (const obj of asArray(universe.objects)) {
    if (obj.name) universeTerms.add(obj.name.toLowerCase());
  }
  return { universeTerms, definedPronunciations };
}

function evaluateCanonicalProtagonist({ universe, canonicalProtagonistId, canonicalWardrobeId, push }) {
  const canonicalProtagonist = canonicalProtagonistId && Array.isArray(universe?.characters)
    ? universe.characters.find((character) => character.id === canonicalProtagonistId)
    : null;
  if (canonicalProtagonistId && !universe) {
    push({
      category: 'visual',
      severity: 'error',
      code: CONTINUITY_CODES.CANONICAL_PROTAGONIST_UNRESOLVED,
      message: `Canonical protagonist "${canonicalProtagonistId}" cannot be resolved because the linked Universe is unavailable.`,
      remediation: 'Restore the linked Universe before reviewing or rendering character continuity.',
      characterId: canonicalProtagonistId,
    });
  } else if (canonicalProtagonistId && !canonicalProtagonist) {
    push({
      category: 'visual',
      severity: 'error',
      code: CONTINUITY_CODES.CANONICAL_PROTAGONIST_UNRESOLVED,
      message: `Canonical protagonist "${canonicalProtagonistId}" is not present in the linked Universe.`,
      remediation: 'Choose an existing Universe character or restore the missing character.',
      characterId: canonicalProtagonistId,
    });
  } else if (canonicalProtagonist && canonicalWardrobeId) {
    const wardrobeExists = Array.isArray(canonicalProtagonist.wardrobes)
      && canonicalProtagonist.wardrobes.some((wardrobe) => wardrobe.id === canonicalWardrobeId);
    if (!wardrobeExists) {
      push({
        category: 'visual',
        severity: 'error',
        code: CONTINUITY_CODES.CANONICAL_WARDROBE_UNRESOLVED,
        message: `Canonical wardrobe "${canonicalWardrobeId}" is not present on protagonist "${canonicalProtagonistId}".`,
        remediation: 'Choose a wardrobe from the protagonist character sheet or clear the stale reference.',
        characterId: canonicalProtagonistId,
      });
    }
  }
  if (canonicalProtagonist) {
    const identityReadiness = characterIdentityPackReadiness(canonicalProtagonist);
    if (identityReadiness.status !== 'ready') {
      push({
        category: 'visual',
        severity: 'warning',
        code: CONTINUITY_CODES.CANONICAL_IDENTITY_PACK_NOT_READY,
        message: `Canonical protagonist "${canonicalProtagonist.name || canonicalProtagonistId}" identity pack is ${identityReadiness.status}; canon-locked storyboard renders need approved neutral, profile, and full-body references.`,
        remediation: 'Open the Universe character sheet and approve one neutral, profile, and full-body reference image.',
        characterId: canonicalProtagonistId,
      });
    }
  }
}

function evaluateGraphReachabilityAndConvergence({ nodeById, unreachableNodeIds, continuityByNodeId, push }) {
  for (const nodeId of unreachableNodeIds) {
    const node = nodeById.get(nodeId);
    push({
      category: 'graph',
      severity: 'warning',
      code: CONTINUITY_CODES.UNREACHABLE_SCENE_CONTINUITY,
      message: `Scene "${node?.title || nodeId}" is unreachable from opening scene and will not be reached in story continuity.`,
      remediation: 'Connect an incoming transition from a reachable scene or mark as opening scene.',
      nodeId,
    });
  }

  for (const [nodeId, { reason, incomingCount }] of continuityByNodeId) {
    const problem = {
      'invalid-explicit-source': 'names a continuity source that does not lead into it.',
      'circular-source': 'names a continuity source that itself follows from this scene.',
      'ambiguous-convergence': `has ${incomingCount} incoming paths without an explicit visual continuity source.`,
    }[reason];
    if (!problem || unreachableNodeIds.has(nodeId)) continue;
    const node = nodeById.get(nodeId);
    push({
      category: 'graph',
      severity: reason === 'ambiguous-convergence' && !isLockedCanon(node) ? 'info' : 'error',
      code: CONTINUITY_CODES.AMBIGUOUS_CONVERGENCE,
      message: `Scene "${node.title || nodeId}" ${problem}`,
      remediation: node.visualCanon
        ? 'Set its continuity source to an earlier scene that leads into it.'
        : 'No change is needed. To choose the scene its image follows, bind it to Universe canon.',
      nodeId,
    });
  }
}

function evaluateCanonicalAndGraphContinuity({
  universe, canonicalProtagonistId, canonicalWardrobeId, nodeById,
  unreachableNodeIds, continuityByNodeId, push,
}) {
  evaluateCanonicalProtagonist({ universe, canonicalProtagonistId, canonicalWardrobeId, push });
  evaluateGraphReachabilityAndConvergence({
    nodeById, unreachableNodeIds, continuityByNodeId, push,
  });
}

/** Protagonist-specific visual bindings: off-screen leaks, interaction mismatch, wardrobe drift. */
function evaluateProtagonistVisualBindings({
  node, loom, visualCanon, canonicalProtagonistId, canonicalWardrobeId,
  interactionProtagonistId, sceneProtagonistIds, protagonistPresence, push,
}) {
  const appearances = asArray(visualCanon.characterAppearances);
  const protagonistAppearances = appearances.filter((appearance) => (
    sceneProtagonistIds.has(appearance?.characterId)
  ));
  if (protagonistPresence === 'offscreen' && protagonistAppearances.length) {
    push({
      category: 'visual',
      severity: 'warning',
      code: CONTINUITY_CODES.PROTAGONIST_VISUAL_BINDING_WHILE_OFFSCREEN,
      message: `Scene "${node.title || node.id}" is marked off-screen for the protagonist but still declares a protagonist visual binding; the render compiler will omit it.`,
      remediation: 'Remove the protagonist from this scene cast, or mark the beat on-screen if the audience should see them.',
      nodeId: node.id,
      characterId: interactionProtagonistId || canonicalProtagonistId,
    });
  }
  if (canonicalProtagonistId && interactionProtagonistId
    && interactionProtagonistId !== canonicalProtagonistId) {
    push({
      category: 'playback',
      severity: 'error',
      code: CONTINUITY_CODES.PROTAGONIST_BINDING_MISMATCH,
      message: `Live interaction in scene "${node.title || node.id}" binds protagonist "${interactionProtagonistId}" instead of the loom's canonical protagonist "${canonicalProtagonistId}".`,
      remediation: 'Use the canonical protagonist selected in Story settings so voice and visual identity stay aligned.',
      nodeId: node.id,
      characterId: interactionProtagonistId,
    });
  }
  if (canonicalProtagonistId && canonicalWardrobeId && protagonistPresence !== 'offscreen') {
    for (const appearance of protagonistAppearances.filter(
      (item) => item.characterId === canonicalProtagonistId,
    )) {
      if (appearance.wardrobeId && appearance.wardrobeId !== canonicalWardrobeId) {
        push({
          category: 'visual',
          severity: loom.protagonistWardrobeLocked === true ? 'warning' : 'info',
          code: CONTINUITY_CODES.CANONICAL_WARDROBE_DRIFT,
          message: `Scene "${node.title || node.id}" selects wardrobe "${appearance.wardrobeId}" for the canonical protagonist instead of "${canonicalWardrobeId}".`,
          remediation: loom.protagonistWardrobeLocked === true
            ? 'Keep the scene wardrobe on the locked canonical reference or change the loom wardrobe deliberately in Story settings.'
            : 'Confirm the wardrobe change is intentional, or select the loom canonical wardrobe for this scene.',
          nodeId: node.id,
          characterId: canonicalProtagonistId,
        });
      }
    }
  }
}

/** Every character, wardrobe, place and object a scene binds must exist in the Universe. */
function evaluateUniverseEntityBindings({ node, loom, universe, visualCanon, push }) {
  const characterById = new Map(asArray(universe.characters).map((character) => [character.id, character]));
  const { appearances } = node.visualCanon
    ? resolveSceneCast(asArray(visualCanon.characterAppearances), { node, loom, characterById })
    : { appearances: [] };
  for (const app of appearances) {
    const charId = app.characterId;
    const char = characterById.get(charId);
    if (!char) {
      push({
        category: 'visual',
        severity: 'error',
        code: CONTINUITY_CODES.MISSING_UNIVERSE_CHARACTER,
        message: `Bound character "${charId}" in scene "${node.title || node.id}" does not exist in Universe.`,
        remediation: 'Rebind to an existing Universe character or create the character in Universe.',
        nodeId: node.id,
        characterId: charId,
      });
    } else if (app.wardrobeId && app.wardrobeId !== loom?.protagonistWardrobeId) {
      const wardrobeExists = Array.isArray(char.wardrobes) && char.wardrobes.some((w) => w.id === app.wardrobeId);
      if (!wardrobeExists) {
        push({
          category: 'visual',
          severity: 'error',
          code: CONTINUITY_CODES.MISSING_WARDROBE_REFERENCE,
          message: `Bound wardrobe "${app.wardrobeId}" for character "${char.name || charId}" in scene "${node.title || node.id}" is not in Universe character wardrobes.`,
          remediation: 'Select an approved wardrobe from Universe character sheet.',
          nodeId: node.id,
          characterId: charId,
        });
      }
    }
  }

  // Only a new image needs them. One that exists stays usable.
  for (const character of isLockedCanon(node) && !node.image ? castWithoutIdentity(appearances, characterById) : []) {
    push({
      category: 'visual',
      severity: 'error',
      code: CONTINUITY_CODES.CAST_IDENTITY_PACK_NOT_READY,
      message: `Scene "${node.title || node.id}" is locked to canon, but the identity images of "${character.name || character.id}" are not ready.`,
      remediation: 'Open the Universe character sheet and approve one neutral, profile, and full-body reference image.',
      nodeId: node.id,
      characterId: character.id,
    });
  }

  if (visualCanon.placeId && !universe.places?.find((p) => p.id === visualCanon.placeId)) {
    push({
      category: 'visual',
      severity: 'error',
      code: CONTINUITY_CODES.MISSING_UNIVERSE_PLACE,
      message: `Bound place "${visualCanon.placeId}" in scene "${node.title || node.id}" does not exist in Universe.`,
      remediation: 'Rebind to an existing Universe location.',
      nodeId: node.id,
    });
  }

  for (const objId of asArray(visualCanon.objectIds)) {
    if (!universe.objects?.find((o) => o.id === objId)) {
      push({
        category: 'visual',
        severity: 'error',
        code: CONTINUITY_CODES.MISSING_UNIVERSE_OBJECT,
        message: `Bound object "${objId}" in scene "${node.title || node.id}" does not exist in Universe.`,
        remediation: 'Rebind to an existing Universe object.',
        nodeId: node.id,
      });
    }
  }
}

function evaluateSceneVisualCanonBindings(args) {
  evaluateProtagonistVisualBindings(args);
  evaluateUniverseEntityBindings(args);
}

/** Adjacent-scene wardrobe change against the scene this one continues from, in the outfits that a render uses. */
function evaluatePredecessorWardrobeContinuity({ node, loom, universe, continuityByNodeId, push }) {
  const predNode = continuityByNodeId.get(node.id).source;
  if (!node.visualCanon || !predNode?.visualCanon) return;
  const characterById = new Map(asArray(universe?.characters).map((character) => [character.id, character]));
  const [predAppearances, currentAppearances] = [predNode, node].map((scene) => resolveSceneCast(
    asArray(scene.visualCanon.characterAppearances), { node: scene, loom, characterById },
  ).appearances);

  for (const app of currentAppearances) {
    const predApp = predAppearances.find((a) => a.characterId === app.characterId);
    if (predApp && predApp.wardrobeId && app.wardrobeId && predApp.wardrobeId !== app.wardrobeId) {
      push({
        category: 'visual',
        severity: 'info',
        code: CONTINUITY_CODES.WARDROBE_DRIFT,
        message: `Character "${app.characterId}" changes wardrobe from "${predApp.wardrobeId}" to "${app.wardrobeId}" across adjacent scenes.`,
        remediation: 'Confirm wardrobe change is intentional in narrative continuity.',
        nodeId: node.id,
        characterId: app.characterId,
      });
    }
  }
}

/** The character a live conversation speaks as: chosen, in the Universe, and with a voice for live use. */
function evaluateLiveCharacter({ node, loom, universe, localVoiceProfiles, push }) {
  const scene = `scene "${node.title || node.id}"`;
  const charId = liveCharacterId(node, loom);
  if (!charId) {
    push({
      category: 'voice',
      severity: 'error',
      code: CONTINUITY_CODES.LIVE_CHARACTER_NOT_CHOSEN,
      message: `Live conversation is on in ${scene}, but no character is chosen for it.`,
      remediation: 'Choose the character who answers, or turn live conversation off.',
      nodeId: node.id,
    });
    return;
  }
  const character = asArray(universe?.characters).find(({ id }) => id === charId);
  if (!character) {
    push({
      category: 'voice',
      severity: 'error',
      code: CONTINUITY_CODES.LIVE_CHARACTER_UNRESOLVED,
      message: `Live interaction protagonist "${charId}" in ${scene} is not in the linked Universe.`,
      remediation: 'Choose an existing Universe character for the live conversation, or restore the missing one.',
      nodeId: node.id,
      characterId: charId,
    });
    return;
  }
  const { status } = selectLiveVoice(localVoiceProfiles, {
    characterId: charId, universeId: universe.id, voiceId: character.voiceId,
  });
  if (status === 'live-use-off') {
    push({
      category: 'voice',
      severity: 'error',
      code: CONTINUITY_CODES.LIVE_VOICE_USE_OFF,
      message: `Live interaction protagonist "${charId}" in ${scene} has an approved voice, but live use is off for it.`,
      remediation: 'Qualify its interactive route in Voice Lab on the character sheet.',
      nodeId: node.id,
      characterId: charId,
    });
  } else if (status === 'missing') {
    push({
      category: 'voice',
      severity: 'error',
      code: CONTINUITY_CODES.NO_APPROVED_VOICE_PROFILE,
      message: `Live interaction protagonist "${charId}" in ${scene} has no approved local voice profile in Voice Lab.`,
      remediation: 'Create and approve a local voice profile for this character in Voice Lab.',
      nodeId: node.id,
      characterId: charId,
    });
  }
}

/** Voice Lab approval for live interaction, and pronunciation anchors in prose. */
function evaluateNodeVoiceContinuity({
  node, loom, universe, localVoiceProfiles, interaction, universeTerms, definedPronunciations, push,
}) {
  if (interaction.enabled) evaluateLiveCharacter({ node, loom, universe, localVoiceProfiles, push });

  const sceneText = `${node.prose || ''} ${node.title || ''}`.toLowerCase();
  for (const term of universeTerms) {
    if (term.length >= 4 && sceneText.includes(term) && !definedPronunciations.has(term)) {
      push({
        category: 'voice',
        severity: 'info',
        code: CONTINUITY_CODES.MISSING_PRONUNCIATION_ANCHOR,
        message: `Universe term "${term}" appears in scene dialogue/prose without a defined pronunciation anchor.`,
        remediation: 'Add a pronunciation guide for this term in Universe voiceCanon.pronunciations.',
        nodeId: node.id,
      });
    }
  }
}

function evaluateHoldLoopAudio({ node, interaction, assets, push }) {
  for (const holdId of resolveSceneClips(node).holds) {
    const occ = assets.audioOccupancy?.[holdId];
    if (!occ) continue;
    const validated = validateAudioOccupancy(occ);
    if (validated.characterDialogue.length > 0) {
      push({
        category: 'playback',
        severity: 'error',
        code: CONTINUITY_CODES.HOLD_LOOP_HAS_DIALOGUE,
        message: `Hold loop "${holdId}" in scene "${node.title || node.id}" contains rendered dialogue and cannot be used for live interaction.`,
        remediation: 'Remove dialogue from hold loop or render as separate entry clip.',
        nodeId: node.id,
        assetId: holdId,
      });
    }
    if (validated.effects.some((e) => e.blocking)) {
      push({
        category: 'playback',
        severity: interaction.enabled ? 'error' : 'warning',
        code: CONTINUITY_CODES.HOLD_LOOP_HAS_BLOCKING_EFFECTS,
        message: `Hold loop "${holdId}" contains author-marked voice-blocking sound effects.`,
        remediation: 'Unmark blocking flag or adjust effect timing.',
        nodeId: node.id,
        assetId: holdId,
      });
    }
    if (validated.clipping) {
      push({
        category: 'playback',
        severity: 'error',
        code: CONTINUITY_CODES.HOLD_LOOP_HAS_CLIPPING,
        message: `Hold loop "${holdId}" contains clipped audio${validated.peakDb !== undefined ? ` (peak ${validated.peakDb} dBFS)` : ''}.`,
        remediation: 'Remaster the hold loop below digital full scale before enabling hosted interaction.',
        nodeId: node.id,
        assetId: holdId,
      });
    }
  }
}

function evaluateLiveInteractionSafety({ node, loom, interaction, push }) {
  if (!interaction.enabled) {
    if (!onscreenProtagonistRefusesAnswers(loom, node)) return;
    push({
      category: 'playback',
      severity: 'warning',
      code: CONTINUITY_CODES.ONSCREEN_PROTAGONIST_REFUSES_ANSWERS,
      message: `Scene "${node.title || node.id}" shows the protagonist, so hosted play and the exported player accept only the choice buttons there.`,
      remediation: 'Set the visual protagonist presence (protagonistPresence) to off-screen to accept typed and spoken answers.',
      nodeId: node.id,
    });
    return;
  }
  if (interaction.protagonistPresence === 'onscreen') {
    push({
      category: 'playback',
      severity: 'error',
      code: CONTINUITY_CODES.PROTAGONIST_ONSCREEN_INTERACTION,
      message: `Scene "${node.title || node.id}" has live conversation on with the protagonist on screen, so it never opens.`,
      remediation: 'Set the protagonist presence to off-screen, or turn live conversation off.',
      nodeId: node.id,
    });
  }
  if (node.isEnding || node.playbackMode === 'cut') {
    push({
      category: 'playback',
      severity: 'error',
      code: CONTINUITY_CODES.INTERACTION_ON_ENDING_OR_CUT,
      message: `Scene "${node.title || node.id}" has live interaction enabled on an ending or automatic cut scene.`,
      remediation: 'Disable live interaction on this scene or change playbackMode to decision.',
      nodeId: node.id,
    });
  }
  if (liveAnswersOff(loom, node)) {
    const helper = loom?.participationMode === 'helper';
    push({
      category: 'playback',
      severity: 'error',
      code: CONTINUITY_CODES.DISCONNECTED_INTERACTION_CHANNEL,
      message: helper
        ? `Scene "${node.title || node.id}" has live voice enabled while audience communication channel is disconnected.`
        : `Scene "${node.title || node.id}" has live conversation on, but typed and spoken answers are off, so it never opens.`,
      remediation: helper
        ? 'Set audience connection to connected or disable live interaction.'
        : 'Turn "Typed and spoken answers" on in this scene (audienceConnection "connected"), or turn live conversation off.',
      nodeId: node.id,
    });
  }
}

function evaluateNodePlaybackContinuity({ node, loom, interaction, assets, push }) {
  evaluateHoldLoopAudio({ node, interaction, assets, push });
  evaluateLiveInteractionSafety({ node, loom, interaction, push });
}

/**
 * Run comprehensive episodic continuity review.
 * Pure deterministic rule evaluation — NO unsolicited AI calls.
 *
 * Finding ids are assigned in emission order, so the evaluator sequence below
 * is part of the output contract.
 */
export function analyzeEpisodeContinuity({
  loom = null,
  episode = null,
  universe = null,
  localVoiceProfiles = [],
} = {}) {
  const findings = [];
  const push = ({ category, severity, code, message, remediation, nodeId = null, characterId = null, assetId = null }) => {
    findings.push({
      id: `finding-${findings.length + 1}`,
      category,
      severity, // 'error' | 'warning' | 'info'
      code,
      message,
      remediation,
      ...(nodeId ? { nodeId } : {}),
      ...(characterId ? { characterId } : {}),
      ...(assetId ? { assetId } : {}),
    });
  };

  const nodes = Array.isArray(episode?.nodes) ? episode.nodes : [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const {
    orderedNodes,
    unreachableNodeIds,
  } = computeTopologicalNodeOrder(episode);
  const continuityByNodeId = resolveContinuitySources(episode);

  const { universeTerms, definedPronunciations } = collectUniversePronunciationLexicon(universe);

  const canonicalProtagonistId = isNonBlankStr(loom?.protagonistCharacterId)
    ? loom.protagonistCharacterId
    : null;
  const canonicalWardrobeId = isNonBlankStr(loom?.protagonistWardrobeId)
    ? loom.protagonistWardrobeId
    : null;
  evaluateCanonicalAndGraphContinuity({
    universe, canonicalProtagonistId, canonicalWardrobeId, nodeById,
    unreachableNodeIds, continuityByNodeId, push,
  });

  for (const node of orderedNodes) {
    const visualCanon = node.visualCanon || {};
    const interaction = node.interactionWindow || {};
    const assets = node.playbackAssets || {};
    const interactionProtagonistId = isNonBlankStr(interaction.protagonistCharacterId)
      ? interaction.protagonistCharacterId
      : null;
    const sceneProtagonistIds = new Set(
      [canonicalProtagonistId, interactionProtagonistId].filter(Boolean),
    );
    const protagonistPresence = resolveFableLoomProtagonistPresence(node, loom);

    if (universe) {
      evaluateSceneVisualCanonBindings({
        node, loom, universe, visualCanon, canonicalProtagonistId, canonicalWardrobeId,
        interactionProtagonistId, sceneProtagonistIds, protagonistPresence, push,
      });
    } else if (node.visualCanon) {
      push({
        category: 'visual',
        severity: 'error',
        code: CONTINUITY_CODES.BOUND_CANON_WITHOUT_UNIVERSE,
        message: `Scene "${node.title || node.id}" is bound to Universe canon, but the story has no Universe.`,
        remediation: 'Untick "Bind this shot to Universe canon" in the scene, or restore the Universe of the story.',
        nodeId: node.id,
      });
    }
    evaluatePredecessorWardrobeContinuity({ node, loom, universe, continuityByNodeId, push });
    evaluateNodeVoiceContinuity({
      node, loom, universe, localVoiceProfiles, interaction, universeTerms, definedPronunciations, push,
    });
    evaluateNodePlaybackContinuity({ node, loom, interaction, assets, push });
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;
  const infoCount = findings.filter((f) => f.severity === 'info').length;

  const categoryCounts = {
    visual: findings.filter((f) => f.category === 'visual').length,
    voice: findings.filter((f) => f.category === 'voice').length,
    playback: findings.filter((f) => f.category === 'playback').length,
    graph: findings.filter((f) => f.category === 'graph').length,
  };

  return {
    passed: errorCount === 0,
    summary: {
      totalFindings: findings.length,
      errors: errorCount,
      warnings: warningCount,
      info: infoCount,
      categoryCounts,
    },
    nodesEvaluated: orderedNodes.length,
    findings,
  };
}
