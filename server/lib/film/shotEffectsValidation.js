// Shared Zod schemas for per-shot film look, cut transitions, wipes, cut handovers and in-shot glitches across Music Video and Film projects.

import { FILM_PICTURE_FILE, FILM_REFERENCE_NAME_MAX, FILM_REFERENCE_ROLES, FILM_SHOT_REFERENCE_LIMIT } from './shotFrames.js';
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
export const shotFinishingFields = {
  // The shot's own film look (lib/film/filmLook.js); null follows the camera/project look.
  filmLook: filmLookSchema.nullable().optional(),
  // A glitch over the cut into / out of this shot (musicVideoTransitions.js); null clears it.
  transitionIn: z.enum(MUSIC_VIDEO_TRANSITIONS).nullable().optional(),
  transitionOut: z.enum(MUSIC_VIDEO_TRANSITIONS).nullable().optional(),
  transitionInPlacement: effectPlacementSchema.nullable().optional(),
  transitionOutPlacement: effectPlacementSchema.nullable().optional(),
  // An image-to-image wipe on the cut into / out of this shot (musicVideoWipes.js); null clears it.
  wipeIn: shotWipeSchema.nullable().optional(),
  wipeOut: shotWipeSchema.nullable().optional(),
  // Glitches at moments inside the shot; null clears them.
  glitches: z.array(shotGlitchSchema).max(MUSIC_VIDEO_SHOT_GLITCH_LIMIT).nullable().optional(),
  // An effect across the cut out of this shot (musicVideoCutEffects.js); null clears it.
  cutEffect: shotCutEffectSchema.nullable().optional(),
  // Which way the shot travels across the frame (lib/video/screenTravel.js); null clears it.
  screenTravel: z.enum(SCREEN_TRAVEL_DIRECTIONS).nullable().optional(),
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

// Text over a shot (shotText.js). `startSec` and `endSec` count from the shot's in point; without `endSec` it stays until the cut.
const designOffset = z.number().min(-DESIGN_PLACEMENT_LIMITS.offset).max(DESIGN_PLACEMENT_LIMITS.offset);
const shotTextObject = z.object({
  hidden: z.boolean().optional(),
  designPlacement: z.object({
    x: designOffset, y: designOffset,
    scale: z.number().min(DESIGN_PLACEMENT_LIMITS.minScale).max(DESIGN_PLACEMENT_LIMITS.maxScale),
  }).strict().optional(),
  text: z.string().trim().min(1).max(SHOT_TEXT_LIMITS.textMax),
  subtitle: z.string().trim().max(SHOT_TEXT_LIMITS.textMax).optional(),
  font: z.enum(TITLE_CARD_FONTS).optional(),
  position: z.enum(SHOT_TEXT_POSITIONS).optional(),
  style: z.enum(SHOT_TEXT_STYLES).optional(),
  color: hexColorSchema.optional(),
  size: z.number().int().min(SHOT_TEXT_LIMITS.sizeMin).max(SHOT_TEXT_LIMITS.sizeMax).optional(),
  startSec: z.number().min(0).max(SHOT_TEXT_LIMITS.startMax).optional(),
  endSec: z.number().positive().max(SHOT_TEXT_LIMITS.startMax + SHOT_TEXT_LIMITS.windowMin).nullable().optional(),
  entrance: z.enum(SHOT_TEXT_ENTRANCES).optional(),
  entranceSec: z.number().min(SHOT_TEXT_LIMITS.secMin).max(SHOT_TEXT_LIMITS.secMax).optional(),
  exit: z.enum(SHOT_TEXT_EXITS).optional(),
  exitSec: z.number().min(SHOT_TEXT_LIMITS.secMin).max(SHOT_TEXT_LIMITS.secMax).optional(),
  design: titleDesignSchema.nullable().optional(),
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
export const cropFields = { x: z.number().min(0).max(100), y: z.number().min(0).max(100) };

const shotReferencesSchema = z.array(z.object({
  filename: z.string().max(500).regex(FILM_PICTURE_FILE),
  name: z.string().trim().min(1).max(FILM_REFERENCE_NAME_MAX),
  role: z.enum(FILM_REFERENCE_ROLES).optional(),
}).strict()).max(FILM_SHOT_REFERENCE_LIMIT);

export const shotFinishingSchema = z.object({
  ...shotFinishingFields,
  textEffect: shotTextSchema.nullable().optional(),
  // null clears it (Reset to script).
  prompt: filmShotPromptSchema.nullable().optional(),
  // A clip made from the shot's still sends the motion text in place of the full visual prompt (#25114); false/null turns it off.
  motionMode: z.boolean().nullable().optional(),
  // The director's motion text for that clip, saved and reset apart from `prompt`; null clears it (Reset motion).
  motionPrompt: filmShotPromptSchema.nullable().optional(),
  // The shot's own render inputs (shotFrames.js): null frame references are Automatic (the cast its text names), null clip references are none.
  frameReferences: shotReferencesSchema.nullable().optional(),
  clipReferences: shotReferencesSchema.nullable().optional(),
  // The still take a clip ends on, and the prompt an end frame renders from; null clears each.
  endFrame: z.string().max(500).regex(FILM_PICTURE_FILE).nullable().optional(),
  endFramePrompt: filmShotPromptSchema.nullable().optional(),
  // A Grok clip uses the start frame for place and blocking only, so the picked references lead; false/null clears it.
  startFrameLayout: z.boolean().nullable().optional(),
  // The default video take's own sound (0 to MAX_VOLUME, where 1 is its recorded level) and where the clip starts, in seconds. Film-only; null clears.
  clipVolume: z.number().min(0).max(MAX_VOLUME).nullable().optional(),
  clipStartSec: z.number().min(0).max(3600).nullable().optional(),
  // Hand-set playback speed delta in frames/sec around 24 fps (shared with Music Video); 0/null clears.
  speedFps: z.number().int().min(CLIP_SPEED_FPS_RANGE.min).max(CLIP_SPEED_FPS_RANGE.max).nullable().optional(),
  // Play the clip backwards over its window (shared with Music Video); false/null clears.
  reverse: z.boolean().nullable().optional(),
  // A take shorter than its shot holds its last frame for the rest of it (Prepare cut and the OTIO export); false/null clears it.
  holdLastFrame: z.boolean().nullable().optional(),
  // Flip the shot's picture left to right in the cut and rehearsal (Music Video's Mirror); false/null clears it.
  mirror: z.boolean().nullable().optional(),
  framing: z.union([
    z.object({ fit: z.literal('fit') }).strict(),
    z.object({ fit: z.literal('crop'), ...cropFields }).strict(),
  ]).nullable().optional(),
  // The shot's camera setup, reason and field overrides (filmCameraSetups.js). Film-only; null resets it to inherited.
  camera: shotCameraSchema.nullable().optional(),
  // The director keeps a start still that differs from the clip head (#27727): the `signature` the start check returned. null clears it.
  keptStart: z.string().max(FILM_START_SIGNATURE_MAX).nullable().optional(),
}).strict();
