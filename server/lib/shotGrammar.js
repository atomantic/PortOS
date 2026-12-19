/**
 * Storyboard shot-grammar vocabularies (`SHOT_TYPES`, angles, moves, lenses, eyelines,
 * `SCREEN_DIRECTIONS`) and normalizers like `normalizeShotType`.
 *
 * Pure shot-grammar vocabularies (`SHOT_TYPES`, `SHOT_ANGLES`, `SHOT_FACINGS`, `SHOT_COMPOSITIONS`,
 * `SHOT_MOVES`, `SHOT_LENSES`, `SHOT_FOCUSES`, `SHOT_EYELINES`, `SCREEN_DIRECTIONS`) + normalizers
 * (`normalizeShotType`, `normalizeScreenDirection`) for a storyboard shot's camera framing + on-screen
 * direction. Shared by the scene extractor's sanitizer, the storyboards Zod schema, and the
 * `visual.shot-continuity` editorial check (#1315).
 *
 * Shot-grammar vocabulary + normalizers (#1315) — the canonical controlled
 * vocabularies for a storyboard shot's camera framing (`shotType`) and on-screen
 * direction (`screenDirection`), plus the normalizers that coerce raw LLM/UI
 * values onto them.
 *
 * Pure and dependency-free (no imports) so it's shared without a cycle by the
 * three layers that touch the shot shape:
 *   - server/services/sceneExtractor.js  — sanitizes LLM-emitted shots
 *   - server/lib/pipeline/pipelineValidation.js — the Zod enum for the storyboards stage shot schema
 *   - server/lib/editorial/checkRegistry.js — the visual.shot-continuity check
 *     reasons over `shotType` (monotony) + `screenDirection` (180°-rule axis reversal)
 *
 * Both fields default to null ("not captured") everywhere so an older outline or
 * a shot the extractor didn't tag is treated as ABSENT (skipped by the continuity
 * check) rather than mis-classified — the absent-vs-empty rule from AGENTS.md.
 */

// Camera framing / size. Ordered loosely widest→tightest; the continuity check
// reads the membership only (it doesn't assume the order), so reordering is safe.
export const SHOT_TYPES = Object.freeze([
  'extreme-wide',      // landscape / crowd master where figures are small
  'wide',              // establishing the space, figures small but readable
  'full',              // head to toe, the figure fills the frame height
  'medium-wide',       // knees/mid-thigh up ("cowboy")
  'medium',            // waist up — the default coverage shot
  'medium-close',      // chest up
  'close',             // head and shoulders, the face fills the frame
  'extreme-close',     // one part of the face: eyes, lips
  'insert',            // an object or hand detail cut in from the scene
  'over-the-shoulder', // OTS — frames one subject past another's shoulder
  'two-shot',          // two subjects sharing the frame
  'group',             // three or more people sharing the frame
  'pov',               // the subject's literal point of view
]);
const SHOT_TYPE_SET = new Set(SHOT_TYPES);

// Camera angle / height relative to the subject, independent of framing.
export const SHOT_ANGLES = Object.freeze([
  'eye-level',  // level with the subject's eyes
  'high',       // above, looking down
  'low',        // below, looking up
  'birds-eye',  // straight down from overhead
  'worms-eye',  // from the ground, looking steeply up
  'ground-level', // lens just above the floor, looking level
  'dutch',      // camera rolled so the horizon tilts
]);

// Which way the subject's body faces relative to the camera.
export const SHOT_FACINGS = Object.freeze([
  'front',              // square to the lens, facing it
  'three-quarter',      // turned about 45° from the lens
  'profile',            // side-on, 90°
  'three-quarter-back', // turned away, over-the-shoulder side of the back
  'back',               // seen from directly behind
]);

