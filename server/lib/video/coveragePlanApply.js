/**
 * Turn a checked Plan coverage list (#25122) into each editor's existing edits, for an explicit Apply.
 *
 * A plan only applies when its check has no errors, which includes a stale revision: the editor rechecks
 * against its current state right before calling these. Cuts are compared with the shot boundaries the
 * plan was made over (`input.cuts`): a boundary the plan keeps is left alone, one it moved becomes a
 * cut-handle move (a roll edit, so runtime and the soundtrack stay put), a new cut becomes a split, and a
 * boundary the plan removes is reported, because neither editor merges shots as part of an apply.
 *
 * - Film edits the script text with the same functions as Split, the cut handles and Use as default,
 *   and returns the finishing changes those actions make (a split's carried settings, and each shot's
 *   clip start so its take plays at the plan's source frame, keeping the performance in sync).
 * - Music Video returns the board's own start and split requests, in an order that keeps every named
 *   shot valid. Its takes are chosen on the shot cards, so a take the plan changes is reported.
 * A segment with missing coverage is never filled here: new media is a separate, explicit request.
 */
import { filmDefaultTake, filmScript, insertFilmTake, moveFilmShotCut, moveFilmTakeFirst, splitFilmShot } from '../film/filmScript.js';
import { frameTimecode, toFrame } from './coveragePlan.js';
import { round3 } from '../primitives/roundNumber.js';

// Script lengths and board times are whole milliseconds.
const toSec = (frame, fps) => round3(frame / fps);

/** Why a plan cannot be applied (its check failed or is missing), or null when it can. */
export function coveragePlanApplyRefusal(check) {
  if (!check) return 'Check the plan before applying it.';
  if (check.errors.some((item) => item.code === 'STALE_REVISION')) return 'The project changed since this plan was made. Recalculate before applying.';
  if (check.errors.length) return `Fix ${check.errors.length === 1 ? 'the problem' : `the ${check.errors.length} problems`} in the plan before applying it.`;
  return null;
}

/**
 * The cut changes a plan makes, in frames: `moves` ({ from, to }) pair a removed boundary with the nearest
 * new cut that crosses no other boundary, `splits` are the remaining new cuts and `drops` the remaining removed boundaries.
 */
export function coveragePlanCutSteps(plan, input) {
  const { fps } = plan;
  const existing = [...new Set((input.cuts || []).map((cut) => toFrame(cut.atSec, fps)))].filter((f) => f > plan.startFrame && f < plan.endFrame);
  const planned = [...plan.segments].sort((a, b) => a.startFrame - b.startFrame).slice(1).map((segment) => segment.startFrame);
  const removed = existing.filter((frame) => !planned.includes(frame));
  const added = planned.filter((frame) => !existing.includes(frame));
  const pairs = removed.flatMap((from) => added.map((to) => ({ from, to, distance: Math.abs(to - from) }))).sort((a, b) => a.distance - b.distance);
  const moves = [];
  for (const pair of pairs) {
    const [lo, hi] = [Math.min(pair.from, pair.to), Math.max(pair.from, pair.to)];
    if (moves.some((move) => move.from === pair.from || move.to === pair.to || (move.from < pair.from) !== (move.to < pair.to))) continue;
    if (existing.some((frame) => frame > lo && frame < hi) || moves.some((move) => move.to > lo && move.to < hi)) continue;
    moves.push({ from: pair.from, to: pair.to });
  }
  return {
    moves: moves.sort((a, b) => a.from - b.from),
    splits: added.filter((frame) => !moves.some((move) => move.to === frame)),
    drops: removed.filter((frame) => !moves.some((move) => move.from === frame)),
  };
}

const dropNote = (frame, fps) => `The plan removes the cut at ${frameTimecode(frame, fps)}; merge those shots by hand if you want it gone.`;
const missingNote = (segment) => `${segment.startTc}–${segment.endTc} has no take (missing coverage): it needs new media, which Apply never requests.`;

/**
 * Apply `plan` to a Film script `body`: `{ body, rolledBody, splits, clipStarts, edits, skipped }`. `rolledBody` is the
 * script with only the cuts moved, before any split: the later shots' content keeps its film time from `body` to it
 * (film/retime/rolledCutPatch.js). `splits` are `{ fromId, toId, firstSec, lengthSec, video }` in the order made (for the
 * finishing and blocking a split carries); `clipStarts` maps shot ids to the clip start each now needs, which outranks
 * the one that keeps its film time; `edits` and `skipped` describe the result.
 */
