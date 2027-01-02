/**
 * One table of Music Video shot fields: what a re-plan, a split and an approved edit do to each.
 *
 * `carryOver`, the split seed and `SCENE_SHOT_EDIT_FIELDS` in sceneListLogic.js derive from it,
 * and a test fails when the shot schema and this table disagree (#21614), so a new field
 * cannot merge without its answers.
 *
 * Rule values:
 *  - replan: 'keep'  copy from the old shot when it is set (truthy, non-empty array)
 *            'fresh' take the planner's value (the old shot's is dropped)
 *            'with:<key>' carried (or not) by <key>'s function rule
 *            fn(prior) -> patch merged over the planner's shot
 *  - split:  (applies to the pieces built after the first; the first piece IS the original shot,
 *            trimmed to its span, so it keeps every field; `applySceneSplit` then moves the effect
 *            on the cut out to the last piece and each glitch to the piece it plays in)
 *            'copy-with:<key>' like 'copy', but only while <key> is set
 *            'copy'  goes through the create schema and buildScene onto each cut piece
 *                    (only when set), so the piece starts from the shot's values
 *            'drop'  the piece starts from buildScene defaults
 *            'timing' the split plan sets it per piece
 *            'with:<key>' carried (or not) by <key>'s function rule
 *            fn(scene, { needsBeat }) -> patch applied to the piece after buildScene
 *  - editableUnderApproval: a director may change it within an approved shot (its span, wording,
 *    selected takes, or whether it plays as a clip or its still with an image effect) without
 *    adding a shot or lyric the storyboard approval did not cover
 * Pure: no imports from services.
 */
import { isEndFrameImageEffect } from './musicVideoImageEffects.js';

const isSet = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(value));

const rule = (replan, split, editableUnderApproval) => ({ replan, split, editableUnderApproval });

// What a re-plan keeps of a still's effect: the effect is the shot's picture, so the shot stays a still.
const keepStillEffect = (prior) => (prior.imageEffect && prior.visualLayer === 'still'
  ? { visualLayer: 'still', imageEffect: prior.imageEffect, ...(prior.imageEffectSec ? { imageEffectSec: prior.imageEffectSec } : {}) }
  : {});
const keepPhotoSequence = (prior) => (prior.photoSequence
  ? { photoSequence: prior.photoSequence, ...(prior.visualLayer === 'still' ? { visualLayer: 'still' } : {}) }
  : {});
const keepCameo = (prior) => (prior.cameoId
  ? { cameoId: prior.cameoId, ...(prior.cameoVariantId ? { cameoVariantId: prior.cameoVariantId } : {}), ...(prior.cameoLabel ? { cameoLabel: prior.cameoLabel } : {}) }
  : {});
// A split piece keeps the end frame only when the still plays an end-frame effect.
const splitEndFrame = (scene) => (scene.visualLayer === 'still' && isEndFrameImageEffect(scene.imageEffect) && scene.endImageId
  ? { endImageId: scene.endImageId, ...(scene.endFrameOff === true ? { endFrameOff: true } : {}) }
  : {});

