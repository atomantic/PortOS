/**
 * Plan coverage (#25122): a frame-accurate, read-only cut suggestion for a selected timeline range, motivated by speech, action and music cues.
 *
 * Shared by Film and Music Video. The input names the range, the takes that already exist (where each
 * source frame sits on the timeline and which part of it is usable), the project's camera choices,
 * protected holds and timing cues; the output is a list of segments that tile the range exactly, each
 * with source in/out, the cue and time that motivates it, camera, framing, move, end pose, reason and
 * the takes that could cover it. Nothing here reads or writes a project: the plan is a suggestion the
 * director edits locally and applies, if at all, through the editors' existing actions.
 *
 * - Cuts are chosen from authored cuts, held reactions, glances, pauses between spoken or sung words
 *   and marked actions, best first, never inside a protected hold. A shot still longer than the pacing
 *   ceiling is split with `planShotSplit` (a pause between sung lines, a lyric boundary, then a beat).
 * - A take's alignment is fixed: source frames follow from its sync point, never slid against the song.
 * - A segment no take covers is MISSING coverage: a new angle needs new media. A crop of another take is
 *   never offered as one, because cropping cannot reveal an angle the camera never saw.
 * - `locks` are segments from an earlier plan kept verbatim; only the spans between them are re-planned,
 *   so the range's total frame count is conserved.
 */
import { getCameraMovement } from '../cameraMovements.js';
import { planShotSplit } from '../musicVideo/musicVideoShotTiming.js';

export const COVERAGE_PLAN_VERSION = 1;
export const COVERAGE_CUE_KINDS = Object.freeze(['word', 'line', 'phrase', 'beat', 'action', 'glance', 'reaction']);
export const COVERAGE_CUE_SOURCES = Object.freeze(['observed', 'suggested']);
export const COVERAGE_EDITORS = Object.freeze(['film', 'music-video']);
const COVERAGE_DEFAULT_FPS = 24;
const COVERAGE_PREFERENCE_DEFAULTS = Object.freeze({
  singleShot: false, speechFraming: 'close', minShotSec: 0.5, maxShotSec: null, maxLargeMoves: 2, minPauseSec: 0.25, keepAuthoredCuts: true,
});

// Best first: the director's own cut, then what the performers do, then a pause, then a marked action.
const RANK = Object.freeze({ authored: 0, reaction: 1, glance: 1, pause: 2, action: 3 });
const PACING_TEXT = Object.freeze({ pause: 'a pause between sung lines', line: 'a lyric or phrase boundary', beat: 'a beat', even: 'an even split (no cue in reach)' });

export const toFrame = (sec, fps) => Math.round(sec * fps);
const toSec = (frame, fps) => Math.round((frame / fps) * 1e6) / 1e6;
const pad = (n) => String(n).padStart(2, '0');

/** `HH:MM:SS:FF` for a whole frame count at an integer frame rate. */
export function frameTimecode(frame, fps) {
  const sign = frame < 0 ? '-' : '';
  const abs = Math.abs(frame);
  const seconds = Math.floor(abs / fps);
  return `${sign}${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}:${pad(abs % fps)}`;
}

const quote = (text) => (text ? `“${text.length > 60 ? `${text.slice(0, 57)}…` : text}”` : '');

/** Input with defaults applied and cues sorted; holds include every reaction span (silence is a valid hold). */
export function normalizeCoverageInput(input) {
  const fps = input.fps || COVERAGE_DEFAULT_FPS;
  const preferences = { ...COVERAGE_PREFERENCE_DEFAULTS, ...(input.preferences || {}) };
  const cues = (input.cues || []).map((cue) => ({ source: 'suggested', ...cue })).sort((a, b) => a.startSec - b.startSec);
  const holds = [
    ...(input.holds || []).map((hold) => ({ ...hold, kind: 'hold' })),
    ...cues.filter((cue) => cue.kind === 'reaction' && cue.endSec > cue.startSec)
      .map((cue) => ({ startSec: cue.startSec, endSec: cue.endSec, reason: 'Held reaction', kind: 'reaction' })),
  ].map((hold) => ({ ...hold, startFrame: toFrame(hold.startSec, fps), endFrame: toFrame(hold.endSec, fps) }));
  return {
    ...input,
    fps,
    preferences,
    cues,
    holds,
    takes: input.takes || [],
    cameras: input.cameras || [],
    cuts: input.cuts || [],
    locks: input.locks || [],
    startFrame: toFrame(input.window.startSec, fps),
    endFrame: toFrame(input.window.endSec, fps),
  };
}

/** Spoken or sung units for pause finding: words where any are timed, else whole lines. */
export function speechUnits(cues) {
  const words = cues.filter((cue) => cue.kind === 'word');
  return (words.length ? words : cues.filter((cue) => cue.kind === 'line')).filter((cue) => cue.endSec > cue.startSec);
}

