/**
 * `shotEffects` and `shotEffectCounts` summarize a shot's start, mid and end effects and per-video
 * effect usage for badging Shots board cards.
 *
 * Music-video shot effects at a glance: `shotEffects` (a shot's start / mid-shot / end effects, read
 * through the render's own transition, image-effect and cut-effect helpers) and `shotEffectCounts`
 * (every effect option's use per slot, zeros included). Used by the Shots board's card badges and its
 * Effects card.
 *
 * What each shot plays at its start, middle and end and how often the video uses each effect, so the Shots board can badge every card and count every option, read through the same helpers the render uses: cut transitions and in-shot glitches (musicVideoTransitions.js), a still's image effect (musicVideoImageEffects.js) and its switched-on cut effect, or the one its storyboard row plans (musicVideoCutEffects.js).
 */
import { MUSIC_VIDEO_CUT_EFFECTS, MUSIC_VIDEO_CUT_EFFECT_LABELS, sceneCutEffect } from '../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { MUSIC_VIDEO_IMAGE_EFFECTS, MUSIC_VIDEO_IMAGE_EFFECT_LABELS, sceneImageEffect } from '../../../server/lib/musicVideo/musicVideoImageEffects.js';
import { MUSIC_VIDEO_TRANSITIONS, MUSIC_VIDEO_TRANSITION_LABELS, applyCameraCutDefaults, sceneTransitions } from '../../../server/lib/musicVideo/musicVideoTransitions.js';
import { MUSIC_VIDEO_WIPE_LABELS, MUSIC_VIDEO_WIPES } from '../../../server/lib/musicVideo/musicVideoWipes.js';

/** Where an effect plays in its shot. */
export const SHOT_EFFECT_SLOTS = Object.freeze(['start', 'mid', 'end']);
export const SHOT_EFFECT_SLOT_LABELS = Object.freeze({ start: 'Start', mid: 'Mid-shot', end: 'End' });

export const SIGNAL_EFFECT_HINTS = Object.freeze({
  'signal-tune': 'Move a band of distortion across the picture, color the shadows and tune interference.',
  'sync-fold': 'Rows bend sideways in a traveling S curve.',
  'field-stack': 'The same shot wraps vertically across a moving black bar.',
  'chroma-unlock': 'Colors split and shadows invert above a band of static.',
  'raster-contour': 'Bright areas bend the scanlines around the subject.',
  'beam-slit': 'The picture narrows to a blue vertical slit and opens again.',
  'sync-roll': 'The incoming shot rolls up under a black bar and pauses halfway. The outgoing shot holds on its last frame.',
});

/**
 * Every effect option, `{ id, label, slots }`: the glitch styles play at any
 * slot, a wipe at a shot's start or end, a cut effect only at its end, an
 * image effect only inside a still.
 */
export const SHOT_EFFECT_OPTIONS = Object.freeze([
  ...MUSIC_VIDEO_TRANSITIONS.map((id) => ({ id, label: MUSIC_VIDEO_TRANSITION_LABELS[id], slots: SHOT_EFFECT_SLOTS })),
  ...MUSIC_VIDEO_WIPES.map((id) => ({ id, label: `${MUSIC_VIDEO_WIPE_LABELS[id]} wipe`, slots: ['start', 'end'] })),
  ...MUSIC_VIDEO_CUT_EFFECTS.map((id) => ({ id, label: MUSIC_VIDEO_CUT_EFFECT_LABELS[id], slots: ['end'] })),
  ...MUSIC_VIDEO_IMAGE_EFFECTS.map((id) => ({ id, label: MUSIC_VIDEO_IMAGE_EFFECT_LABELS[id], slots: ['mid'] })),
]);
const LABELS = new Map(SHOT_EFFECT_OPTIONS.map((option) => [option.id, option.label]));
export const shotEffectLabel = (id) => LABELS.get(id) || id;

/**
 * A shot's effects by slot, `{ start, mid, end }`, each a list of option ids
 * (an in-shot glitch style once per glitch). `planned` is `plannedTransitions`
 * of the storyboard rows, so a cut effect the row plans counts until the shot
 * sets its own.
 */
export function shotEffects(scene, { layered = false, planned = null, cameras = null } = {}) {
  const resolved = applyCameraCutDefaults(scene, cameras);
  const { transitionIn, transitionOut, wipeIn, wipeOut, shotGlitches = [] } = sceneTransitions(resolved);
  const image = sceneImageEffect(scene, { layered });
  const cut = sceneCutEffect(scene, planned?.get(scene?.sceneId) ?? null);
  return {
    start: transitionIn ? [transitionIn] : wipeIn ? [wipeIn.style] : [],
    mid: [...(image ? [image.effect] : []), ...shotGlitches.map((glitch) => glitch.style)],
    end: [...(transitionOut ? [transitionOut] : wipeOut ? [wipeOut.style] : []), ...(cut?.enabled ? [cut.style] : [])],
  };
}

export function shotEffectCount(scene, options) {
  const effects = shotEffects(scene, options);
  return SHOT_EFFECT_SLOTS.reduce((count, slot) => count + effects[slot].length, 0);
}

/** Whether a shot plays an effect anywhere in it. */
export const shotUsesEffect = (effects, id) => SHOT_EFFECT_SLOTS.some((slot) => effects[slot].includes(id));

/**
 * How often the video uses each effect option, from every shot's
 * `shotEffects`: `[{ id, label, slots, start, mid, end, total, shots }]` in
 * option order, unused options included with zeros. `shots` counts the shots
 * that play it anywhere.
 */
export function shotEffectCounts(shotsEffects) {
  return SHOT_EFFECT_OPTIONS.map((option) => {
    const row = { ...option, start: 0, mid: 0, end: 0, shots: 0 };
    for (const effects of shotsEffects) {
      for (const slot of SHOT_EFFECT_SLOTS) row[slot] += effects[slot].filter((id) => id === option.id).length;
      if (shotUsesEffect(effects, option.id)) row.shots += 1;
    }
    return { ...row, total: row.start + row.mid + row.end };
  });
}
