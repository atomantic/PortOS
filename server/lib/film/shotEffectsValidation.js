// Shared Zod schemas for per-shot film look, cut transitions, wipes, cut handovers and in-shot glitches across Music Video and Film projects.

import { FILM_PICTURE_FILE, FILM_REFERENCE_NAME_MAX, FILM_REFERENCE_ROLES, FILM_SHOT_REFERENCE_LIMIT } from './shotFrames.js';
import { FRAMING_ZOOM, MIN_MOVE_PART } from './filmFrame.js';
import { DESIGN_PLACEMENT_LIMITS, SHOT_TEXT_ENTRANCES, SHOT_TEXT_EXITS, SHOT_TEXT_LIMITS, SHOT_TEXT_POSITIONS, SHOT_TEXT_STYLES } from './shotText.js';
import { TITLE_DESIGN_LIMITS, titleCodeProblem } from './title/titleDesign.js';
import { TITLE_CARD_FONTS } from '../musicVideo/musicVideoTitleCard.js';
import { z } from '../schema/index.js';
import { filmLookSchema } from './filmLookValidation.js';
import { MAX_VOLUME } from '../video/videoTimelineConstraints.js';
import { SCREEN_TRAVEL_DIRECTIONS } from '../video/screenTravel.js';
import { shotCameraSchema } from './camera/filmCameraValidation.js';
import { EFFECT_BOUNDS } from '../musicVideo/effectPlacement.js';
import { TUNING_AXES, TUNING_RANGES, TUNING_ZONES } from '../musicVideo/signalTuning.js';
import { CLIP_SPEED_FPS_RANGE } from '../musicVideo/musicVideoLayers.js';
import {
  MUSIC_VIDEO_GLITCH_EDGES, MUSIC_VIDEO_GLITCH_REPEAT_LIMIT, MUSIC_VIDEO_GLITCH_REPEAT_SEC,
  MUSIC_VIDEO_SHOT_GLITCH_LIMIT, MUSIC_VIDEO_TRANSITIONS,
} from '../musicVideo/musicVideoTransitions.js';
import { MUSIC_VIDEO_WIPE_SEC, MUSIC_VIDEO_WIPES } from '../musicVideo/musicVideoWipes.js';
import { BEAT_TOGGLE_OVERLAP, BEAT_TOGGLE_RATES, MUSIC_VIDEO_CUT_EFFECTS } from '../musicVideo/musicVideoCutEffects.js';

const hexColorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, 'color is #rrggbb');
const signalTuningSchema = z.object({
  axis: z.enum(TUNING_AXES).optional(),
  zone: z.enum(TUNING_ZONES).optional(),
  color: hexColorSchema.optional(),
  ...Object.fromEntries(Object.entries(TUNING_RANGES).map(([key, [min, max]]) => [key, z.number().min(min).max(max).optional()])),
}).strict();

export const effectPlacementSchema = z.object(Object.fromEntries(
  Object.entries(EFFECT_BOUNDS).map(([key, [min, max]]) => [key, z.number().min(min).max(max).optional()]),
)).strict();

// One glitch inside a shot, or a camera's default glitch (musicVideoTransitions.js).
export const shotGlitchSchema = z.object({
  atSec: z.number().min(0).max(3600),
  style: z.enum(MUSIC_VIDEO_TRANSITIONS),
  // Only Music Video footage can shuttle the picture under its in-shot rewind.
  rewindFootage: z.boolean().optional(),
  placement: effectPlacementSchema.optional(),
  tuning: signalTuningSchema.optional(),
  wholeShot: z.boolean().optional(),
  lengthSec: z.number().positive().max(4).nullable().optional(),
  strength: z.number().min(0).max(1).nullable().optional(),
  count: z.number().int().min(1).max(MUSIC_VIDEO_GLITCH_REPEAT_LIMIT).nullable().optional(),
  everySec: z.number().min(MUSIC_VIDEO_GLITCH_REPEAT_SEC.min).max(MUSIC_VIDEO_GLITCH_REPEAT_SEC.max).nullable().optional(),
  color: hexColorSchema.nullable().optional(),
  edge: z.enum(MUSIC_VIDEO_GLITCH_EDGES).nullable().optional(),
}).strict();

// A shot's wipe on one of its cuts (musicVideoWipes.js).
export const shotWipeSchema = z.object({
  style: z.enum(MUSIC_VIDEO_WIPES),
  slit: z.object({
    height: z.number().min(1).max(100),
    opacity: z.number().min(0).max(100),
    offsetY: z.number().min(-50).max(50).optional(),
  }).strict().optional(),
  lengthSec: z.number().min(MUSIC_VIDEO_WIPE_SEC.min).max(MUSIC_VIDEO_WIPE_SEC.max).nullable().optional(),
  color: hexColorSchema.nullable().optional(),
}).strict();

