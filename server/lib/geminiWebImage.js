/**
 * Gemini Web image generation metadata and pure prompt/aspect helpers.
 *
 * Dependency-free leaf shared by `imageGen/geminiWeb.js`, `imageGen/geminiWebDriver.js`,
 * `imageGen/cloudProviderConfig.js`, and the client settings/picker surfaces.
 *
 * Renders run through the "Create image" tool at gemini.google.com inside the
 * user's signed-in PortOS Browser (no API key or metered Cloud billing).
 */
import { nearestRatio } from './aspectRatios.js';

export const GEMINI_WEB_IMAGE_MODEL = Object.freeze({
  id: 'gemini-web-image',
  label: 'Gemini Web (PortOS Browser)',
});

// Maximum reference/init images attached to a single Gemini web composer prompt.
export const GEMINI_WEB_IMAGE_MAX_INPUT_IMAGES = 10;

// Aspect ratios the Gemini web image composer may offer or describe.
export const GEMINI_WEB_IMAGE_ASPECTS = Object.freeze(['1:1', '3:4', '4:3', '9:16', '16:9']);

/**
 * The text sent to the Gemini web composer: the user's prompt plus any folded
 * "Avoid:" negative-prompt clause (same contract as google.js / fal.js / higgsfield.js).
 */
export function geminiWebImagePromptText(prompt = '', negativePrompt = '') {
  const negative = typeof negativePrompt === 'string' ? negativePrompt.trim() : '';
  const base = String(prompt ?? '').trim();
  return negative ? `${base}\nAvoid: ${negative}` : base;
}

/**
 * Nearest supported aspect ratio for a requested pixel canvas, or null when
 * dimensions are absent/non-positive so the composer keeps its default.
 */
export function geminiWebImageAspectRatio(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return nearestRatio(w, h, GEMINI_WEB_IMAGE_ASPECTS);
}
