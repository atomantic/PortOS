/**
 * Gemini Omni 1.2 Flash as the Gemini web app serves it: clip length, reference limit and the
 * two canvases its composer offers.
 */

export const GEMINI_OMNI_WEB_MODEL = Object.freeze({
  id: 'gemini-omni-1.2-flash',
  label: 'Gemini Omni 1.2 Flash',
  clipSeconds: 10,
});

// Reference images beside the start frame. The web app states no limit for this tool,
// so this matches the Grok lane; Gemini's own refusal is reported if it wants fewer.
export const GEMINI_WEB_CLIP_REFERENCE_LIMIT = 7;

// Gemini Apps (not the separate Omni API) accepts one source video and up to five images.
// https://support.google.com/gemini/answer/16126339
export const GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT = 5;

/** The only canvases the composer offers. */
export const GEMINI_WEB_ASPECTS = Object.freeze(['16:9', '9:16']);

// Same 2% the image lanes allow before calling a frame off-ratio (imageGen/aspectConform.js).
const ASPECT_TOLERANCE = 0.02;

const requestedShape = (aspect, width, height) => (
  typeof aspect === 'string' && /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(aspect)
    ? aspect.split(':').map(Number)
    : [Number(width), Number(height)]
);

/** The composer's aspect choice for a project aspect such as 9:16. Anything not taller than wide is Landscape. */
export function geminiWebAspectChoice(aspect, width, height) {
  const [w, h] = requestedShape(aspect, width, height);
  return h > w ? 'Portrait (9:16)' : 'Landscape (16:9)';
}

/**
 * Whether Gemini renders the requested canvas as asked. A request that states no shape is
 * not a mismatch (the composer's default applies); a square or 4:3 one is, because
 * `geminiWebAspectChoice` would quietly answer it with Landscape.
 */
export function geminiWebRendersCanvas(aspect, width, height) {
  const [w, h] = requestedShape(aspect, width, height);
  if (!(w > 0 && h > 0)) return true;
  return GEMINI_WEB_ASPECTS.some((offered) => {
    const [ow, oh] = offered.split(':').map(Number);
    return Math.abs((w / h) / (ow / oh) - 1) <= ASPECT_TOLERANCE;
  });
}

/**
 * Visible prompt addition naming Gemini's ordered image attachments when a clip
 * carries an end frame: Image 1 is the start frame, Image 2 is the end frame,
 * and Image 3+ are any cast/visual references. Returns null when no end frame
 * is attached so plain Gemini renders send the prompt as written.
 */
export function geminiWebImageGuideAddition({ hasImage = false, hasEndImage = false, references = [] } = {}) {
  if (!hasImage || !hasEndImage) return null;
  const lines = [
    'Image 1 is the start frame of the video.',
    'Image 2 is the end frame of the video.',
  ];
  for (const [index, ref] of (references || []).entries()) {
    const label = String(ref?.label || ref?.role || 'visual reference').replace(/\s+/g, ' ').trim() || 'visual reference';
    lines.push(`Image ${index + 3} is the reference for ${label}.`);
  }
  return { id: 'gemini-frame-guide', label: 'Start & end frames', text: lines.join(' ') };
}

/** Combine the frame-role guide (when an end frame is present) with the user's prompt. */
export function geminiWebSentPromptText({ prompt = '', hasImage = false, hasEndImage = false, references = [] } = {}) {
  const addition = geminiWebImageGuideAddition({ hasImage, hasEndImage, references });
  if (!addition) return { prompt: prompt || '', addition: null };
  const trimmed = String(prompt || '').trim();
  return { prompt: trimmed ? `${addition.text}\n\n${trimmed}` : addition.text, addition };
}