// An effect across the cut out of a shot (musicVideoCutEffects.js), kept with its settings while switched off.
export const shotCutEffectSchema = z.object({
  style: z.enum(MUSIC_VIDEO_CUT_EFFECTS),
  enabled: z.boolean().optional(),
  overlapSec: z.number().min(BEAT_TOGGLE_OVERLAP.min).max(BEAT_TOGGLE_OVERLAP.max).optional(),
  rate: z.enum(BEAT_TOGGLE_RATES).optional(),
}).strict();

// Per-shot finishing fields shared by Music Video scenes and Film draft shots.
// Each `.describe()` is published to agents by the API description; keep it last in its chain so it stays on the field.
export const shotFinishingFields = {
  filmLook: filmLookSchema.nullable().optional()
    .describe('This shot\'s own film look (filmLook.js), e.g. {"grain":0.3}; null follows the camera or project look.'),
  transitionIn: z.enum(MUSIC_VIDEO_TRANSITIONS).nullable().optional()
    .describe('Short glitch over the cut into this shot, e.g. "film-burn"; null clears it.'),
  transitionOut: z.enum(MUSIC_VIDEO_TRANSITIONS).nullable().optional()
    .describe('Short glitch over the cut out of this shot, e.g. "vhs-glitch"; null clears it.'),
  transitionInPlacement: effectPlacementSchema.nullable().optional()
    .describe('Window transitionIn plays in: x and y are offsets, width and height sizes, in percent of the picture, e.g. {"y":-25,"height":50}; null is the full picture.'),
  transitionOutPlacement: effectPlacementSchema.nullable().optional()
    .describe('Window transitionOut plays in, in the transitionInPlacement shape, e.g. {"x":20,"width":40}; null is the full picture.'),
  wipeIn: shotWipeSchema.nullable().optional()
    .describe('Picture-to-picture wipe on the cut into this shot; lengthSec in seconds, e.g. {"style":"iris","lengthSec":0.25}; null clears it.'),
  wipeOut: shotWipeSchema.nullable().optional()
    .describe('Picture-to-picture wipe on the cut out of this shot; lengthSec in seconds, e.g. {"style":"push-left"}; null clears it.'),
  glitches: z.array(shotGlitchSchema).max(MUSIC_VIDEO_SHOT_GLITCH_LIMIT).nullable().optional()
    .describe('Glitches inside the shot; atSec is seconds from the shot\'s start, e.g. [{"atSec":1.5,"style":"camera-flash"}]; null clears them.'),
  cutEffect: shotCutEffectSchema.nullable().optional()
    .describe('Effect across the cut out of this shot; overlapSec in seconds, e.g. {"style":"dissolve","overlapSec":0.5}; null clears it.'),
  screenTravel: z.enum(SCREEN_TRAVEL_DIRECTIONS).nullable().optional()
    .describe('Direction the shot should travel on screen after Mirror: "right" is left to right; null clears it.'),
};

// The director's visual prompt for a Film shot. Counted and refused over the limit, never cut.
// Film-only: Music Video scenes spread `shotFinishingFields` and keep their own prompt fields.
export const FILM_SHOT_PROMPT_MAX = 4000;
const filmShotPromptSchema = z.string().superRefine((value, ctx) => {
  if (value.length > FILM_SHOT_PROMPT_MAX) {
    ctx.addIssue({ code: 'custom', message: `Shot prompt is ${value.length} characters; the limit is ${FILM_SHOT_PROMPT_MAX}.` });
  }
});

// An agent-designed title's code and its earlier versions (title/titleDesign.js).
const titleDesignSchema = z.object({
  brief: z.string().max(TITLE_DESIGN_LIMITS.briefMax).optional(),
  active: z.string().min(1).max(64),
  off: z.boolean().optional(),
  versions: z.array(z.object({
    id: z.string().min(1).max(64),
    code: z.string().max(TITLE_DESIGN_LIMITS.codeMax).superRefine((code, ctx) => {
      const problem = titleCodeProblem(code);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    }),
    note: z.string().max(TITLE_DESIGN_LIMITS.noteMax).optional(),
    model: z.string().max(200).optional(),
    createdAt: z.string().max(40).optional(),
  }).strict()).min(1).max(TITLE_DESIGN_LIMITS.versionsMax),
}).strict();

