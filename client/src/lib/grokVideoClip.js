/**
 * Re-export of `server/lib/grokVideoClip.js` — Grok clip lengths, plus the chained video lengths up to 30s.
 */

/**
 * The clip lengths grok’s image_to_video actually delivers.
 *
 * Re-export of `server/lib/grokVideoClip.js` — the one definition of this rule,
 * imported rather than copied so the two runtimes cannot drift. The file stays
 * so every `lib/grokVideoClip` import path in the client is unchanged.
 */
export { GROK_CLIP_REFERENCE_LIMIT, GROK_VIDEO_DEFAULT_DURATION, GROK_VIDEO_DURATIONS, GROK_VIDEO_LENGTHS, planGrokClipDurations } from '../../../server/lib/grokVideoClip.js';
