/**
 * Motion glitch detection: find a briefly repeated frame, or one or two stray frames, in a run of small luma frames.
 *
 * `createFrameComparer` takes the frames one at a time and keeps only the last three, turning each into
 * a few differences from the frames before it. `findMotionGlitches` reads those numbers with the
 * frames' presentation times. A repeat is a near-still step inside movement with a jump beside it that
 * makes up the lost time; an insert is a large change that returns to the earlier picture within two
 * frames, or a flash when the inserted picture only brightens or darkens. Longer stills (deliberate
 * holds, animation on twos or threes), single cuts, fades and black are not flagged. Every result is
 * a candidate for a person to look at: a flash, stutter or timing effect can be deliberate. Pure.
 */

import { median } from '../borderKey.js';
import { round3 } from '../primitives/roundNumber.js';

/** Area-averaged this small, codec noise and film grain fall under a level and fast motion stays measurable. */
export const MOTION_FRAME = Object.freeze({ width: 64, height: 36 });
// Frames of movement read on each side of a candidate.
const MOTION_CONTEXT_FRAMES = 6;

// Differences are in luma levels (0-255). `active` is the mean of the most-changed tenth of the
// picture, so a moving hand in a still room counts as movement; `change` is the whole-frame mean.
const ACTIVE_SHARE = 0.1;
const MIN_MOVING = 4;
const STILL_LEVEL = 1;
const STILL_SHARE = 0.15;
// A longer still is a freeze or a hold, which `freezedetect` measures from 0.1 s.
const MAX_REPEAT_SEC = 0.1;
// Timestamps are fractions of a second in floating point.
const TIME_EPS = 0.001;
// Each side of a repeat needs this many steps of steady movement before another still one.
const ISOLATED_STEPS = 3;
// The step that makes up for the repeat, against the movement around it (twice it for one frame, less
// once the picture has moved past its own detail). Far beyond that it is a cut.
const JUMP_MIN = 1.25;
const JUMP_MAX = 4;
const MAX_INSERT_FRAMES = 2;
const MIN_INSERT_CHANGE = 6;
const RETURN_SHARE = 0.5;
// During fast movement the returning picture has moved on by a few steps; allow that much, up to this share.
const MOVING_RETURN_SHARE = 0.75;
const INSERT_OVER_MOTION = 2.5;
// The share of the change going one way (all brighter, or all darker) that makes it a flash or a fade.
const ONE_WAY_SHARE = 0.9;
const RECURS_AT_LEAST = 3;
// A strobe can recur thousands of times; the count says so, and these are enough to find it.
const MAX_LISTED_TIMES = 20;

/** Differences between two frames: the whole-frame mean, the most-changed tenth's mean, and the signed mean. */
function compareFrames(from, to, histogram) {
  histogram.fill(0);
  let sum = 0;
  let signed = 0;
  for (let i = 0; i < to.length; i++) {
    const delta = to[i] - from[i];
    const size = delta < 0 ? -delta : delta;
    histogram[size]++;
    sum += size;
    signed += delta;
  }
  const wanted = Math.max(1, Math.round(to.length * ACTIVE_SHARE));
  let left = wanted;
  let active = 0;
  for (let level = 255; level > 0 && left > 0; level--) {
    const take = Math.min(left, histogram[level]);
    active += take * level;
    left -= take;
  }
  return { change: sum / to.length, active: active / wanted, signed: signed / to.length };
}

/**
 * Feed frames in order with `push(frame)` (each a luma buffer this module may keep). `samples[i]`
 * holds frame i's difference from frame i-1 (`change`, `active`, `signed`) and `back[n]`, its mean
 * difference from frame i-n for n of 2 and 3; a value is null where the earlier frame does not exist.
 */
export function createFrameComparer() {
  const recent = [];
  const samples = [];
  const histogram = new Uint32Array(256);
  return {
    samples,
    push(frame) {
      const at = (lag) => recent[recent.length - lag];
      const mean = (lag) => (at(lag) ? compareFrames(at(lag), frame, histogram).change : null);
      const step = at(1) ? compareFrames(at(1), frame, histogram) : { change: null, active: null, signed: null };
      samples.push({ ...step, back: { 2: mean(2), 3: mean(3) } });
      recent.push(frame);
      if (recent.length > MAX_INSERT_FRAMES + 1) recent.shift();
    },
  };
}

const oneWay = (sample) => sample.change > 0 && Math.abs(sample.signed) / sample.change >= ONE_WAY_SHARE;

/** Steps `from`..`to` (inclusive) that exist; frame 0 has none. */
const stepsIn = (samples, from, to) => samples.slice(Math.max(1, from), Math.max(1, to + 1));
const medianOf = (steps, key) => (steps.length ? median(steps.map((step) => step[key])) : 0);

