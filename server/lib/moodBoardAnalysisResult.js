/**
 * The analysis object stored on a mood board item after one prompt-from-media run, shared by the
 * server's board job and the client's per-item flow.
 */
import { isNonBlankStr } from './textUtils.js';

/**
 * Prefers the prompt that matches the item's own type (video items keep the
 * video prompt) and falls back to the other target when the model only filled
 * one. A blank prompt counts as missing; returns null when neither is usable.
 */
export function moodBoardAnalysisFromResult(item, result) {
  if (!result) return null;
  const preferVideo = item?.type === 'video';
  const primary = preferVideo ? result.videoPrompt : result.imagePrompt;
  const fallback = preferVideo ? result.imagePrompt : result.videoPrompt;
  const usedPrimary = isNonBlankStr(primary);
  const prompt = usedPrimary ? primary : fallback;
  if (!isNonBlankStr(prompt)) return null;
  const negative = usedPrimary
    ? (preferVideo ? result.videoNegativePrompt : result.imageNegativePrompt)
    : (preferVideo ? result.imageNegativePrompt : result.videoNegativePrompt);
  return {
    prompt,
    negativePrompt: negative || null,
    rationale: result.rationale || null,
    providerId: result.providerId || null,
    model: result.model || null,
  };
}