export const SHOT_TEXT_EFFECT_DESCRIPTION = 'Text over the shot, e.g. {"text":"One year later","position":"lower-left"}; null removes it.';

// Text over a shot (shotText.js).
const designOffset = z.number().min(-DESIGN_PLACEMENT_LIMITS.offset).max(DESIGN_PLACEMENT_LIMITS.offset);
const shotTextObject = z.object({
  hidden: z.boolean().optional()
    .describe('true keeps the text saved without showing it.'),
  designPlacement: z.object({
    x: designOffset, y: designOffset,
    scale: z.number().min(DESIGN_PLACEMENT_LIMITS.minScale).max(DESIGN_PLACEMENT_LIMITS.maxScale),
  }).strict().optional()
    .describe('Moves and sizes a designed title: x and y in percent of the frame, scale in percent, e.g. {"x":0,"y":-10,"scale":100}.'),
  text: z.string().trim().min(1).max(SHOT_TEXT_LIMITS.textMax)
    .describe('First line, e.g. "One year later".'),
  subtitle: z.string().trim().max(SHOT_TEXT_LIMITS.textMax).optional()
    .describe('Smaller second line, e.g. "Lisbon".'),
  font: z.enum(TITLE_CARD_FONTS).optional()
    .describe('Typeface of the simple text, e.g. "sans".'),
  position: z.enum(SHOT_TEXT_POSITIONS).optional()
    .describe('Place on the frame, e.g. "lower-left".'),
  style: z.enum(SHOT_TEXT_STYLES).optional()
    .describe('How the letters stand off the picture, e.g. "outline".'),
  color: hexColorSchema.optional()
    .describe('Letter color as #rrggbb, e.g. "#ffffff".'),
  size: z.number().int().min(SHOT_TEXT_LIMITS.sizeMin).max(SHOT_TEXT_LIMITS.sizeMax).optional()
    .describe('Text size in percent of the standard title size, e.g. 100.'),
  startSec: z.number().min(0).max(SHOT_TEXT_LIMITS.startMax).optional()
    .describe('Seconds from the shot\'s start when the text appears, e.g. 0.5.'),
  endSec: z.number().positive().max(SHOT_TEXT_LIMITS.startMax + SHOT_TEXT_LIMITS.windowMin).nullable().optional()
    .describe('Seconds from the shot\'s start when the text leaves, after startSec, e.g. 2.5; null or absent keeps it until the cut.'),
  entrance: z.enum(SHOT_TEXT_ENTRANCES).optional()
    .describe('How the text arrives, e.g. "fade"; "cut" shows it at once.'),
  entranceSec: z.number().min(SHOT_TEXT_LIMITS.secMin).max(SHOT_TEXT_LIMITS.secMax).optional()
    .describe('Length of the arrival in seconds, e.g. 0.8.'),
  exit: z.enum(SHOT_TEXT_EXITS).optional()
    .describe('How the text leaves, e.g. "fade".'),
  exitSec: z.number().min(SHOT_TEXT_LIMITS.secMin).max(SHOT_TEXT_LIMITS.secMax).optional()
    .describe('Length of the exit in seconds, e.g. 0.8.'),
  design: titleDesignSchema.nullable().optional()
    .describe('Agent-designed title code that draws the same words; null returns to the simple text.'),
}).strict();

/** Why a text window can never show (`endSec` not after `startSec`, which defaults to the shot's in point), or null. */
export function shotTextWindowProblem({ startSec, endSec } = {}) {
  const start = startSec ?? 0;
  return endSec != null && endSec <= start ? `Text must end after it starts: endSec ${endSec} is not after startSec ${start}.` : null;
}

export const shotTextSchema = shotTextObject.superRefine((text, ctx) => {
  const problem = shotTextWindowProblem(text);
  if (problem) ctx.addIssue({ code: 'custom', path: ['endSec'], message: problem });
});
// A change to saved text. Its window is checked once merged, because either end may be the saved one.
export const shotTextPatchSchema = shotTextObject.partial();

export const FILM_START_SIGNATURE_MAX = 1000;
const cropPoint = { x: z.number().min(0).max(100), y: z.number().min(0).max(100) };
const cropZoom = z.number().min(FRAMING_ZOOM.min).max(FRAMING_ZOOM.max);
export const cropFields = {
  ...cropPoint,
  zoom: cropZoom.optional().describe('Enlargement of the crop, 1 to 3; 2 shows half the width and half the height. Absent is 1.'),
  to: z.object({ ...cropPoint, zoom: cropZoom }).strict().optional()
    .describe('Where the frame is at the end of the shot. It moves there over the whole shot with a soft start and end; absent stands still.'),
  part: z.object({ from: z.number().min(0).max(1), to: z.number().min(0).max(1) }).strict()
    .refine(({ from, to }) => to - from >= MIN_MOVE_PART, 'The part must end after it starts.').optional()
    .describe('The stretch of a longer move this shot plays, 0 to 1. Splitting a shot sets it; absent is the whole move.'),
};

