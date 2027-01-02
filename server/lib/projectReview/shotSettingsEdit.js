/**
 * The `shot-settings` edit of a Film review: checking it, keeping the values it replaces, and applying it while they are unchanged.
 *
 * A filed edit is `{ type, shotId, set, before }`. `set` holds each named field as accepting stores it and `before` the
 * same fields as they were at filing; null means the shot has none. A designed title is named by its version in use,
 * never by its code, so a review stays small and a change of words keeps the design.
 */

import { isDeepStrictEqual } from 'node:util';
import { cleanShotFinishing } from '../film/shotFinishing.js';
import { shotTextPatchProblem } from '../film/shotTextPatch.js';

const NEEDS = { transitionInPlacement: 'transitionIn', transitionOutPlacement: 'transitionOut' };

function settingOf(entry, field) {
  const value = entry?.[field] ?? null;
  if (field !== 'textEffect' || !value?.design) return value;
  const { active, off } = value.design;
  return { ...value, design: { active, ...(off ? { off } : {}) } };
}

/**
 * Checks the `patch` a finding sent against the shot's saved finishing `entry`. Returns `{ set, before, problems }`;
 * each problem is `{ path, message }` with the path inside `patch`. A field that would change nothing is a problem.
 */
export function prepareShotSettings(entry, patch) {
  const { textEffect } = patch;
  const textProblem = shotTextPatchProblem(entry?.textEffect, textEffect);
  if (textProblem) return { problems: [{ path: ['textEffect', textProblem.field], message: textProblem.message }] };
  const next = cleanShotFinishing({ ...entry, ...patch, ...(textEffect ? { textEffect: { ...entry?.textEffect, ...textEffect } } : {}) });
  const pick = (from) => Object.fromEntries(Object.keys(patch).map((field) => [field, settingOf(from, field)]));
  const set = pick(next);
  const before = pick(entry);
  const problems = Object.keys(patch).filter((field) => isDeepStrictEqual(set[field], before[field])).map((field) => ({
    path: [field],
    message: patch[field] && NEEDS[field] && !next?.[NEEDS[field]]
      ? `This shot has no ${NEEDS[field]}. Send one with it.`
      : 'This changes nothing: the shot already plays this way. Leave it out.',
  }));
  return { set, before, problems };
}

/**
 * The shot's finishing with a filed edit applied to `entry`, or null when it no longer fits: a named field changed since
 * it was filed, or the shot cannot hold the result (a placement whose transition is gone, a field of a newer version).
 */
export function applyShotSettings(entry, { set, before }) {
  const fields = Object.keys(set ?? {});
  if (!fields.length || !fields.every((field) => isDeepStrictEqual(settingOf(entry, field), before?.[field] ?? null))) return null;
  const design = entry?.textEffect?.design;
  const next = cleanShotFinishing({ ...entry, ...set, ...(set?.textEffect && design ? { textEffect: { ...set.textEffect, design } } : {}) });
  return fields.every((field) => isDeepStrictEqual(settingOf(next, field), set[field] ?? null)) ? next ?? {} : null;
}
