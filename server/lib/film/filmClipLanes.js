/**
 * Film clips batch (#24730): the video renderers a batch of clips from stills can run on, and the batch cap.
 *
 * Each lane starts a clip from a still (image-to-video). Reactor and Gemini are left out: Reactor chains
 * session clips rather than starting from a picture, and Gemini has neither a price nor a length control.
 */
import { VIDEO_GEN_MODE } from '../generationModes.js';

export const FILM_CLIP_LANES = Object.freeze([
  VIDEO_GEN_MODE.LOCAL, VIDEO_GEN_MODE.GROK, VIDEO_GEN_MODE.FAL, VIDEO_GEN_MODE.RUNWAY, VIDEO_GEN_MODE.HIGGSFIELD, VIDEO_GEN_MODE.GOOGLE, VIDEO_GEN_MODE.VIVIX,
]);

/** One batch queues at most this many clips; more shots need a second batch. */
export const FILM_CLIPS_MAX_BATCH = 40;