const shotReferencesSchema = z.array(z.object({
  filename: z.string().max(500).regex(FILM_PICTURE_FILE),
  name: z.string().trim().min(1).max(FILM_REFERENCE_NAME_MAX),
  role: z.enum(FILM_REFERENCE_ROLES).optional(),
}).strict()).max(FILM_SHOT_REFERENCE_LIMIT);

export const shotFinishingSchema = z.object({
  ...shotFinishingFields,
  textEffect: shotTextSchema.nullable().optional()
    .describe(SHOT_TEXT_EFFECT_DESCRIPTION),
  prompt: filmShotPromptSchema.nullable().optional()
    .describe('The director\'s visual prompt for the shot, e.g. "A red kite over a grey beach"; null resets it to the script.'),
  // Motion mode (#25114): `motionPrompt` is saved and reset apart from `prompt`.
  motionMode: z.boolean().nullable().optional()
    .describe('true sends motionPrompt instead of the full visual prompt for a clip made from the still; false or null turns it off.'),
  motionPrompt: filmShotPromptSchema.nullable().optional()
    .describe('Motion text for that clip, e.g. "Slow push in"; null resets it.'),
  // The shot's own render inputs (shotFrames.js).
  frameReferences: shotReferencesSchema.nullable().optional()
    .describe('Reference pictures for the still, e.g. [{"filename":"ana.png","name":"Ana"}]; null picks the cast the shot text names.'),
  clipReferences: shotReferencesSchema.nullable().optional()
    .describe('Reference pictures for the clip, in the frameReferences shape; null means none.'),
  endFrame: z.string().max(500).regex(FILM_PICTURE_FILE).nullable().optional()
    .describe('Still take the clip ends on, e.g. "shot-12-end.png"; null clears it.'),
  endFramePrompt: filmShotPromptSchema.nullable().optional()
    .describe('Prompt an end frame renders from, e.g. "The kite has landed"; null clears it.'),
  startFrameLayout: z.boolean().nullable().optional()
    .describe('Grok clips: true uses the start frame for place and blocking only, so the references lead; false or null clears it.'),
  clipVolume: z.number().min(0).max(MAX_VOLUME).nullable().optional()
    .describe('Level of the video take\'s own sound as a multiple of its recorded level: 1 is as recorded; null is silent.'),
  clipStartSec: z.number().min(0).max(3600).nullable().optional()
    .describe('Seconds into the take where the shot starts playing it, e.g. 0.5; null is the beginning.'),
  speedFps: z.number().int().min(CLIP_SPEED_FPS_RANGE.min).max(CLIP_SPEED_FPS_RANGE.max).nullable().optional()
    .describe('Speed change in frames a second around 24. -12 is half speed, 24 is double; 0 or null clears it.'),
  reverse: z.boolean().nullable().optional()
    .describe('true plays the clip backwards over its window; false or null clears it.'),
  holdLastFrame: z.boolean().nullable().optional()
    .describe('true holds the last frame when the take is shorter than the shot (cut and OTIO export); false or null clears it.'),
  mirror: z.boolean().nullable().optional()
    .describe('true flips the picture left to right in the cut and rehearsal; false or null clears it.'),
  framing: z.union([
    z.object({ fit: z.literal('fit') }).strict(),
    z.object({ fit: z.literal('crop'), ...cropFields }).strict(),
  ]).nullable().optional()
    .describe('How the picture fills the frame: {"fit":"fit"}, or a crop placed by x and y in percent, e.g. {"fit":"crop","x":20,"y":50}. A crop always needs fit, x and y. Add zoom (1 to 3) to enlarge it, and to to move the frame during the shot, e.g. {"fit":"crop","x":50,"y":50,"zoom":1,"to":{"x":30,"y":40,"zoom":1.3}}; null clears it.'),
  camera: shotCameraSchema.nullable().optional()
    .describe('Camera setup, reason and overrides for the shot (filmCameraSetups.js); null resets it to inherited.'),
  keptStart: z.string().max(FILM_START_SIGNATURE_MAX).nullable().optional()
    .describe('The `signature` the start check returned, to keep a start still that differs from the clip head; null clears it.'),
}).strict();