const insideHold = (frame, holds) => holds.find((hold) => frame > hold.startFrame && frame < hold.endFrame) || null;

function cutCandidates(ctx, a, b) {
  const { fps, cues, preferences } = ctx;
  const out = [];
  if (preferences.keepAuthoredCuts) {
    for (const cut of ctx.cuts) out.push({ frame: toFrame(cut.atSec, fps), rank: RANK.authored, kind: 'authored', source: 'authored', cue: cut });
  }
  for (const cue of cues) {
    if (cue.kind === 'glance' || cue.kind === 'reaction' || cue.kind === 'action') {
      out.push({ frame: toFrame(cue.startSec, fps), rank: RANK[cue.kind], kind: cue.kind, source: cue.source, cue });
    }
  }
  const units = speechUnits(cues);
  for (let i = 1; i < units.length; i += 1) {
    const before = units[i - 1];
    const after = units[i];
    const sungUntil = Math.max(...units.slice(0, i).map((unit) => unit.endSec));
    const gap = after.startSec - sungUntil;
    if (gap + 1e-9 < preferences.minPauseSec) continue;
    out.push({
      frame: toFrame((sungUntil + after.startSec) / 2, fps), rank: RANK.pause, kind: 'pause', gap, before, after,
      source: before.source === 'observed' && after.source === 'observed' ? 'observed' : 'suggested',
    });
  }
  return out.filter((c) => c.frame > a && c.frame < b);
}

function chooseCuts(ctx, a, b) {
  const minF = Math.max(1, toFrame(ctx.preferences.minShotSec, ctx.fps));
  const accepted = [];
  const ordered = cutCandidates(ctx, a, b).sort((x, y) => x.rank - y.rank || x.frame - y.frame);
  for (const c of ordered) {
    const authored = c.kind === 'authored';
    if (!authored && (insideHold(c.frame, ctx.holds) || c.frame - a < minF || b - c.frame < minF)) continue;
    if (accepted.some((d) => d.frame === c.frame || (!(authored && d.kind === 'authored') && Math.abs(d.frame - c.frame) < minF))) continue;
    accepted.push(c);
  }
  return accepted.sort((x, y) => x.frame - y.frame);
}

// A shot over the pacing ceiling is split on musical boundaries (#8977's planShotSplit), never inside a hold.
function pacingCuts(ctx, a, b) {
  const { fps, preferences, cues } = ctx;
  if (!(preferences.maxShotSec > 0) || (b - a) / fps <= preferences.maxShotSec + 1e-6) return [];
  const split = planShotSplit({
    startSec: a / fps,
    endSec: b / fps,
    maxSec: preferences.maxShotSec,
    minPieceSec: Math.min(preferences.minShotSec, preferences.maxShotSec),
    lyricCues: cues.filter((cue) => cue.kind === 'line'),
    phrases: cues.filter((cue) => cue.kind === 'phrase'),
    beats: cues.filter((cue) => cue.kind === 'beat').map((cue) => cue.startSec),
  });
  if (!split.ok) return [];
  const cuts = split.pieces.slice(0, -1).map((piece) => ({ frame: toFrame(piece.endSec, fps), kind: 'pacing', pacing: piece.cut, source: 'suggested' }));
  return cuts.some((cut) => insideHold(cut.frame, ctx.holds) || cut.frame <= a || cut.frame >= b) ? [] : cuts;
}

function cutReason(cut, ctx) {
  const { fps } = ctx;
  const tc = frameTimecode(cut.frame, fps);
  if (cut.kind === 'authored') {
    const line = ctx.cues.find((cue) => cue.kind === 'line' && cue.startSec * fps < cut.frame && cue.endSec * fps > cut.frame);
    const word = ctx.cues.find((cue) => cue.kind === 'word' && cue.startSec * fps < cut.frame && cue.endSec * fps > cut.frame);
    const crossing = line ? ` The line ${quote(line.text)} carries across it on the fixed soundtrack${word ? `, but the cut lands inside the word ${quote(word.text)}` : ', between words'}.` : '';
    return `Authored cut at ${tc} kept.${crossing}`;
  }
  if (cut.kind === 'pause') {
    const turn = cut.after.speaker && cut.after.speaker !== cut.before.speaker ? `, as ${cut.after.speaker} answers` : '';
    return `Cut in the ${cut.gap.toFixed(2)}s pause after ${quote(cut.before.text) || 'the line'}${turn} (${cut.source}).`;
  }
  if (cut.kind === 'glance') return `Cut on the glance${cut.cue.speaker ? ` by ${cut.cue.speaker}` : ''}: ${quote(cut.cue.text) || 'a look'} (${cut.source}).`;
  if (cut.kind === 'reaction') {
    const sec = (cut.cue.endSec - cut.cue.startSec).toFixed(2);
    return `Cut to ${cut.cue.speaker ? `${cut.cue.speaker}'s` : 'the'} reaction and hold it for ${sec}s; silence is a valid hold (${cut.source}).`;
  }
  if (cut.kind === 'action') return `Cut on the action: ${quote(cut.cue.text) || 'a marked action'} (${cut.source}).`;
  if (cut.kind === 'pacing') return `Split to keep shots under ${ctx.preferences.maxShotSec}s, at ${PACING_TEXT[cut.pacing] || PACING_TEXT.even}.`;
  if (cut.kind === 'continuous') return 'One uninterrupted shot across the range: the director asked for a single continuous take.';
  if (cut.kind === 'after-lock') return 'Follows a locked shot.';
  return 'Opens the selected range.';
}

