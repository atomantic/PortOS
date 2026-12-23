/**
 * Names for the Video Timelines a film prepares: film title, version and chapter, numbered when a film has several cuts of one version.
 */

import { TIMELINE_NAME_MAX } from './videoTimelineConstraints.js';

const COPY_NUMBER = / \(\d+\)$/;
const joinName = (title, suffix) => `${title.slice(0, Math.max(0, TIMELINE_NAME_MAX - suffix.length))}${suffix}`.slice(0, TIMELINE_NAME_MAX);

/** `<film> · <version>`, then ` · <chapter>` for a chapter. The film title is shortened first. */
export const filmCutName = (title, ...parts) => joinName(title, parts.filter(Boolean).map((part) => ` · ${part}`).join(''));

/** `name`, or `name (2)`, `name (3)` … when `taken` already holds it. */
export function uniqueFilmCutName(name, taken) {
  const used = new Set(taken);
  let unique = name;
  for (let copy = 2; used.has(unique); copy += 1) unique = joinName(name, ` (${copy})`);
  return unique;
}

/** Whether `name` is one of `generated`, with or without a copy number. */
export const isFilmCutName = (name, generated) => generated.includes(name) || generated.includes(name.replace(COPY_NUMBER, ''));