// Where the subject sits in the frame.
export const SHOT_COMPOSITIONS = Object.freeze([
  'center',      // centered, symmetrical
  'left-third',  // on the left third, open space right
  'right-third', // on the right third, open space left
  'cut-left',    // at the left edge, partly out of frame
  'cut-right',   // at the right edge, partly out of frame
  'low-in-frame', // low in the frame, big empty space above
  'frame-within-frame', // seen through a doorway or window
  'foreground-object',  // something close and blurred in front of them
]);

// Camera move over the clip (a still panel ignores it; the video prompt names it).
export const SHOT_MOVES = Object.freeze([
  'static', 'push-in', 'pull-out', 'pan', 'tilt', 'tracking', 'handheld', 'crane', 'orbit',
]);

// Focal length, independent of shot size: wide exaggerates depth, telephoto flattens it.
export const SHOT_LENSES = Object.freeze(['wide-angle', 'normal', 'telephoto']);

// Depth of field.
export const SHOT_FOCUSES = Object.freeze(['shallow-focus', 'deep-focus']);

// Where the subject looks, separate from which way the body faces.
export const SHOT_EYELINES = Object.freeze(['into-lens', 'off-left', 'off-right', 'looking-down', 'looking-up']);

// On-screen direction the subject faces / moves. `neutral` = head-on or
// ambiguous (no axis to cross); `left`/`right` are the screen-relative sides the
// 180°-rule check tracks for axis reversals between continuity-linked shots.
export const SCREEN_DIRECTIONS = Object.freeze(['left', 'right', 'neutral']);
const SCREEN_DIRECTION_SET = new Set(SCREEN_DIRECTIONS);

// Common synonyms the model (or a hand-edit) emits, mapped onto the canonical
// token so a near-miss isn't silently dropped to null. Keys are pre-lowercased.
const SHOT_TYPE_ALIASES = Object.freeze({
  ews: 'extreme-wide', 'extreme wide': 'extreme-wide',
  establishing: 'wide', ws: 'wide', long: 'wide',
  fs: 'full', 'full-shot': 'full', 'full shot': 'full', 'full-body': 'full',
  mws: 'medium-wide', 'medium wide': 'medium-wide', 'medium-long': 'medium-wide', cowboy: 'medium-wide', 'american': 'medium-wide',
  ms: 'medium', mid: 'medium', 'mid-shot': 'medium',
  mcu: 'medium-close', 'medium close': 'medium-close', 'medium close-up': 'medium-close', 'medium-close-up': 'medium-close',
  cu: 'close', closeup: 'close', 'close-up': 'close',
  ecu: 'extreme-close', 'extreme closeup': 'extreme-close', 'extreme close-up': 'extreme-close',
  detail: 'insert', 'insert shot': 'insert', cutaway: 'insert',
  ots: 'over-the-shoulder', 'over the shoulder': 'over-the-shoulder',
  two: 'two-shot', '2-shot': 'two-shot', 'two shot': 'two-shot',
  'group shot': 'group', ensemble: 'group', 'crowd shot': 'group',
  'point of view': 'pov', "subject's pov": 'pov',
});

/**
 * Normalize a raw shot-type value against {@link SHOT_TYPES}. Lowercases + trims
 * so "Wide" / "WIDE " resolve; maps a known synonym via the alias table;
 * otherwise returns null (unknown / non-string / empty → "not captured").
 * @param {*} raw
 * @returns {string|null}
 */
export function normalizeShotType(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (SHOT_TYPE_SET.has(v)) return v;
  return SHOT_TYPE_ALIASES[v] || null;
}

/**
 * Normalize a raw screen-direction value against {@link SCREEN_DIRECTIONS}.
 * Head-on synonyms (center / front / head-on) collapse to `neutral`; unknown /
 * non-string / empty → null.
 * @param {*} raw
 * @returns {string|null}
 */
export function normalizeScreenDirection(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (SCREEN_DIRECTION_SET.has(v)) return v;
  if (v === 'center' || v === 'centre' || v === 'front' || v === 'head-on' || v === 'facing') return 'neutral';
  return null;
}
