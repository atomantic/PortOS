/**
 * The pure half of merging one track into another: which takes move, and which
 * of them the kept track already has. Repeating a merge adds nothing.
 */

import { TAKE_ANNOTATIONS, makeRender } from './logic.js';

/** A track's takes, including audio it plays that no take records. */
export function takesOf(track) {
  const renders = track.renders || [];
  if (!track.audioFilename || renders.some((take) => take.audioFilename === track.audioFilename)) return renders;
  const { audioFilename, engine, modelId, durationSec, prompt, lyrics, createdAt } = track;
  const active = makeRender({ audioFilename, engine, modelId, durationSec, prompt, lyrics }, { now: createdAt });
  return active ? [...renders, active] : renders;
}

const FILLABLE = [...TAKE_ANNOTATIONS, 'sunoSongId'];

// Two records of one audio file are one take unless the owner said different things about them.
const agrees = (a, b) => TAKE_ANNOTATIONS.every((key) => !a[key] || !b[key] || a[key] === b[key]);

/**
 * `kept` plus the takes of `moving` it does not already hold. `renderIds` maps a
 * moving take id to the kept id that now stands for it, where they differ.
 * Untitled moving takes are named after `movingTitle`, so they stay tellable apart.
 */
export function mergeTakes(kept, moving, { movingTitle = '' } = {}) {
  const renders = [...kept];
  const renderIds = {};
  for (const take of moving) {
    // A legacy take's id comes from its filename, so two tracks can hold one id
    // for different records: a copy also shares the creation time.
    let index = renders.findIndex((other) => other.id === take.id && other.createdAt === take.createdAt);
    // Such a copy was made by an earlier attempt: keep later edits, including clears.
    let missing = (key, target) => !(key in target);
    if (index < 0) {
      index = renders.findIndex((other) => other.audioFilename === take.audioFilename && agrees(other, take));
      missing = (key, target) => !target[key];
      if (index >= 0) renderIds[take.id] = renders[index].id;
    }
    if (index < 0) {
      let { id } = take;
      while (renders.some((other) => other.id === id)) id = `${id}-2`;
      if (id !== take.id) renderIds[take.id] = id;
      renders.push({ ...take, id, ...(!take.title && movingTitle ? { title: movingTitle } : {}) });
      continue;
    }
    const target = renders[index];
    const filled = FILLABLE.filter((key) => take[key] && missing(key, target)).map((key) => [key, take[key]]);
    if (filled.length) renders[index] = { ...target, ...Object.fromEntries(filled) };
  }
  return { renders, renderIds };
}
