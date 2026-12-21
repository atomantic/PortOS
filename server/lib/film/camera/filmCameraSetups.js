/**
 * Film camera setups (#25113): named viewpoints a draft's shots inherit or choose, resolved into plain-language prompt additions.
 *
 * A setup records where the camera is and how it behaves (viewpoint, physical height, angle, shot size,
 * distance, field of view, support and an optional move with its end frame). Height and angle are separate
 * fields, and a move is a shared catalog move (`cameraMovements.js`), so a tilt from a fixed height
 * ("tilt-up") never reads as a rising camera ("pedestal-up", "crane-up").
 *
 * Stored in a draft version's finishing: `cameras = { setups, defaultId }` and, per shot,
 * `shots[id].camera = { setupId, reason, overrides }`. An absent `setupId` inherits the default.
 * A `setupId` that names no setup (deleted, or from another version or import) resolves as `missing`:
 * nothing is substituted for it. This is declared intent only; nothing here inspects pixels.
 * Generation direction only: the previz rig, the finishing grade and the output frame are untouched.
 */

import { CAMERA_FRAMINGS, CAMERA_MOVEMENTS, CAMERA_SPEEDS, getCameraMovement, shotCameraLabel } from '../../cameraMovements.js';
import { cameraMoveAddition, shotCameraMoveContext } from '../../video/shotPromptViews.js';
import { SHOT_ANGLES, SHOT_LENSES, SHOT_TYPES } from '../../shotGrammar.js';

export const FILM_CAMERA_SETUP_LIMIT = 24;
export const FILM_CAMERA_NAME_MAX = 60;
export const FILM_CAMERA_VIEWPOINT_MAX = 160;
export const FILM_CAMERA_REASON_MAX = 160;
export const FILM_CAMERA_ID_PATTERN = /^cam-[a-z0-9-]{1,40}$/;

const options = (rows) => Object.freeze(rows.map(([value, label, text]) => Object.freeze({ value, label, text })));
const fromVocabulary = (values, table) => options(values.map((value) => [value, table[value]?.[0] ?? value, table[value]?.[1] ?? value]));

export const FILM_CAMERA_HEIGHTS = options([
  ['ground', 'Ground level', 'the camera at ground level'],
  ['knee', 'Knee height', 'the camera at about knee height'],
  ['waist', 'Waist height', 'the camera at about waist height'],
  ['chest', 'Chest height', 'the camera at about chest height'],
  ['eye', 'Eye height', 'the camera at standing eye height'],
  ['overhead', 'Above head height', 'the camera held above head height'],
  ['high', 'High up', 'the camera high above, as from a balcony'],
  ['aerial', 'In the air', 'the camera flying high in the air'],
]);

export const FILM_CAMERA_ANGLES = fromVocabulary(SHOT_ANGLES, {
  'eye-level': ['Level', 'pointed level at the subject'],
  high: ['Looking down', 'tilted down toward the subject'],
  low: ['Looking up', 'tilted up toward the subject'],
  'birds-eye': ['Straight down', 'pointed straight down'],
  'worms-eye': ['Steeply up', 'pointed steeply up'],
  'ground-level': ['Level along the ground', 'looking level along the ground'],
  dutch: ['Dutch tilt', 'rolled so the horizon slants'],
});

export const FILM_CAMERA_SIZES = fromVocabulary(SHOT_TYPES, {
  'extreme-wide': ['Extreme wide', 'an extreme wide shot'],
  wide: ['Wide', 'a wide shot'],
  full: ['Full', 'a full shot, head to toe'],
  'medium-wide': ['Medium wide', 'a medium wide shot from the knees up'],
  medium: ['Medium', 'a medium shot from the waist up'],
  'medium-close': ['Medium close', 'a medium close-up from the chest up'],
  close: ['Close-up', 'a close-up on the face'],
  'extreme-close': ['Extreme close-up', 'an extreme close-up on one detail'],
  insert: ['Insert detail', 'an insert on an object or a hand'],
  'over-the-shoulder': ['Over the shoulder', 'over the shoulder of one figure toward another'],
  'two-shot': ['Two shot', 'a two shot'],
  group: ['Group', 'a group shot'],
  pov: ['Point of view', 'a point-of-view shot'],
});

export const FILM_CAMERA_DISTANCES = options([
  ['within-reach', 'Within reach', "within arm's reach of the subject"],
  ['few-steps', 'A few steps', 'a few steps from the subject'],
  ['across-room', 'Across the room', 'across the room from the subject'],
  ['far', 'Far', 'far from the subject'],
  ['distant', 'Distant', 'a long way off from the subject'],
]);

export const FILM_CAMERA_LENSES = fromVocabulary(SHOT_LENSES, {
  'wide-angle': ['Wide-angle', 'a wide-angle lens that stretches depth'],
  normal: ['Normal', 'a normal lens with natural perspective'],
  telephoto: ['Telephoto', 'a telephoto lens that flattens depth'],
});

