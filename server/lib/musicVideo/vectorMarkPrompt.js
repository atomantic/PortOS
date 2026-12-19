/** Builds the exact tool-free artwork prompt and labeled additions used by the mark authoring form. */
import { CREATIVE_LATITUDE_ADDITION, withCreativeLatitude } from '../creative/creativeLatitude.js';

export const MARK_DESCRIPTION_MAX = 2000;
const format = { id: 'mark-format', label: 'Static SVG artwork format',
  text: 'Create one original vector mark from the description. Return only an SVG with a positive viewBox and at most 64 KiB. Use paths, rects, circles, ellipses, lines, polygons, polylines or groups and solid fills. Omit text, images, CSS, scripts, defs and resource references.' };
export function buildVectorMarkPrompt(description) {
  return { sentPrompt: withCreativeLatitude(`${format.text}\n\n${description}`), promptAdditions: [CREATIVE_LATITUDE_ADDITION, format] };
}
