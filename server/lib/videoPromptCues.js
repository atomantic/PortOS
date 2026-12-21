/**
 * Opt-in Look and Motion prompt cues for Video Gen (#25115): editable wording, one pick per group.
 * Browser and server share this leaf. Cues name no devices, crops, aspect ratios, grain, audio or
 * mandatory grade, so they stay valid at any frame size and input mode. `movement` ties a Motion cue
 * to the shared camera vocabulary in `cameraMovements.js` where one applies.
 */

export const VIDEO_CUE_GROUPS = Object.freeze({
  look: Object.freeze({
    label: 'Look',
    // A starting image already fixes light, palette and framing, so Look is text-mode only unless the user opts in.
    textOnlyByDefault: true,
    cues: Object.freeze([
      Object.freeze({ id: 'soft-daylight', label: 'Restrained daylight', text: 'Restrained natural daylight with soft highlights that roll off gently and natural surface texture' }),
      Object.freeze({ id: 'editable-palette', label: 'Editable palette', text: 'Palette: dominant [color], accent [color], shadows [color], highlights [color]' }),
    ]),
  }),
  motion: Object.freeze({
    label: 'Motion',
    textOnlyByDefault: false,
    cues: Object.freeze([
      Object.freeze({ id: 'planted-observer', label: 'Planted observer', movement: 'locked-off', text: 'The camera is a planted observer: it holds its position while the subject and light move within the frame' }),
      Object.freeze({ id: 'handheld-settle', label: 'Handheld, settling', movement: 'handheld', text: 'Light handheld corrections that settle, never a constant shake' }),
      Object.freeze({ id: 'lateral-parallax', label: 'Lateral move, parallax', movement: 'truck-left', text: 'A slow lateral move; nearby objects cross the frame faster than the background' }),
    ]),
  }),
});

export const VIDEO_CUE_GROUP_IDS = Object.freeze(Object.keys(VIDEO_CUE_GROUPS));

export const getVideoCue = (group, id) => VIDEO_CUE_GROUPS[group]?.cues.find((cue) => cue.id === id) || null;

/** A fresh editable pick for a cue id, or null for none / unknown. */
export const pickVideoCue = (group, id) => {
  const cue = getVideoCue(group, id);
  return cue ? { id: cue.id, text: cue.text } : null;
};

export const NO_VIDEO_CUES = Object.freeze({ look: null, motion: null, lookWithImage: false });

/** Whether `group` is sent in `mode`: Look rides only text mode unless `lookWithImage` is set. */
export const videoCueSent = (group, cues, mode) => {
  const pick = cues?.[group];
  if (!pick || !(pick.text || '').trim()) return false;
  return !VIDEO_CUE_GROUPS[group].textOnlyByDefault || mode === 'text' || Boolean(cues.lookWithImage);
};

/** The picks that will be sent in `mode`, as style-preset-shaped entries `composeStyledPrompt` accepts. */
export function videoCuePresets(cues, mode) {
  return VIDEO_CUE_GROUP_IDS.filter((group) => videoCueSent(group, cues, mode)).map((group) => {
    const { label } = getVideoCue(group, cues[group].id) || { label: 'Custom' };
    return { id: `cue-${group}`, additionLabel: `${VIDEO_CUE_GROUPS[group].label}: ${label}`, prompt: cues[group].text.trim() };
  });
}
