// Which settings of a Film shot can be copied to other shots, in the groups the director ticks, and what a copy changes on
// each shot. Every field a shot can store is in one group or in NOT_COPIED, and every field of its text in TEXT_STYLE_FIELDS
// or TEXT_NOT_COPIED; the test fails for a new field until it is in one of them.

import { same } from '../undo/settingChanges.js';
import { shotSettingLines } from '../shotSettingLines.js';
import { sameFilmLook } from '../../../lib/filmLook.js';
import { filmDefaultTake } from '../../../lib/filmScript.js';
import { SHOT_TEXT_DEFAULTS, WAY_IN_FIELDS, WAY_OUT_FIELDS } from '../../../../../server/lib/film/shotText.js';
import { activeTitleVersion } from '../../../../../server/lib/film/title/titleDesign.js';

export const TEXT_STYLE_FIELDS = ['style', 'font', 'position', 'size', 'color', 'entrance', 'entranceSec', 'exit', 'exitSec'];
export const TEXT_NOT_COPIED = ['text', 'subtitle', 'startSec', 'endSec', 'hidden', 'design', 'designPlacement'];
/** What belongs to one shot's take, words or place in the scene. */
export const NOT_COPIED = [
  'clipStartSec', 'glitches', 'screenTravel', 'prompt', 'motionMode', 'motionPrompt', 'frameReferences', 'clipReferences',
  'endFrame', 'endFramePrompt', 'startFrameLayout', 'camera', 'keptStart',
];

// A switched-off cut effect plays nothing, so it counts as none.
const plays = (cutEffect) => Boolean(cutEffect) && cutEffect.enabled !== false;
const stored = (entry, field) => (field === 'cutEffect' && !plays(entry.cutEffect) ? null : entry[field] ?? null);
const styleOf = (entry, field) => {
  const value = entry.textEffect?.[field] ?? null;
  return value === SHOT_TEXT_DEFAULTS[field] ? null : value;
};

const withoutPart = ({ part, ...framing }) => framing;

const playsNoClip = ({ shot }) => (filmDefaultTake(shot)?.video ? null : 'no clip in the cut');
const drawsNoStyle = ({ entry }) => {
  if (!entry.textEffect) return 'no text';
  return activeTitleVersion(entry.textEffect.design) ? 'a title design draws the text' : null;
};

/**
 * `none` says what a shot without the setting does. `unfit(target, values)` is why a shot cannot take the setting, or null;
 * that shot then keeps its own. `target` is `{ shot, entry, first, last }`.
 */
export const SETTING_GROUPS = [
  { id: 'look', label: 'Look', none: 'same as the film', fields: ['filmLook'] },
  { id: 'framing', label: 'Framing and mirror', none: 'as the project, not mirrored', fields: ['framing', 'mirror'] },
  { id: 'speed', label: 'Speed, reverse and hold last frame', none: 'normal speed', fields: ['speedFps', 'reverse', 'holdLastFrame'], unfit: playsNoClip },
  { id: 'sound', label: 'Clip sound', none: 'off', fields: ['clipVolume'], unfit: playsNoClip },
  { id: 'wayIn', label: 'Way in', none: 'no transition or wipe', fields: WAY_IN_FIELDS,
    unfit: ({ first }, { wipeIn }) => (first && wipeIn ? 'no shot before it' : null) },
  { id: 'wayOut', label: 'Way out', none: 'no transition, wipe, dissolve or fade', fields: WAY_OUT_FIELDS,
    unfit: ({ last }, { wipeOut, cutEffect }) => (last && (wipeOut || (cutEffect && cutEffect.style !== 'fade-black')) ? 'no shot after it' : null) },
  { id: 'text', label: 'Text style, without the words', none: 'standard', fields: TEXT_STYLE_FIELDS, read: styleOf, unfit: drawsNoStyle },
];

function inWords({ id, none, fields }, values) {
  const set = Object.fromEntries(fields.filter((field) => values[field] !== null).map((field) => [field, values[field]]));
  if (!Object.keys(set).length) return none;
  if (id === 'text') return shotSettingLines({ set: { textEffect: set } })[0].to;
  const lines = shotSettingLines({ set });
  return fields.length === 1 ? lines[0].to : lines.map(({ label, to }) => `${label} ${to}`).join(' · ');
}

/**
 * The settings of one shot that can be copied: each group with its `values` (null where the shot has none), the same `words`,
 * whether any is `set`, and `blocked`, why they cannot be copied. The text style is left out for a shot without text. A look
 * that equals the film's is copied as "same as the film", so the other shots follow the film when its look changes. The move of
 * a split half is copied as a move of its own, as the other shots have no other half that goes on with it.
 */
export function copyableSettings(entry = {}, filmLook = null) {
  return SETTING_GROUPS.filter(({ id }) => id !== 'text' || entry.textEffect).map((group) => {
    const values = Object.fromEntries(group.fields.map((field) => [field, (group.read ?? stored)(entry, field)]));
    if (values.filmLook && filmLook && sameFilmLook(values.filmLook, filmLook)) values.filmLook = null;
    if (values.framing) values.framing = withoutPart(values.framing);
    return {
      ...group, values, words: inWords(group, values), set: group.fields.some((field) => values[field] !== null),
      blocked: group.id === 'text' ? drawsNoStyle({ entry }) : null,
    };
  });
}

// Whether the way out of `previous` takes the cut from the next shot's way in. A transition also plays over a cut effect.
const takesTheCut = (previous, wipesIn) => Boolean(previous.wipeOut || previous.transitionOut || (wipesIn && plays(previous.cutEffect)));

/**
 * What copying `settings` (from `copyableSettings`) to the shots `targets` changes. `patches` is `{ [sceneId]: patch }` with
 * only the shots and fields that change, for `applyToShots` of useFilmFinishing. `leftOut` is `{ [group id]: { [reason]: shots } }`.
 * `coveredWayIn` counts the shots whose copied way in will not show: two shots that meet at a cut both keep their settings, and
 * the cut plays the way out of the first. `shots` are the saved settings and `scenes` the whole film in order.
 */
export function planSettingCopy({ settings, targets, shots, scenes }) {
  const patches = {};
  const leftOut = {};
  const cameIn = [];
  scenes.forEach((shot, index) => {
    if (!targets.has(shot.sceneId)) return;
    const entry = shots[shot.sceneId] ?? {};
    const target = { shot, entry, first: index === 0, last: index === scenes.length - 1 };
    const patch = {};
    for (const { id, fields, values, read = stored, unfit } of settings) {
      const why = unfit?.(target, values);
      if (why) {
        leftOut[id] = { ...leftOut[id], [why]: (leftOut[id]?.[why] ?? 0) + 1 };
        continue;
      }
      if (id === 'wayIn' && (values.wipeIn || values.transitionIn) && index > 0) cameIn.push({ previous: scenes[index - 1].sceneId, wipesIn: Boolean(values.wipeIn) });
      const changed = Object.fromEntries(fields.filter((field) => !same(read(entry, field), values[field])).map((field) => [field, values[field]]));
      if (!Object.keys(changed).length) continue;
      if (id === 'text') patch.textFields = changed;
      else Object.assign(patch, changed);
    }
    if (Object.keys(patch).length) patches[shot.sceneId] = patch;
  });
  return {
    patches, leftOut, count: Object.keys(patches).length,
    coveredWayIn: cameIn.filter(({ previous, wipesIn }) => takesTheCut({ ...shots[previous], ...patches[previous] }, wipesIn)).length,
  };
}