const overlapSec = (cue, s, e) => Math.max(0, Math.min(cue.endSec ?? cue.startSec, e) - Math.max(cue.startSec, s));

// What a segment should show: a held reaction, the dominant speaker, or the subject of a glance it opens on.
function segmentFocus(ctx, startFrame, endFrame, cut) {
  const s = startFrame / ctx.fps;
  const e = endFrame / ctx.fps;
  const reaction = ctx.cues.find((cue) => cue.kind === 'reaction' && overlapSec(cue, s, e) >= (e - s) / 2);
  if (reaction) return { subject: reaction.speaker || null, framing: 'close', role: 'reaction' };
  const talk = new Map();
  for (const unit of speechUnits(ctx.cues)) {
    const seconds = overlapSec(unit, s, e);
    if (seconds > 0) talk.set(unit.speaker || '', (talk.get(unit.speaker || '') || 0) + seconds);
  }
  if (talk.size) {
    const [speaker] = [...talk.entries()].sort((x, y) => y[1] - x[1])[0];
    return { subject: speaker || null, framing: ctx.preferences.speechFraming, role: 'speech' };
  }
  if (cut?.kind === 'glance') return { subject: cut.cue.speaker || null, framing: null, role: 'glance' };
  return { subject: null, framing: null, role: null };
}

/** Whether a take's usable source covers timeline frames [startFrame, endFrame) at its fixed alignment. */
function takeCovers(take, startFrame, endFrame, fps) {
  const sync = toFrame(take.syncSec, fps);
  return sync + toFrame(take.inSec, fps) <= startFrame && sync + toFrame(take.outSec, fps) >= endFrame;
}

/** Whether a take's camera is one of the project's camera choices (an unnamed camera or an empty list allows any). */
const takeCameraAvailable = (take, cameras) => !take.cameraId || !cameras.length || cameras.some((camera) => camera.id === take.cameraId);

/** Whether a catalog move travels the camera (a still or absent move does not). */
export const isDynamic = (move) => Boolean(move) && !getCameraMovement(move)?.still;

/** The end pose a move leaves the frame in: a hold for a still camera, else the move's end framing. */
function coverageEndPose(move) {
  const entry = getCameraMovement(move);
  if (!entry || entry.still) return 'hold';
  return `settles ${entry.endFraming}`;
}

function pickTake(ctx, startFrame, endFrame, focus, previous, dynamicRun) {
  const usable = ctx.takes.filter((take) => takeCameraAvailable(take, ctx.cameras) && takeCovers(take, startFrame, endFrame, ctx.fps));
  let best = null;
  let bestScore = -Infinity;
  for (const take of usable) {
    let score = 0;
    if (focus.subject && (take.subjects || []).includes(focus.subject)) score += 4;
    if (focus.framing && take.framing === focus.framing) score += 2;
    if (previous && take.id === previous.takeId) score -= 3;
    else if (previous && (take.cameraId !== previous.cameraId || take.framing !== previous.framing)) score += 3;
    if (dynamicRun >= ctx.preferences.maxLargeMoves && !isDynamic(take.move)) score += 1;
    if (score > bestScore) { best = take; bestScore = score; }
  }
  return { take: best, available: usable.map((take) => take.id) };
}

/** A segment on `take` (or missing coverage when null) for frames [startFrame, endFrame). Source frames follow the take's fixed sync. */
export function coverageSegment({ startFrame, endFrame, take, fps, extra = {} }) {
  const sync = take ? toFrame(take.syncSec, fps) : null;
  return {
    startFrame,
    endFrame,
    frames: endFrame - startFrame,
    startSec: toSec(startFrame, fps),
    endSec: toSec(endFrame, fps),
    startTc: frameTimecode(startFrame, fps),
    endTc: frameTimecode(endFrame, fps),
    takeId: take?.id ?? null,
    cameraId: take?.cameraId ?? null,
    framing: take?.framing ?? null,
    move: take?.move ?? null,
    endPose: take ? coverageEndPose(take.move) : 'hold',
    sourceInFrame: take ? startFrame - sync : null,
    sourceOutFrame: take ? endFrame - sync : null,
    sourceInTc: take ? frameTimecode(startFrame - sync, fps) : null,
    sourceOutTc: take ? frameTimecode(endFrame - sync, fps) : null,
    coverage: take ? 'available' : 'missing',
    ...extra,
  };
}

