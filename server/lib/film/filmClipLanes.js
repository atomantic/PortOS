/**
 * Film clips batch (#24730): the video renderers a batch of clips from stills can run on, and the batch cap.
 *
 * Each lane starts a clip from a still. Reactor only chains session clips.
 */
import { VIDEO_GEN_MODE } from '../generationModes.js';

export const FILM_CLIP_LANES = Object.freeze([
  VIDEO_GEN_MODE.LOCAL, VIDEO_GEN_MODE.GROK, VIDEO_GEN_MODE.GEMINI, VIDEO_GEN_MODE.FAL, VIDEO_GEN_MODE.RUNWAY, VIDEO_GEN_MODE.HIGGSFIELD, VIDEO_GEN_MODE.GOOGLE, VIDEO_GEN_MODE.VIVIX,
]);

/** One batch queues at most this many clips; more shots need a second batch. */
export const FILM_CLIPS_MAX_BATCH = 40;
