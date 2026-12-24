/** The length of a short local clip that nobody sized: a sketch or a Mind draft. */

import { VIDEO_GEN_MODE } from '../../lib/generationModes.js';
import { DRAFT_CLIP_SECONDS, shotClipLength } from '../../lib/video/shotClipLength.js';
import { resolveVideoModelSelection } from './modelSelection.js';

/** `{ numFrames, fps }` for the shortest clip of at least `DRAFT_CLIP_SECONDS` that this install's default model renders. */
export async function localDraftClip() {
  const { model } = await resolveVideoModelSelection();
  const clip = shotClipLength(VIDEO_GEN_MODE.LOCAL, DRAFT_CLIP_SECONDS, { model });
  return clip && { numFrames: clip.numFrames, fps: clip.fps };
}
