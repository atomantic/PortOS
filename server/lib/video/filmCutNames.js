/**
 * Names for the Video Timelines a film prepares: film title, version and chapter, numbered when a film has several cuts of one version.
 */

import { TIMELINE_NAME_MAX } from './videoTimelineConstraints.js';

const joinName = (title, suffix) => `${title.slice(0, Math.max(0, TIMELINE_NAME_MAX - suffix.length))}${suffix}`.slice(0, TIMELINE_NAME_MAX);

/** `<film> · <version>`, then ` · <chapter>` for a chapter. The film title is shortened first. */
export const filmCutName = (title, ...parts) => joinName(title, parts.filter(Boolean).map((part) => ` · ${part}`).join(''));

/** `<film> teaser`, for a cut of chosen shots. The film title is shortened first. */
export const filmTeaserName = (title) => joinName(title, ' teaser');

/** `name`, or `name (2)`, `name (3)` … when `taken` already holds it. */
export function uniqueFilmCutName(name, taken) {
  const used = new Set(taken);
  let unique = name;
  for (let copy = 2; used.has(unique); copy += 1) unique = joinName(name, ` (${copy})`);
  return unique;
}