export function filmCoverageApply(body, plan, input, { clipStarts = {}, reserved = [] } = {}) {
  const { fps } = plan;
  const shots = (text) => filmScript(text).scenes.map((shot) => ({ shot, start: toFrame(shot.startSec, fps), end: toFrame(shot.endSec, fps) }));
  const covering = (text, frame) => shots(text).find((item) => item.start <= frame && item.end > frame) || null;
  const { moves, splits: added, drops } = coveragePlanCutSteps(plan, input);
  const edits = [];
  const skipped = drops.map((frame) => dropNote(frame, fps));
  const splits = [];
  const rolled = new Set();
  let text = body;
  for (const { from, to } of moves) {
    const at = covering(text, from);
    const next = at && at.start === from ? moveFilmShotCut(text, at.shot.sceneId, 'start', toSec(to, fps)) : null;
    if (next === null) { skipped.push(`Could not move the cut at ${frameTimecode(from, fps)}: both shots need explicit [[SHOT]] notes.`); continue; }
    text = next;
    rolled.add(at.shot.sceneId);
    edits.push(`Move the cut at ${frameTimecode(from, fps)} to ${frameTimecode(to, fps)}`);
  }
  const rolledBody = text;
  const segments = [...plan.segments].sort((a, b) => a.startFrame - b.startFrame);
  // A range edge inside a shot is a cut only when the plan plays a different take there.
  const edgeSplits = [[segments[0], segments[0].startFrame], [segments.at(-1), segments.at(-1).endFrame]].flatMap(([segment, frame], i) => {
    const at = covering(text, i === 0 ? frame : frame - 1);
    if (!at || !segment.takeId || at.start === frame || at.end === frame) return [];
    return segment.takeId === `${at.shot.sceneId}:${filmDefaultTake(at.shot)?.filename}` ? [] : [frame];
  });
  // Right to left, so the shot a later split names keeps its id and the earlier half.
  for (const frame of [...new Set([...added, ...edgeSplits])].sort((a, b) => b - a)) {
    const at = covering(text, frame);
    const split = at ? splitFilmShot(text, at.shot.sceneId, toSec(frame, fps), { reserved: [...reserved, ...splits.map((item) => item.toId)] }) : null;
    if (!split) { skipped.push(`Could not split at ${frameTimecode(frame, fps)}: the shot needs an explicit [[SHOT]] note and both halves at least 0.1s.`); continue; }
    text = split.body;
    splits.push({ fromId: at.shot.sceneId, toId: split.newId, firstSec: split.firstSec, lengthSec: at.shot.endSec - at.shot.startSec, video: Boolean(split.take?.video) });
    edits.push(`Split ${at.shot.sceneId} at ${frameTimecode(frame, fps)}`);
  }
  const starts = {};
  for (const segment of segments) {
    if (!segment.takeId) { skipped.push(missingNote(segment)); continue; }
    const at = covering(text, segment.startFrame);
    if (!at || at.start !== segment.startFrame) { skipped.push(`${segment.startTc} is not the start of a shot after the cuts above; set its take by hand.`); continue; }
    const { sceneId } = at.shot;
    const [origin] = segment.takeId.split(':');
    const filename = segment.takeId.slice(origin.length + 1);
    const replaced = filmDefaultTake(at.shot)?.filename !== filename;
    if (replaced) {
      const next = moveFilmTakeFirst(insertFilmTake(text, sceneId, filename, `From ${origin}`), sceneId, filename);
      if (filmDefaultTake(filmScript(next).scenes.find((item) => item.sceneId === sceneId))?.filename !== filename) {
        skipped.push(`Could not make ${filename} the default take of ${sceneId}.`);
        continue;
      }
      text = next;
      edits.push(`Use ${filename} as the default take of ${sceneId}`);
    }
    // The take plays from this source frame, so its picture stays where the plan (and the soundtrack) put it.
    const start = toSec(segment.sourceInFrame, fps);
    const fresh = splits.some((item) => item.toId === sceneId);
    const moved = start !== (clipStarts[sceneId] ?? 0);
    // A moved cut moves the clip start of its later shot, so the plan's is listed even when it is the old one.
    if (fresh || replaced || moved || rolled.has(sceneId)) {
      starts[sceneId] = start;
      if (!fresh && moved) edits.push(`Start ${sceneId}'s clip at ${segment.sourceInTc}`);
    }
  }
  return { body: text, rolledBody, splits, clipStarts: starts, edits, skipped };
}

/**
 * The Music Video board requests for `plan`: `{ steps, edits, skipped }`, where a step is
 * `{ kind: 'start', sceneId, startSec }` (move a shot's start, the cut handle) or `{ kind: 'split', sceneId, atSec }`.
 */
export function musicVideoCoverageSteps(project, plan, input) {
  const { fps } = plan;
  const board = (project?.scenes || []).filter((scene) => typeof scene.startSec === 'number' && typeof scene.endSec === 'number')
    .map((scene) => ({ id: scene.sceneId, origin: scene.sceneId, start: toFrame(scene.startSec, fps), end: toFrame(scene.endSec, fps) }))
    .sort((a, b) => a.start - b.start);
  const { moves, splits, drops } = coveragePlanCutSteps(plan, input);
  const steps = [];
  const edits = [];
  const skipped = drops.map((frame) => dropNote(frame, fps));
  for (const { from, to } of moves) {
    const index = board.findIndex((scene) => scene.start === from);
    if (index <= 0) { skipped.push(`No shot starts at ${frameTimecode(from, fps)} any more.`); continue; }
    board[index].start = to;
    board[index - 1].end = to;
    steps.push({ kind: 'start', sceneId: board[index].id, startSec: toSec(to, fps) });
    edits.push(`Move the start of ${board[index].id} to ${frameTimecode(to, fps)}`);
  }
  for (const frame of [...splits].sort((a, b) => b - a)) {
    const index = board.findIndex((scene) => scene.start < frame && scene.end > frame);
    if (index < 0) { skipped.push(`No shot covers ${frameTimecode(frame, fps)} to split.`); continue; }
    const scene = board[index];
    board.splice(index + 1, 0, { id: null, origin: null, start: frame, end: scene.end });
    scene.end = frame;
    steps.push({ kind: 'split', sceneId: scene.id, atSec: toSec(frame, fps) });
    edits.push(`Split ${scene.id} at ${frameTimecode(frame, fps)} (the new shot starts without a clip)`);
  }
  for (const segment of plan.segments) {
    if (!segment.takeId) { skipped.push(missingNote(segment)); continue; }
    const holder = board.find((scene) => scene.start <= segment.startFrame && scene.end > segment.startFrame);
    if (holder && `scene:${holder.origin}` !== segment.takeId) {
      skipped.push(`${segment.startTc}: choose ${segment.takeId.replace(/^scene:/, 'the clip of ')} on ${holder.id ? `${holder.id}'s` : 'the new shot\'s'} card.`);
    }
  }
  return { steps, edits, skipped };
}
