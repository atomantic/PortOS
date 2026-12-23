/**
 * Validate a Plan coverage list (#25122) against its input: impossible timings as errors, creative concerns as warnings.
 *
 * Errors are what no edit can play: a stale revision, gaps, overlaps, a frame count that differs from
 * the range, source frames outside a take's trimmed media or off its fixed sync, an unknown take, an
 * unavailable camera, a cut inside a protected hold, or a move the footage was not shot with. Warnings
 * are choices a director may keep on purpose: missing coverage (needs new media), a small face during
 * speech, a cut mid-word, a crop presented as a reframe, repeated dynamic moves, a jump cut or a very
 * short shot. A segment's `exception: { codes, note }` moves its matching warnings to `exceptions`
 * with the director's note; errors cannot be excepted.
 *
 * Also the local, pure edits the editors make before re-validating (adjust a cut, recast a segment,
 * lock it, record an exception) and the CSV / JSON exports, so both UIs and the API agree frame for frame.
 */
import { getCameraMovement } from '../cameraMovements.js';
import {
  COVERAGE_PLAN_VERSION, coverageSegment, frameTimecode, isDynamic, normalizeCoverageInput, speechUnits, toFrame,
} from './coveragePlan.js';

const WIDE_FRAMINGS = new Set(['extreme-wide', 'wide', 'full', 'group']);
const CLOSE_FRAMINGS = new Set(['medium-close', 'close', 'extreme-close']);

function nearestWordGap(units, frame, fps) {
  let best = null;
  for (let i = 1; i < units.length; i += 1) {
    const gap = toFrame((units[i - 1].endSec + units[i].startSec) / 2, fps);
    if (units[i].startSec > units[i - 1].endSec && (best == null || Math.abs(gap - frame) < Math.abs(best - frame))) best = gap;
  }
  return best;
}