export const SCENE_FIELD_RULES = {
  // Runtime keys the schema does not list (see SCENE_RUNTIME_KEYS).
  sceneId: rule((prior) => ({ sceneId: prior.sceneId }), 'drop', false),
  order: rule('fresh', 'drop', false),
  takes: rule((prior) => ({ takes: prior.takes || [] }), 'drop', false),
  direction: rule('keep', (scene) => (scene.direction ? { direction: structuredClone(scene.direction) } : {}), false),

  label: rule('fresh', 'timing', true),
  sectionLabel: rule('fresh', 'copy', false),
  prompt: rule('fresh', 'copy', true),
  framePrompt: rule('fresh', 'copy', true),
  startSec: rule('fresh', 'timing', true),
  endSec: rule('fresh', 'timing', true),
  beatAligned: rule('fresh', 'copy', true),
  beatNeedsReview: rule('fresh', (scene, { needsBeat }) => (needsBeat ? { beatNeedsReview: true } : {}), true),
  pacingCut: rule('fresh', 'copy', true),
  loop: rule('fresh', 'copy', false),
  sectionIndex: rule('fresh', 'copy', false),
  lyricText: rule('fresh', 'timing', false),
  lyricAnchor: rule('fresh', 'drop', true),
  voiceOverProposal: rule('fresh', 'drop', false),
  visualIntent: rule('fresh', 'copy', true),
  shotMode: rule('fresh', 'copy', false),
  coverage: rule('fresh', 'copy', true),
  sourceTake: rule('keep', 'drop', true),
  performanceSpeaker: rule('fresh', 'copy', false),
  performanceStyle: rule('fresh', 'copy', false),
  panelId: rule('fresh', 'copy', true),
  panelRev: rule('fresh', 'copy-with:panelId', true),
  panelArt: rule('fresh', 'copy-with:panelId', true),

  frameReferenceIds: rule('fresh', 'drop', true),
  clipReferenceIds: rule('fresh', 'drop', true),
  omittedCatalogSubjectIds: rule('keep', 'copy', true),
  researchReferences: rule('fresh', 'drop', true),
  setReference: rule('keep', 'copy', true),
  characterVariant: rule('fresh', 'drop', true),
  camera: rule('fresh', 'copy', false),
  // A still playing an effect (or a photo sequence) stays one on re-plan; otherwise the planner's layer wins.
  visualLayer: rule('fresh', 'copy', true),
  stillMove: rule('fresh', 'copy', true),
  frameFit: rule('keep', 'drop', true),
  speedFps: rule('keep', 'drop', true),
  offsetFrames: rule('keep', 'drop', true),
  clipLengthSec: rule('keep', 'drop', true),
  clipModelId: rule('keep', 'drop', true),
  reverse: rule('keep', 'drop', true),
  mirror: rule('keep', 'drop', true),
  holdLastFrame: rule('keep', 'drop', true),
  filmLook: rule('keep', 'copy', true),
  templateEffects: rule('keep', 'drop', true),
  transitionIn: rule('keep', 'drop', true),
  transitionOut: rule('keep', 'drop', true),
  transitionInPlacement: rule('keep', 'drop', true),
  transitionOutPlacement: rule('keep', 'drop', true),
  wipeIn: rule('keep', 'drop', true),
  wipeOut: rule('keep', 'drop', true),
  glitches: rule('keep', 'drop', true),
  cutEffect: rule('keep', 'drop', true),
  // The travel continues across a split, so each piece keeps it.
  screenTravel: rule('keep', 'copy', true),
  imageEffect: rule(keepStillEffect, 'copy', true),
  imageEffectSec: rule('with:imageEffect', 'copy', true),
  imageTreatments: rule('keep', 'copy', true),
  photoSequence: rule(keepPhotoSequence, 'copy', true),
  cardText: rule('fresh', 'copy', false),
  codeOverlay: rule('fresh', 'drop', false),
  codeClip: rule('fresh', 'drop', true),
  // Both pieces of a cut shot are drawn by the same code, in the same versions.
  code: rule('keep', (scene) => (scene.code ? { code: structuredClone(scene.code) } : {}), true),
  cardColor: rule('fresh', 'copy', false),
  preMusic: rule('fresh', 'drop', true),
  clipSound: rule('fresh', 'drop', true),
  textZone: rule('fresh', 'copy', false),
  lyricRole: rule('fresh', 'drop', false),
  lyricSize: rule('fresh', 'drop', false),

  // Update-only fields.
  finalApproval: rule('fresh', 'drop', false),
  referenceImageId: rule((prior) => ({ referenceImageId: prior.referenceImageId ?? null }), (scene) => ({ referenceImageId: scene.referenceImageId ?? null }), true),
  videoHistoryId: rule((prior) => ({ videoHistoryId: prior.videoHistoryId ?? null }), 'drop', true),
  endImageId: rule('keep', splitEndFrame, true),
  endFramePrompt: rule('keep', 'drop', false),
  endFrameOff: rule('keep', 'with:endImageId', true),
  lastFailure: rule('fresh', 'drop', false),
  cameoId: rule(keepCameo, 'drop', true),
  cameoVariantId: rule('with:cameoId', 'drop', true),
  cameoLabel: rule('with:cameoId', 'drop', true),
  shotSheet: rule('keep', 'drop', true),
  shotSheetFields: rule('fresh', 'drop', false),
};

/** Keys on a stored shot that the shot schemas do not list. */
export const SCENE_RUNTIME_KEYS = ['sceneId', 'order', 'takes', 'direction'];

/** Fields a director may edit within an approved storyboard. */
export const SCENE_SHOT_EDIT_FIELDS = Object.keys(SCENE_FIELD_RULES).filter((key) => SCENE_FIELD_RULES[key].editableUnderApproval);

/** What a re-plan keeps from the shot it replaces, as a patch over the planner's shot. */
export function replanCarry(prior) {
  const carried = {};
  for (const [key, { replan }] of Object.entries(SCENE_FIELD_RULES)) {
    if (typeof replan === 'function') Object.assign(carried, replan(prior));
    else if (replan === 'keep' && isSet(prior[key])) carried[key] = prior[key];
  }
  return carried;
}

/** The create-schema input a cut piece starts from: the shot's `copy` fields that are set. */
export function splitSeedInput(scene) {
  const input = {};
  for (const [key, { split }] of Object.entries(SCENE_FIELD_RULES)) {
    if (scene[key] == null) continue;
    const gate = typeof split === 'string' ? /^copy-with:(.+)$/.exec(split)?.[1] : null;
    if (split === 'copy' || (gate && scene[gate] != null)) input[key] = scene[key];
  }
  return input;
}

/** What a cut piece takes from the shot after it is built (selected media, direction). */
export function splitSeedPatch(scene, ctx) {
  const patch = {};
  for (const { split } of Object.values(SCENE_FIELD_RULES)) {
    if (typeof split === 'function') Object.assign(patch, split(scene, ctx));
  }
  return patch;
}
