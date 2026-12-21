/**
 * Clip refinement (#25120): the edit text, lighting-only scope and source-range rules Music Video and Film share.
 *
 * Both editors' previews and submissions compose a saved take's edit through these, so they agree.
 */

export const CLIP_REFINEMENT_BACKENDS = Object.freeze(['gemini', 'fal', 'fal-kling-o3']);
export const CLIP_REFINEMENT_INTENTS = Object.freeze(['free', 'lighting']);

// What a lighting-only edit asks the model to keep. These are requests: a generative edit can still
// change them, so the director compares the result against the original before promoting it.
export const LIGHTING_PRESERVATION = Object.freeze([
  Object.freeze({ id: 'identity', label: 'Identity', text: "every person's face, identity and wardrobe" }),
  Object.freeze({ id: 'action', label: 'Action', text: 'the action and performance' }),
  Object.freeze({ id: 'composition', label: 'Composition', text: 'the framing, composition and camera path' }),
  Object.freeze({ id: 'timing', label: 'Timing', text: 'the timing and shot duration' }),
  Object.freeze({ id: 'sound', label: 'Sound', text: 'the sound' }),
]);

export const LIGHTING_LOCAL_ALTERNATIVE = 'A whole-frame warmth, exposure, contrast or color change needs no regeneration: Film Look applies it locally and keeps the performance exactly.';

const sentence = (text) => {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

/** The edit text for a lighting-only change. `videoName` is how the model names the source (`@Video1`, or prose). */
export function lightingEditPrompt({ change, where = '', when = '' }, videoName) {
  return [
    `Lighting-only edit of ${videoName}. Change only the light: ${sentence(change)}`,
    where.trim() ? `Where: ${sentence(where)}` : null,
    when.trim() ? `When: ${sentence(when)}` : 'When: throughout the clip.',
    `Keep unchanged: ${LIGHTING_PRESERVATION.map((item) => item.text).join('; ')}.`,
    'Do not add cuts, people, props or set dressing, and do not change the cast.',
  ].filter(Boolean).join('\n');
}

/** The prompt a request composes before the provider's own builder: free-form text goes as written. */
export function composeRefinementPrompt({ intent, prompt, lighting }, { videoName }) {
  return intent === 'lighting' ? lightingEditPrompt(lighting, videoName) : prompt;
}

// A requested range within this of the whole clip is the whole clip.
const RANGE_TOLERANCE_SEC = 0.05;

/**
 * The part of the source the request names and whether the provider would get more than that.
 * Every refinement backend receives the whole file, so a narrower range is disclosed and refused
 * unless the caller accepts the whole file.
 */
export function refinementSourceRange(range, durationSec) {
  const whole = { startSec: 0, endSec: Number.isFinite(durationSec) ? durationSec : null };
  if (!range) return { sent: whole, requested: null, narrower: false };
  const narrower = range.startSec > RANGE_TOLERANCE_SEC
    || (whole.endSec !== null && range.endSec < whole.endSec - RANGE_TOLERANCE_SEC);
  return { sent: whole, requested: { startSec: range.startSec, endSec: range.endSec }, narrower };
}