/** `{ ok, errors, warnings, exceptions, totalFrames, expectedFrames }` for `plan` against `input`. */
export function checkCoveragePlan(input, plan) {
  const ctx = normalizeCoverageInput(input);
  const { fps } = ctx;
  const tc = (frame) => frameTimecode(frame, fps);
  const errors = [];
  const raw = [];
  const error = (code, message, segmentIndex) => errors.push({ code, message, ...(segmentIndex != null ? { segmentIndex } : {}) });
  const warn = (code, message, segmentIndex) => raw.push({ code, message, ...(segmentIndex != null ? { segmentIndex } : {}) });

  if (plan.revision !== ctx.revision) {
    error('STALE_REVISION', `The ${ctx.editor === 'film' ? 'script' : 'project'} changed since this plan was made. Recalculate before exporting or applying it.`);
  }
  if (plan.fps !== fps) error('FPS_MISMATCH', `The plan counts ${plan.fps} fps but the timeline runs at ${fps} fps.`);

  const segments = [...(plan.segments || [])].sort((a, b) => a.startFrame - b.startFrame);
  const expectedFrames = ctx.endFrame - ctx.startFrame;
  let totalFrames = 0;
  let cursor = ctx.startFrame;
  for (const seg of segments) {
    const i = seg.index;
    if (seg.endFrame <= seg.startFrame) error('EMPTY_SEGMENT', `Segment ${i + 1} has no frames.`, i);
    if (seg.startFrame > cursor) error('GAP', `Nothing plays from ${tc(cursor)} to ${tc(seg.startFrame)} (${seg.startFrame - cursor} frames).`, i);
    if (seg.startFrame < cursor) error('OVERLAP', `Segment ${i + 1} overlaps the previous one by ${cursor - seg.startFrame} frames.`, i);
    totalFrames += Math.max(0, seg.endFrame - seg.startFrame);
    cursor = Math.max(cursor, seg.endFrame);
  }
  if (cursor < ctx.endFrame) error('GAP', `Nothing plays from ${tc(cursor)} to the end of the range at ${tc(ctx.endFrame)}.`);
  if (totalFrames !== expectedFrames) {
    error('DURATION_MISMATCH', `The plan runs ${totalFrames} frames; the range is ${expectedFrames} frames. Soundtrack and performance timing are fixed, so the total must match.`);
  }

  const takes = new Map(ctx.takes.map((take) => [take.id, take]));
  const units = speechUnits(ctx.cues);
  const words = ctx.cues.filter((cue) => cue.kind === 'word');
  const speechFraming = ctx.preferences.speechFraming;
  let dynamicRun = 0;
  for (const [n, seg] of segments.entries()) {
    const i = seg.index;
    const take = seg.takeId ? takes.get(seg.takeId) : null;
    if (seg.takeId && !take) error('TAKE_UNKNOWN', `Segment ${i + 1} uses take “${seg.takeId}”, which is no longer available.`, i);
    if (seg.move && !getCameraMovement(seg.move)) error('MOVE_INCOMPATIBLE', `Segment ${i + 1} names an unknown camera move “${seg.move}”.`, i);
    const camera = seg.cameraId ?? take?.cameraId;
    if (camera && ctx.cameras.length && !ctx.cameras.some((item) => item.id === camera)) {
      error('CAMERA_UNAVAILABLE', `Segment ${i + 1} uses camera “${camera}”, which is not one of this project's cameras.`, i);
    } else if (take && seg.cameraId && take.cameraId && seg.cameraId !== take.cameraId) {
      error('CAMERA_UNAVAILABLE', `Take “${take.label || take.id}” was shot on camera “${take.cameraId}”, not “${seg.cameraId}”.`, i);
    }
    if (take) {
      const sync = toFrame(take.syncSec, fps);
      if (seg.sourceInFrame !== seg.startFrame - sync || seg.sourceOutFrame !== seg.endFrame - sync) {
        error('SYNC_BROKEN', `Segment ${i + 1} plays take “${take.label || take.id}” off its fixed alignment: source ${tc(seg.startFrame - sync)} belongs at ${tc(seg.startFrame)}.`, i);
      }
      const usableIn = toFrame(take.inSec, fps);
      const usableOut = toFrame(take.outSec, fps);
      if (seg.startFrame - sync < usableIn || seg.endFrame - sync > usableOut) {
        error('OUT_OF_BOUNDS', `Segment ${i + 1} needs source ${tc(seg.startFrame - sync)}–${tc(seg.endFrame - sync)}, but take “${take.label || take.id}” only has ${tc(usableIn)}–${tc(usableOut)} after trims.`, i);
      }
      if (seg.move && take.move && seg.move !== take.move) error('MOVE_INCOMPATIBLE', `Take “${take.label || take.id}” was shot with ${take.move}; recorded footage cannot be given a ${seg.move}.`, i);
      if (seg.framing && take.framing && seg.framing !== take.framing) {
        warn('REFRAMED_TAKE', `Playing take “${take.label || take.id}” as ${seg.framing} instead of ${take.framing} is a crop: it enlarges the same angle and cannot reveal a new one.`, i);
      }
    } else if (!seg.takeId) {
      warn('MISSING_COVERAGE', `No take covers ${tc(seg.startFrame)}–${tc(seg.endFrame)}: this angle needs new media.`, i);
    }
    if (n > 0) {
      const hold = ctx.holds.find((item) => seg.startFrame > item.startFrame && seg.startFrame < item.endFrame);
      if (hold) error('HOLD_BROKEN', `The cut at ${tc(seg.startFrame)} breaks the protected hold ${tc(hold.startFrame)}–${tc(hold.endFrame)}${hold.reason ? ` (${hold.reason})` : ''}.`, i);
      const word = words.find((cue) => seg.startFrame > toFrame(cue.startSec, fps) && seg.startFrame < toFrame(cue.endSec, fps));
      if (word) {
        const gap = nearestWordGap(units, seg.startFrame, fps);
        warn('CUT_MID_WORD', `The camera changes at ${tc(seg.startFrame)}, inside the word “${word.text || ''}”.${gap != null ? ` The nearest word gap is at ${tc(gap)}.` : ''}`, i);
      }
      const prev = segments[n - 1];
      if (seg.cameraId && seg.framing && prev.cameraId === seg.cameraId && prev.framing === seg.framing && !(prev.takeId === seg.takeId && prev.sourceOutFrame === seg.sourceInFrame)) {
        warn('JUMP_CUT', `Segment ${i + 1} cuts to the same camera and framing as the shot before it.`, i);
      }
    }
    const s = seg.startFrame / fps;
    const e = seg.endFrame / fps;
    if (CLOSE_FRAMINGS.has(speechFraming) && WIDE_FRAMINGS.has(seg.framing) && units.some((unit) => Math.min(unit.endSec, e) > Math.max(unit.startSec, s))) {
      warn('SMALL_FACE', `Segment ${i + 1} is ${seg.framing} during speech; the face will be small (guidance: ${speechFraming}).`, i);
    }
    dynamicRun = isDynamic(seg.move) ? dynamicRun + 1 : 0;
    if (dynamicRun > ctx.preferences.maxLargeMoves) warn('REPEATED_DYNAMIC_MOVES', `Segment ${i + 1} is the ${dynamicRun}th moving shot in a row (guidance: at most ${ctx.preferences.maxLargeMoves}).`, i);
    if (seg.endFrame - seg.startFrame < toFrame(ctx.preferences.minShotSec, fps)) {
      warn('SHORT_SHOT', `Segment ${i + 1} lasts ${seg.endFrame - seg.startFrame} frames, under the ${ctx.preferences.minShotSec}s guidance.`, i);
    }
  }

  const byIndex = new Map(segments.map((seg) => [seg.index, seg]));
  const warnings = [];
  const exceptions = [];
  for (const item of raw) {
    const exception = byIndex.get(item.segmentIndex)?.exception;
    if (exception && (exception.codes || []).includes(item.code)) exceptions.push({ ...item, note: exception.note || '' });
    else warnings.push(item);
  }
  return { ok: errors.length === 0, errors, warnings, exceptions, totalFrames, expectedFrames };
}

