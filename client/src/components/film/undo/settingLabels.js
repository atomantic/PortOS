// What a settings edit is called on the Undo button, in its tooltip and in the announcement.

import { filmShotLabel } from '../filmShotLabel.js';

const SHOT_NAMES = {
  filmLook: 'look', framing: 'crop', speedFps: 'speed', reverse: 'play direction', clipStartSec: 'clip start', clipVolume: 'clip volume',
  holdLastFrame: 'last frame hold', mirror: 'mirroring', screenTravel: 'screen direction', glitches: 'glitches', cutEffect: 'cut effect',
  transitionIn: 'transition', transitionOut: 'transition', wipeIn: 'transition', wipeOut: 'transition', textEffect: 'text',
  camera: 'camera', endFrame: 'end frame', startFrameLayout: 'start frame use', motionMode: 'motion mode', keptStart: 'start still check',
};
const FILM_NAMES = { filmLook: 'film look', frame: 'project frame', cameras: 'camera setups' };

const nameOf = (names, fields, fallback) => {
  const found = new Set(fields.map((field) => names[field]));
  return (found.size === 1 && [...found][0]) || fallback;
};

/** For example "Change speed of shot pier". `scenes` are the script's shots: an imported shot is called by its number. */
export function settingLabel({ finishing = {}, film }, scenes = []) {
  if (film) return `Change ${nameOf(FILM_NAMES, Object.keys(film.after), 'film settings')}`;
  const ids = Object.keys(finishing);
  const name = nameOf(SHOT_NAMES, ids.flatMap((id) => Object.keys(finishing[id].after)), 'settings');
  const shot = ids.length === 1 ? `shot ${filmShotLabel(scenes.find(({ sceneId }) => sceneId === ids[0]) ?? { sceneId: ids[0] })}` : `${ids.length} shots`;
  return `Change ${name} of ${shot}`;
}