function planSpan(ctx, a, b, opening, previousIn) {
  const cuts = ctx.preferences.singleShot ? [] : chooseCuts(ctx, a, b);
  const bounds = [{ frame: a, kind: ctx.preferences.singleShot ? 'continuous' : opening, source: ctx.preferences.singleShot ? 'preference' : 'selection' }, ...cuts];
  // Pacing splits fill in between motivated cuts; they never move one.
  const withPacing = ctx.preferences.singleShot ? bounds : bounds.flatMap((cut, i) => [cut, ...pacingCuts(ctx, cut.frame, bounds[i + 1]?.frame ?? b)]);
  const segments = [];
  let previous = previousIn;
  let dynamicRun = previousIn && isDynamic(previousIn.move) ? 1 : 0;
  for (const [i, cut] of withPacing.entries()) {
    const startFrame = cut.frame;
    const endFrame = withPacing[i + 1]?.frame ?? b;
    const focus = segmentFocus(ctx, startFrame, endFrame, cut);
    const { take, available } = pickTake(ctx, startFrame, endFrame, focus, previous, dynamicRun);
    const reason = cutReason(cut, ctx) + (take ? '' : ` No take covers ${frameTimecode(startFrame, ctx.fps)}–${frameTimecode(endFrame, ctx.fps)}: a new angle needs new media (missing coverage); cropping another take cannot reveal an angle it never saw.`);
    const segment = coverageSegment({
      startFrame, endFrame, take, fps: ctx.fps,
      extra: {
        cue: { kind: cut.kind, atFrame: cut.frame, atTc: frameTimecode(cut.frame, ctx.fps), source: cut.source, text: cut.cue?.text || cut.before?.text || null, ...(cut.pacing ? { pacing: cut.pacing } : {}) },
        focus,
        reason,
        available,
        locked: false,
      },
    });
    if (!take) Object.assign(segment, { framing: focus.framing || 'medium', move: 'locked-off', endPose: 'hold' });
    segments.push(segment);
    dynamicRun = isDynamic(segment.move) ? dynamicRun + 1 : 0;
    previous = segment;
  }
  return segments;
}

/**
 * Plan coverage for `input.window`: `{ version, editor, revision, fps, window, startFrame, endFrame, totalFrames, segments }`.
 * Locked segments are kept verbatim (clipped to the range); every other span is planned fresh.
 */
export function planCoverage(input) {
  const ctx = normalizeCoverageInput(input);
  const { startFrame, endFrame, fps } = ctx;
  const locks = ctx.locks
    .map((lock) => ({ ...lock, startFrame: Math.max(startFrame, lock.startFrame), endFrame: Math.min(endFrame, lock.endFrame) }))
    .filter((lock) => lock.endFrame > lock.startFrame)
    .sort((x, y) => x.startFrame - y.startFrame);
  const segments = [];
  let cursor = startFrame;
  let previous = null;
  for (const lock of locks) {
    if (lock.startFrame < cursor) continue;
    if (lock.startFrame > cursor) segments.push(...planSpan(ctx, cursor, lock.startFrame, segments.length ? 'after-lock' : 'range-start', previous));
    const take = ctx.takes.find((item) => item.id === lock.takeId) || null;
    const kept = coverageSegment({
      startFrame: lock.startFrame, endFrame: lock.endFrame, take, fps,
      extra: {
        cue: lock.cue ?? null, focus: lock.focus ?? null, available: lock.available ?? [], locked: true,
        reason: lock.reason || 'Locked by the director.', ...(lock.exception ? { exception: lock.exception } : {}),
      },
    });
    // A locked take that no longer exists keeps its id so validation names it rather than silently re-casting the shot.
    segments.push(take ? kept : { ...kept, takeId: lock.takeId ?? null, framing: lock.framing ?? null, move: lock.move ?? null, cameraId: lock.cameraId ?? null });
    cursor = lock.endFrame;
    previous = segments[segments.length - 1];
  }
  if (cursor < endFrame) segments.push(...planSpan(ctx, cursor, endFrame, segments.length ? 'after-lock' : 'range-start', previous));
  return {
    version: COVERAGE_PLAN_VERSION,
    editor: ctx.editor,
    revision: ctx.revision,
    fps,
    window: { startSec: ctx.window.startSec, endSec: ctx.window.endSec },
    startFrame,
    endFrame,
    totalFrames: endFrame - startFrame,
    segments: segments.map((segment, index) => ({ ...segment, index })),
    leftOut: ctx.excluded || [],
  };
}