// Recompute a segment's frames and source on its (fixed-sync) take, keeping its cue, reason and choices.
function reseat(segment, take, startFrame, endFrame, fps) {
  const base = coverageSegment({ startFrame, endFrame, take, fps });
  if (!take) return { ...segment, ...base, takeId: null, coverage: 'missing', framing: segment.framing, move: segment.move, cameraId: segment.cameraId, endPose: segment.endPose };
  return { ...segment, ...base };
}

const withSegments = (plan, segments) => ({ ...plan, segments: segments.map((segment, index) => ({ ...segment, index })) });

/** Move the cut at the start of segment `index` by `deltaFrames`; both sides keep at least one frame and locked segments stay put. */
export function moveCoverageCut(plan, input, index, deltaFrames) {
  const { fps, takes } = normalizeCoverageInput(input);
  const before = plan.segments[index - 1];
  const after = plan.segments[index];
  if (!before || !after || before.locked || after.locked) return plan;
  const at = Math.min(after.endFrame - 1, Math.max(before.startFrame + 1, after.startFrame + deltaFrames));
  const find = (id) => takes.find((take) => take.id === id) || null;
  const segments = [...plan.segments];
  segments[index - 1] = { ...reseat(before, find(before.takeId), before.startFrame, at, fps), manual: true };
  segments[index] = { ...reseat(after, find(after.takeId), at, after.endFrame, fps), manual: true };
  return withSegments(plan, segments);
}

/** Recast segment `index` on take `takeId` (null proposes missing coverage), keeping its frames. */
export function setCoverageTake(plan, input, index, takeId) {
  const { fps, takes } = normalizeCoverageInput(input);
  const segment = plan.segments[index];
  if (!segment || segment.locked) return plan;
  const take = takes.find((item) => item.id === takeId) || null;
  const segments = [...plan.segments];
  segments[index] = { ...reseat(segment, take, segment.startFrame, segment.endFrame, fps), manual: true };
  return withSegments(plan, segments);
}

/** Lock or unlock segment `index` so Recalculate keeps it verbatim. */
export const setCoverageLock = (plan, index, locked) => withSegments(plan, plan.segments.map((segment, i) => (i === index ? { ...segment, locked } : segment)));

/** Record (or clear, with no codes) an intentional exception on segment `index`. */
export const setCoverageException = (plan, index, codes, note = '') => withSegments(plan, plan.segments.map((segment, i) => {
  if (i !== index) return segment;
  const rest = Object.fromEntries(Object.entries(segment).filter(([key]) => key !== 'exception'));
  return codes?.length ? { ...rest, exception: { codes: [...codes], note } } : rest;
}));

/** The locked segments of a plan, as `locks` for the next preview. */
export const coveragePlanLocks = (plan) => plan.segments.filter((segment) => segment.locked);

const CSV_COLUMNS = ['#', 'Record in', 'Record out', 'Frames', 'Source in', 'Source out', 'Take', 'Camera', 'Framing', 'Move', 'End pose', 'Cue', 'Cue at', 'Cue source', 'Coverage', 'Locked', 'Reason', 'Warnings'];
const csvCell = (value) => {
  const text = value == null ? '' : String(value);
  // A leading formula character is neutralized so a spreadsheet never evaluates exported text.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The plan as CSV, one row per segment with its warnings and exceptions inline. */
export function coveragePlanCsv(plan, check = null) {
  const notes = new Map();
  for (const item of [...(check?.errors || []), ...(check?.warnings || [])]) {
    if (item.segmentIndex != null) notes.set(item.segmentIndex, [...(notes.get(item.segmentIndex) || []), item.code]);
  }
  for (const item of check?.exceptions || []) notes.set(item.segmentIndex, [...(notes.get(item.segmentIndex) || []), `${item.code} (intended: ${item.note})`]);
  const rows = plan.segments.map((seg) => [
    seg.index + 1, seg.startTc, seg.endTc, seg.frames, seg.sourceInTc, seg.sourceOutTc, seg.takeId, seg.cameraId, seg.framing, seg.move, seg.endPose,
    seg.cue?.kind, seg.cue?.atTc, seg.cue?.source, seg.coverage, seg.locked ? 'yes' : '', seg.reason, (notes.get(seg.index) || []).join('; '),
  ]);
  return [CSV_COLUMNS, ...rows].map((row) => row.map(csvCell).join(',')).join('\n');
}

/** The plan as a JSON document for handoff: the plan, its check, and the revision it was checked against. */
export const coveragePlanDocument = (plan, check) => ({
  kind: 'portos.coverage-plan', version: COVERAGE_PLAN_VERSION, editor: plan.editor, revision: plan.revision, fps: plan.fps,
  window: plan.window, totalFrames: plan.totalFrames, segments: plan.segments, leftOut: plan.leftOut || [], check,
});
