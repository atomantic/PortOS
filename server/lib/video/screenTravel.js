/**
 * Screen travel (#25030): which way a shot should travel across the frame, and
 * what to say when a take's measured travel (`clipTravel.js`) disagrees.
 *
 * Travel is the direction the camera, and the subject it follows, moves: a
 * car driving left to right with the camera tracking it travels `right`, while
 * its background streams the other way. A shot's `screenTravel` is that
 * direction as it plays on screen, after the shot's Mirror. Pure and shared
 * with the client: the shot controls, take badges and both shot prompts read it.
 */

/** The directions a shot can ask for, as travel directions. */
export const SCREEN_TRAVEL_DIRECTIONS = ['right', 'left'];
export const SCREEN_TRAVEL_LABELS = { right: 'Left to right', left: 'Right to left' };

/** What a measure can report: a whole-clip direction, no travel, or a clip that turns part-way. */
const CLIP_TRAVEL_DIRECTIONS = ['right', 'left', 'still', 'mixed'];

/** A take whose measure is less sure than this shows nothing. */
const CLIP_TRAVEL_BADGE_CONFIDENCE = 0.7;

const PHRASE = { right: 'left to right', left: 'right to left' };
const flip = (direction) => (direction === 'right' ? 'left' : direction === 'left' ? 'right' : direction);
const isTravel = (value) => SCREEN_TRAVEL_DIRECTIONS.includes(value);
const seconds = (value) => (Number.isFinite(value) && value >= 0 && value <= 3600 ? Math.round(value * 100) / 100 : null);

/** A stored measure kept to its known fields, or null when it is not one. */
export function normalizeClipTravel(value) {
  if (!value || typeof value !== 'object' || !CLIP_TRAVEL_DIRECTIONS.includes(value.direction)) return null;
  const confidence = Number(value.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
  const record = { direction: value.direction, confidence: Math.round(confidence * 100) / 100, flipAtSec: null };
  if (value.direction !== 'mixed') return record;
  const flipAtSec = seconds(value.flipAtSec);
  if (flipAtSec === null || !isTravel(value.from) || value.to !== flip(value.from)) return null;
  return { ...record, flipAtSec, from: value.from, to: value.to };
}

/**
 * The labelled prompt line for a shot's screen travel, or '' when it has none.
 * A mirrored shot is flipped in the render, so its clip is asked for the other way.
 */
export function screenTravelPromptText(screenTravel, { mirrored = false } = {}) {
  if (!isTravel(screenTravel)) return '';
  const asked = mirrored ? flip(screenTravel) : screenTravel;
  return `Direction of travel: ${PHRASE[asked]} across the frame, the same way for the whole shot.`;
}

const formatSec = (value) => `${Number(value.toFixed(1))} s`;

/**
 * Advice for one take of a shot that asks for `screenTravel`, or null when the
 * take agrees, is unsure or the shot asks for nothing. `mirrored` is the shot's
 * Mirror, which flips every take it plays.
 *
 * `{ label, fix: 'mirror' }` when the whole clip travels the wrong way;
 * `{ label, fix: 'trim', flipAtSec, trim }` when it turns part-way, where
 * `trim` keeps the part that travels the right way (`{ endSec }` or `{ startSec }`).
 */
export function clipTravelAdvice({ screenTravel, travel, mirrored = false }) {
  const measured = normalizeClipTravel(travel);
  if (!isTravel(screenTravel) || !measured || measured.confidence < CLIP_TRAVEL_BADGE_CONFIDENCE) return null;
  const onScreen = (direction) => (mirrored ? flip(direction) : direction);
  if (measured.direction === 'mixed') {
    const from = onScreen(measured.from);
    const at = formatSec(measured.flipAtSec);
    if (from === screenTravel) {
      return { label: `Moves ${PHRASE[flip(from)]} from ${at}`, fix: 'trim', flipAtSec: measured.flipAtSec, trim: { endSec: measured.flipAtSec } };
    }
    return { label: `Moves ${PHRASE[from]} until ${at}`, fix: 'trim', flipAtSec: measured.flipAtSec, trim: { startSec: measured.flipAtSec } };
  }
  if (!isTravel(measured.direction)) return null;
  const direction = onScreen(measured.direction);
  return direction === screenTravel ? null : { label: `Moves ${PHRASE[direction]}`, fix: 'mirror' };
}