export const FILM_CAMERA_SUPPORTS = options([
  ['handheld', 'Handheld', 'handheld, with slight natural shake'],
  ['shoulder', 'Shoulder rig', 'on the shoulder, with a gentle sway'],
  ['body-mount', 'Body mount', 'mounted on the body, moving with it'],
  ['tripod', 'Tripod', 'locked on a tripod'],
  ['dolly', 'Dolly', 'on a dolly'],
  ['slider', 'Slider', 'on a short slider'],
  ['stabilizer', 'Stabilizer', 'on a stabilizer, gliding smoothly'],
  ['crane', 'Crane', 'on a crane'],
  ['drone', 'Drone', 'flown on a drone'],
  ['vehicle', 'Vehicle mount', 'mounted on a moving vehicle'],
]);

/** The fields a setup carries and a shot may override, in the order they are compared and shown. */
export const FILM_CAMERA_FIELDS = Object.freeze([
  { key: 'viewpoint', label: 'Viewpoint', kind: 'text' },
  { key: 'height', label: 'Height', options: FILM_CAMERA_HEIGHTS },
  { key: 'angle', label: 'Angle', options: FILM_CAMERA_ANGLES },
  { key: 'shotSize', label: 'Shot size', options: FILM_CAMERA_SIZES },
  { key: 'distance', label: 'Distance', options: FILM_CAMERA_DISTANCES },
  { key: 'lens', label: 'Field of view', options: FILM_CAMERA_LENSES },
  { key: 'support', label: 'Support', options: FILM_CAMERA_SUPPORTS },
  { key: 'motion', label: 'Motion', kind: 'motion' },
]);
export const FILM_CAMERA_FIELD_KEYS = Object.freeze(FILM_CAMERA_FIELDS.map((field) => field.key));
const FIELD_BY_KEY = new Map(FILM_CAMERA_FIELDS.map((field) => [field.key, field]));

/** Editable examples a director adds on request; nothing is created for a film that never asks. */
export const FILM_CAMERA_STARTERS = Object.freeze([
  {
    id: 'cam-low-pov', name: 'Low handheld POV', viewpoint: "the lead character's own eyes, low to the ground",
    height: 'knee', angle: 'low', shotSize: 'pov', distance: 'within-reach', lens: 'wide-angle', support: 'handheld', motion: { move: 'handheld' },
  },
  {
    id: 'cam-observer', name: 'Observer', viewpoint: 'a bystander watching from the side',
    height: 'eye', angle: 'eye-level', shotSize: 'wide', distance: 'far', lens: 'normal', support: 'tripod',
  },
  {
    id: 'cam-detail', name: 'Detail insert', viewpoint: 'close beside the object that matters',
    height: 'chest', angle: 'high', shotSize: 'insert', distance: 'within-reach', lens: 'telephoto', support: 'slider',
    motion: { move: 'slow-dolly-in', endFraming: 'extreme-close' },
  },
]);

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function cleanMotion(motion) {
  if (!motion || typeof motion !== 'object' || !getCameraMovement(motion.move)) return null;
  return {
    move: motion.move,
    ...(CAMERA_SPEEDS.includes(motion.speed) ? { speed: motion.speed } : {}),
    ...(CAMERA_FRAMINGS.includes(motion.endFraming) ? { endFraming: motion.endFraming } : {}),
  };
}

/** Only the known, valid camera fields of `source`; an unknown option is dropped, never guessed. */
export function cleanCameraFields(source) {
  const fields = {};
  if (!source || typeof source !== 'object') return fields;
  for (const { key, kind, options: choices } of FILM_CAMERA_FIELDS) {
    if (kind === 'text') {
      const value = text(source[key], FILM_CAMERA_VIEWPOINT_MAX);
      if (value) fields[key] = value;
    } else if (kind === 'motion') {
      const motion = cleanMotion(source[key]);
      if (motion) fields[key] = motion;
    } else if (choices.some((option) => option.value === source[key])) {
      fields[key] = source[key];
    }
  }
  return fields;
}

/** A draft's setups and default with invalid entries dropped; null when there are none. */
export function cleanCameraSetups(cameras) {
  if (!cameras || typeof cameras !== 'object' || !Array.isArray(cameras.setups)) return null;
  const setups = [];
  for (const setup of cameras.setups) {
    const name = text(setup?.name, FILM_CAMERA_NAME_MAX);
    if (!FILM_CAMERA_ID_PATTERN.test(setup?.id ?? '') || !name || setups.some((other) => other.id === setup.id)) continue;
    setups.push({ id: setup.id, name, ...cleanCameraFields(setup) });
    if (setups.length === FILM_CAMERA_SETUP_LIMIT) break;
  }
  if (!setups.length) return null;
  const defaultId = setups.some((setup) => setup.id === cameras.defaultId) ? cameras.defaultId : null;
  return { setups, ...(defaultId ? { defaultId } : {}) };
}