/** The repeat whose first still step is `i`, or null. `isCut(n)` says whether the edit cuts at frame n. */
function repeatAt(samples, times, i, isCut) {
  const before = stepsIn(samples, i - MOTION_CONTEXT_FRAMES, i - 1);
  const moving = medianOf(before, 'active');
  if (moving < MIN_MOVING) return null;
  const still = (step) => step.active <= Math.max(STILL_LEVEL, STILL_SHARE * moving);
  if (!still(samples[i])) return null;
  let next = i + 1;
  while (next < samples.length && still(samples[next])) next++;
  // `next` is the first frame that moves again; the still frames run i..next-1.
  if (next >= samples.length || times[next] - times[i] > MAX_REPEAT_SEC + TIME_EPS) return null;
  const after = stepsIn(samples, next, next + MOTION_CONTEXT_FRAMES - 1);
  if (medianOf(after, 'active') < MIN_MOVING) return null;
  const near = [...before.slice(-ISOLATED_STEPS), ...after.slice(0, ISOLATED_STEPS)];
  if (near.length < 2 * ISOLATED_STEPS || near.some(still)) return null;
  // A fade over a still picture steps down in uneven levels; that is not movement.
  if (near.filter(oneWay).length > near.length / 2) return null;
  const around = medianOf([...before, ...after], 'change');
  const jumpAt = [next, i - 1].find((step) => !isCut(step)
    && samples[step].change >= JUMP_MIN * around && samples[step].change <= JUMP_MAX * (next - i) * around);
  if (jumpAt === undefined) return null;
  return {
    kind: 'repeat', first: i, next, from: Math.min(jumpAt, i) - 1,
    measured: { repeatChange: samples[i].change, motionChange: around, jumpChange: samples[jumpAt].change },
  };
}

/** The stray picture that appears at frame `i` and is gone within two frames, or null. */
function insertAt(samples, i) {
  for (let length = 1; length <= MAX_INSERT_FRAMES && i + length < samples.length; length++) {
    const next = i + length;
    const edge = Math.min(samples[i].change, samples[next].change);
    if (edge < MIN_INSERT_CHANGE) continue;
    const returned = samples[next].back[length + 1];
    const motion = medianOf([...stepsIn(samples, i - MOTION_CONTEXT_FRAMES, i - 1), ...stepsIn(samples, next + 1, next + MOTION_CONTEXT_FRAMES)], 'change');
    const moved = edge >= INSERT_OVER_MOTION * motion ? Math.min(MOVING_RETURN_SHARE * edge, JUMP_MIN * (length + 1) * motion) : 0;
    if (returned > Math.max(RETURN_SHARE * edge, moved)) continue;
    const flash = oneWay(samples[i]) && oneWay(samples[next]);
    return {
      kind: flash ? 'flash' : 'insert', first: i, next, from: i - 1, ...(flash ? { brighter: samples[i].signed > 0 } : {}),
      measured: { insertChange: edge, returnChange: returned, motionChange: motion },
    };
  }
  return null;
}

/** The usual time between frames, or 0 for fewer than two. */
export const medianFrameSec = (times) => (times.length > 1 ? median(times.slice(1).map((time, i) => time - times[i])) : 0);

/** What must match for findings to be one recurring defect: its kind, length in frames and flash direction. */
const sameDefect = ({ kind, brighter, frames }) => `${kind} ${brighter} ${frames.filter((frame) => frame.role === 'during').length}`;

/**
 * Fold three or more findings of the same defect at an even spacing into the first, with its count and first
 * times. A group never crosses one of the edit's cuts: each shot's rhythm is judged on its own.
 */
export function groupRecurringGlitches(findings, frameSec, cutsSec = []) {
  const shotOf = (finding) => cutsSec.filter((cut) => cut <= finding.startSec + frameSec / 2).length;
  const grouped = [];
  for (const defect of new Set(findings.map(sameDefect))) {
    const list = findings.filter((finding) => sameDefect(finding) === defect);
    for (let i = 0; i < list.length;) {
      const spacing = i + 1 < list.length ? list[i + 1].startSec - list[i].startSec : 0;
      const shot = shotOf(list[i]);
      let end = i + 1;
      while (end < list.length && shotOf(list[end]) === shot && Math.abs(list[end].startSec - list[end - 1].startSec - spacing) <= 1.5 * frameSec) end++;
      if (end - i >= RECURS_AT_LEAST) {
        const times = list.slice(i, end).map((finding) => finding.startSec);
        grouped.push({ ...list[i], recurs: { count: times.length, times: times.slice(0, MAX_LISTED_TIMES), everySec: round3((times.at(-1) - times[0]) / (times.length - 1)), endSec: list[end - 1].endSec } });
        i = end;
      } else {
        grouped.push(list[i]);
        i++;
      }
    }
  }
  return grouped.sort((a, b) => a.startSec - b.startSec);
}

/**
 * The glitches in one continuous run of frames: `samples` from `createFrameComparer`, `times` each
 * frame's presentation time and `cutsSec` the edit's own cuts, so the last frame of a shot repeated
 * into its cut is not read as a repeat with a jump. Each is `{ kind, startSec, endSec, frames, measured }`: `startSec` is
 * the first repeated or stray frame, `endSec` the frame after the last one, and `frames` the
 * `{ role, atSec }` of the frames before, during and after it.
 */
export function findMotionGlitches(samples, times, { cutsSec = [] } = {}) {
  const frameSec = medianFrameSec(times);
  const cutFrames = new Set(cutsSec.map((cut) => times.findIndex((time) => time >= cut - frameSec / 2)).filter((n) => n >= 0));
  const findings = [];
  for (let i = 1; i < samples.length;) {
    const found = repeatAt(samples, times, i, (n) => cutFrames.has(n)) ?? insertAt(samples, i);
    if (!found) { i++; continue; }
    const { first, next, from, measured, ...rest } = found;
    const frames = [];
    for (let n = Math.max(0, from); n <= next; n++) frames.push({ role: n < first ? 'before' : n < next ? 'during' : 'after', atSec: round3(times[n]) });
    findings.push({
      ...rest, startSec: round3(times[first]), endSec: round3(times[next]), frames,
      measured: Object.fromEntries(Object.entries(measured).map(([key, value]) => [key, Math.round(value * 10) / 10])),
    });
    i = next + 1;
  }
  return findings;
}
