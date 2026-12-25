// Shared Zod schemas for per-shot film look, cut transitions, wipes, cut handovers and in-shot glitches across Music Video and Film projects.

import { SHOT_TEXT_ENTRANCES } from './shotText.js';
import { TITLE_CARD_FONTS, TITLE_CARD_LIMITS, TITLE_CARD_POSITIONS } from '../musicVideo/musicVideoTitleCard.js';
import { z } from '../schema/index.js';
import { filmLookSchema } from './filmLookValidation.js';
import { MAX_VOLUME } from '../video/videoTimelineConstraints.js';
import { SCREEN_TRAVEL_DIRECTIONS } from '../video/screenTravel.js';
import { shotCameraSchema } from './camera/filmCameraValidation.js';
import { CLIP_SPEED_FPS_RANGE } from '../musicVideo/musicVideoLayers.js';
import {
  MUSIC_VIDEO_GLITCH_EDGES, MUSIC_VIDEO_GLITCH_REPEAT_LIMIT, MUSIC_VIDEO_GLITCH_REPEAT_SEC,
  MUSIC_VIDEO_SHOT_GLITCH_LIMIT, MUSIC_VIDEO_TRANSITIONS,
} from '../musicVideo/musicVideoTransitions.js';
import { MUSIC_VIDEO_WIPE_SEC, MUSIC_VIDEO_WIPES } from '../musicVideo/musicVideoWipes.js';
import { BEAT_TOGGLE_OVERLAP, BEAT_TOGGLE_RATES, MUSIC_VIDEO_CUT_EFFECTS } from '../musicVideo/musicVideoCutEffects.js';

// One glitch inside a shot, or a camera's default glitch (musicVideoTransitions.js).
export const shotGlitchSchema = z.object({
  atSec: z.number().min(0).max(3600),
  style: z.enum(MUSIC_VIDEO_TRANSITIONS),
  lengthSec: z.number().positive().max(4).nullable().optional(),
  strength: z.number().min(0).max(1).nullable().optional(),
  count: z.number().int().min(1).max(MUSIC_VIDEO_GLITCH_REPEAT_LIMIT).nullable().optional(),
  everySec: z.number().min(MUSIC_VIDEO_GLITCH_REPEAT_SEC.min).max(MUSIC_VIDEO_GLITCH_REPEAT_SEC.max).nullable().optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i, 'color is #rrggbb').nullable().optional(),
  edge: z.enum(MUSIC_VIDEO_GLITCH_EDGES).nullable().optional(),
});

// A shot's wipe on one of its cuts (musicVideoWipes.js).
export const shotWipeSchema = z.object({
  style: z.enum(MUSIC_VIDEO_WIPES),
  lengthSec: z.number().min(MUSIC_VIDEO_WIPE_SEC.min).max(MUSIC_VIDEO_WIPE_SEC.max).nullable().optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i, 'color is #rrggbb').nullable().optional(),
});

// An effect across the cut out of a shot (musicVideoCutEffects.js), kept with its settings while switched off.
export const shotCutEffectSchema = z.object({
  style: z.enum(MUSIC_VIDEO_CUT_EFFECTS),
  enabled: z.boolean().optional(),
  overlapSec: z.number().min(BEAT_TOGGLE_OVERLAP.min).max(BEAT_TOGGLE_OVERLAP.max).optional(),
  rate: z.enum(BEAT_TOGGLE_RATES).optional(),
});

// Per-shot finishing fields shared by Music Video scenes and Film draft shots.
export const shotFinishingFields = {
  // The shot's own film look (lib/film/filmLook.js); null follows the camera/project look.
  filmLook: filmLookSchema.nullable().optional(),
  // A glitch over the cut into / out of this shot (musicVideoTransitions.js); null clears it.
  transitionIn: z.enum(MUSIC_VIDEO_TRANSITIONS).nullable().optional(),
  transitionOut: z.enum(MUSIC_VIDEO_TRANSITIONS).nullable().optional(),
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
export const filmShotPromptSchema = z.string().superRefine((value, ctx) => {
  if (value.length > FILM_SHOT_PROMPT_MAX) {
    ctx.addIssue({ code: 'custom', message: `Shot prompt is ${value.length} characters; the limit is ${FILM_SHOT_PROMPT_MAX}.` });
  }
});

export const shotTextSchema = z.object({
  text: z.string().trim().min(1).max(TITLE_CARD_LIMITS.textMax),
  font: z.enum(TITLE_CARD_FONTS).optional(),
  position: z.enum(TITLE_CARD_POSITIONS).optional(),
  entrance: z.enum(SHOT_TEXT_ENTRANCES).optional(),
  entranceSec: z.number().min(0.1).max(3).optional(),
  size: z.number().int().min(TITLE_CARD_LIMITS.sizeMin).max(TITLE_CARD_LIMITS.sizeMax).optional(),
}).strict();

export const shotFinishingSchema = z.object({
  ...shotFinishingFields,
  textEffect: shotTextSchema.nullable().optional(),
  // null clears it (Reset to script).
  prompt: filmShotPromptSchema.nullable().optional(),
  // A clip made from the shot's still sends the motion text in place of the full visual prompt (#25114); false/null turns it off.
  motionMode: z.boolean().nullable().optional(),
  // The director's motion text for that clip, saved and reset apart from `prompt`; null clears it (Reset motion).
  motionPrompt: filmShotPromptSchema.nullable().optional(),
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
  // The shot's camera setup, reason and field overrides (filmCameraSetups.js). Film-only; null resets it to inherited.
  camera: shotCameraSchema.nullable().optional(),
}).strict();