/** A shot's camera entry with invalid parts dropped; null when nothing remains. Keeps an unknown setup id so it can be flagged. */
export function cleanShotCamera(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const cleaned = {};
  if (FILM_CAMERA_ID_PATTERN.test(entry.setupId ?? '')) cleaned.setupId = entry.setupId;
  const reason = text(entry.reason, FILM_CAMERA_REASON_MAX);
  if (reason) cleaned.reason = reason;
  const overrides = cleanCameraFields(entry.overrides);
  if (Object.keys(overrides).length) cleaned.overrides = overrides;
  return Object.keys(cleaned).length ? cleaned : null;
}

/**
 * One shot's effective camera: the shot's own overrides over its explicit setup, else the film's default.
 * `sources[key]` is 'shot', 'setup' (explicitly chosen) or 'default' (inherited). A missing setup adds nothing.
 */
export function effectiveShotCamera(cameras, entry) {
  const setups = Array.isArray(cameras?.setups) ? cameras.setups : [];
  const explicit = typeof entry?.setupId === 'string';
  const setupId = explicit ? entry.setupId : (cameras?.defaultId ?? null);
  const setup = setupId ? setups.find((item) => item.id === setupId) ?? null : null;
  const overrides = cleanCameraFields(entry?.overrides);
  const fields = {};
  const sources = {};
  for (const key of FILM_CAMERA_FIELD_KEYS) {
    if (overrides[key] !== undefined) { fields[key] = overrides[key]; sources[key] = 'shot'; }
    else if (setup?.[key] !== undefined) { fields[key] = setup[key]; sources[key] = explicit ? 'setup' : 'default'; }
  }
  return { setupId, setup, explicit, missing: Boolean(setupId) && !setup, reason: text(entry?.reason, FILM_CAMERA_REASON_MAX), fields, sources };
}

/** A draft's effective camera for one shot from its finishing, or null when the draft uses no camera setups. */
export function filmShotCamera(finishing, shotId) {
  const entry = finishing?.shots?.[shotId]?.camera;
  if (!finishing?.cameras?.setups?.length && !entry) return null;
  return effectiveShotCamera(finishing.cameras, entry);
}

const motionLabel = (motion) => {
  const label = shotCameraLabel(motion);
  const end = CAMERA_FRAMINGS.includes(motion?.endFraming) ? `, ends ${motion.endFraming.replace('-', ' ')}` : '';
  return label ? `${label}${end}` : '';
};

/** A field's value in plain words for the panel ("Knee height", "Tilt up, ends close"), or '' when unset. */
export function cameraFieldLabel(key, value) {
  if (value == null || value === '') return '';
  const field = FIELD_BY_KEY.get(key);
  if (field?.kind === 'motion') return motionLabel(value);
  if (field?.kind === 'text') return String(value);
  return field?.options.find((option) => option.value === value)?.label ?? String(value);
}

const optionText = (key, value) => FIELD_BY_KEY.get(key)?.options?.find((option) => option.value === value)?.text ?? '';

/**
 * The labelled prompt parts an effective camera adds (`{ id, label, text }`): the opening composition and,
 * when it has one, its move with the end frame. The move is worded by the shared camera-move cue
 * (`shotPromptViews.js`), yielding its stock placement to the setup's shot size and viewpoint as Music Video does.
 * `motion` is a clip made from a still (#25114): the still already shows the composition, so only how the camera
 * is carried (its support) and its move are sent. Empty for a shot with no camera fields.
 */
export function cameraPromptAdditions(camera, { motion = false } = {}) {
  const fields = camera?.fields ?? {};
  const composition = motion ? ['support'] : ['shotSize', 'distance', 'height', 'angle', 'lens', 'support'];
  const phrases = [
    fields.viewpoint && !motion ? `seen from ${fields.viewpoint}` : '',
    ...composition.map((key) => optionText(key, fields[key])),
  ].filter(Boolean);
  const move = fields.motion ? cameraMoveAddition(fields.motion, shotCameraMoveContext({ framing: fields.shotSize, viewpoint: Boolean(fields.viewpoint) })) : null;
  return [
    phrases.length ? { id: 'camera-setup', label: 'Camera setup', text: `Camera: ${phrases.join('; ')}.` } : null,
    move,
  ].filter(Boolean);
}

/** Catalog moves grouped by family for a picker. */
export const FILM_CAMERA_MOVES_BY_FAMILY = Object.freeze([...new Set(CAMERA_MOVEMENTS.map((move) => move.family))]
  .map((family) => [family, CAMERA_MOVEMENTS.filter((move) => move.family === family)]));
