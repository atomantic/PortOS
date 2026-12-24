/**
 * The scene fields an AI editor may change in an existing scene, for the series editor and episode feedback.
 */

import { FABLELOOM_AUDIENCE_CONNECTION_STATES } from './fableLoomParticipation.js';
import { FABLELOOM_CAMERA_MOVEMENT_VALUES, normalizeFableLoomCameraMovement } from './fableLoomCameraMovements.js';
import { FABLELOOM_PLAYBACK_MODES, FABLELOOM_PROTAGONIST_PRESENCE } from './fableLoomPlayback.js';

const isText = (value) => typeof value === 'string';

const SCENE_FIELD_CHECKS = Object.freeze({
  title: isText,
  prose: isText,
  imagePrompt: isText,
  videoPrompt: isText,
  cameraMovement: (value) => value === '' || FABLELOOM_CAMERA_MOVEMENT_VALUES.includes(value),
  playbackMode: (value) => FABLELOOM_PLAYBACK_MODES.includes(value),
  audienceConnection: (value) => FABLELOOM_AUDIENCE_CONNECTION_STATES.includes(value),
  protagonistPresence: (value) => FABLELOOM_PROTAGONIST_PRESENCE.includes(value),
  isEnding: (value) => typeof value === 'boolean',
  endingLabel: isText,
});

export const EDITABLE_SCENE_FIELDS = Object.freeze(Object.keys(SCENE_FIELD_CHECKS));

/** The fields of a model's scene patch that hold a usable value. A placeholder or another type leaves the scene as it is. */
export function usableSceneEdits(raw) {
  const edits = {};
  for (const key of EDITABLE_SCENE_FIELDS) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = key === 'cameraMovement' && isText(raw[key]) ? normalizeFableLoomCameraMovement(raw[key]) : raw[key];
    if (SCENE_FIELD_CHECKS[key](value)) edits[key] = value;
  }
  return edits;
}
