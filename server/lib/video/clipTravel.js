/**
 * Which way a clip travels across the frame (#25030), measured with ffmpeg and
 * plain JS: no model call and no new dependency.
 *
 * The clip is sampled at CLIP_TRAVEL_FPS as small grayscale frames. Each frame
 * is cut into horizontal bands and each band averaged down its rows to a
 * column profile, which keeps horizontal structure and shrugs off a little
 * vertical bob. Between consecutive samples the horizontal shift whose
 * profiles match best is the picture's motion. Travel is the opposite of that
 * motion (`screenTravel.js`): a camera panning or tracking right streams the
 * picture left. A locked-off shot reads `still`, whatever crosses it.
 *
 * `{ direction, confidence, flipAtSec }`, with `from` and `to` when a clip
 * turns part-way (`mixed`): `flipAtSec` is where the travel changes sign and
 * stays changed. Clips over CLIP_TRAVEL_MAX_SEC are not measured.
 */

import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../ffmpeg.js';

const CLIP_TRAVEL_MAX_SEC = 30;
const CLIP_TRAVEL_FPS = 6;
const CLIP_TRAVEL_SIZE = { width: 160, height: 90 };

const BANDS = 6;
// The largest picture shift between two samples (px of 160): about a frame width a second.
const MAX_SHIFT = 24;
// Below this many px between samples a pair is still (about 1.5 % of the width a second).
const MOVE_PX = 0.4;
// A pair whose best match is barely better than a typical one has nothing to read (a blank or flashing frame).
const MIN_CONTRAST = 0.08;
// A clip moving in fewer of its readable pairs than this is still.
const MOVING_SHARE = 0.4;
// Each side of a turn needs this many pairs (half a second) mostly travelling its way.
const MIN_RUN = 3;
const RUN_AGREEMENT = 0.75;
const MEASURE_TIMEOUT_MS = 60_000;

const round2 = (n) => Math.round(n * 100) / 100;

function bandProfiles(frame, width, height) {
  const rows = Math.floor(height / BANDS);
  const profiles = new Float64Array(BANDS * width);
  for (let band = 0; band < BANDS; band++) {
    let total = 0;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let y = band * rows; y < (band + 1) * rows; y++) sum += frame[y * width + x];
      profiles[band * width + x] = sum / rows;
      total += sum / rows;
    }
    // Zero-mean per band, so a brightness change between samples is not read as motion.
    const mean = total / width;
    for (let x = 0; x < width; x++) profiles[band * width + x] -= mean;
  }
  return profiles;
}

// The picture's shift from `a` to `b` in px (positive: content moved right), or null when unreadable.
function pairShift(a, b, width) {
  const costs = [];
  for (let s = -MAX_SHIFT; s <= MAX_SHIFT; s++) {
    let sum = 0;
    const from = Math.max(0, s);
    const to = Math.min(width, width + s);
    for (let band = 0; band < BANDS; band++) {
      const base = band * width;
      for (let x = from; x < to; x++) sum += Math.abs(b[base + x] - a[base + x - s]);
    }
    costs.push(sum / (BANDS * (to - from)));
  }
  let best = 0;
  for (let i = 1; i < costs.length; i++) if (costs[i] < costs[best]) best = i;
  const typical = [...costs].sort((x, y) => x - y)[Math.floor(costs.length / 2)];
  if (!(typical > 1e-3) || (typical - costs[best]) / typical < MIN_CONTRAST) return null;
  // Sub-pixel: the vertex of the parabola through the best cost and its neighbours.
  let offset = 0;
  if (best > 0 && best < costs.length - 1) {
    const [l, c, r] = [costs[best - 1], costs[best], costs[best + 1]];
    const denom = l - 2 * c + r;
    if (denom > 0) offset = Math.max(-0.5, Math.min(0.5, (l - r) / (2 * denom)));
  }
  return best - MAX_SHIFT + offset;
}

const count = (signs, value, from = 0, to = signs.length) => {
  let n = 0;
  for (let i = from; i < to; i++) if (signs[i] === value) n++;
  return n;
};

// The best split into a run travelling one way and a run travelling the other, or null.
function findTurn(signs) {
  let found = null;
  for (let at = 1; at < signs.length; at++) {
    for (const way of [1, -1]) {
      const before = count(signs, way, 0, at);
      const beforeOther = count(signs, -way, 0, at);
      const after = count(signs, -way, at);
      const afterOther = count(signs, way, at);
      if (before < MIN_RUN || after < MIN_RUN) continue;
      if (before < RUN_AGREEMENT * (before + beforeOther) || after < RUN_AGREEMENT * (after + afterOther)) continue;
      const score = before + after - beforeOther - afterOther;
      if (!found || score > found.score) found = { at, way, score, agree: before + after };
    }
  }
  return found;
}

/**
 * The travel of a run of sampled frames: `frames` are `width`×`height` 8-bit
 * grayscale buffers `1 / fps` s apart. Null when fewer than three pairs are
 * readable.
 */
export function estimateClipTravel(frames, { width = CLIP_TRAVEL_SIZE.width, height = CLIP_TRAVEL_SIZE.height, fps = CLIP_TRAVEL_FPS } = {}) {
  const profiles = frames.map((frame) => bandProfiles(frame, width, height));
  // +1 travels right, -1 left, 0 still, null unreadable; one per consecutive pair.
  const signs = [];
  for (let i = 1; i < profiles.length; i++) {
    const shift = pairShift(profiles[i - 1], profiles[i], width);
    signs.push(shift === null ? null : -shift > MOVE_PX ? 1 : -shift < -MOVE_PX ? -1 : 0);
  }
  const readable = signs.filter((sign) => sign !== null).length;
  if (readable < 3) return null;
  const right = count(signs, 1);
  const left = count(signs, -1);
  const moving = right + left;
  if (moving < MOVING_SHARE * readable) {
    return { direction: 'still', confidence: round2(count(signs, 0) / readable), flipAtSec: null };
  }
  const turn = findTurn(signs);
  if (turn) {
    let lastBefore = turn.at - 1;
    while (signs[lastBefore] !== turn.way) lastBefore--;
    let firstAfter = turn.at;
    while (signs[firstAfter] !== -turn.way) firstAfter++;
    // Pair i spans samples i..i+1: the turn sits between the last pair one way and the first the other.
    const flipAtSec = round2((lastBefore + 1 + firstAfter) / 2 / fps);
    const name = (way) => (way > 0 ? 'right' : 'left');
    return { direction: 'mixed', confidence: round2(turn.agree / moving), flipAtSec, from: name(turn.way), to: name(-turn.way) };
  }
  return { direction: right >= left ? 'right' : 'left', confidence: round2(Math.max(right, left) / moving), flipAtSec: null };
}

/** Measure the clip at `videoPath`, or null when it is too long, unreadable or ffmpeg is missing. */
export async function measureClipTravel(videoPath) {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg || typeof videoPath !== 'string' || !videoPath) return null;
  const duration = await probeVideoDuration(videoPath).catch(() => null);
  if (duration !== null && duration > CLIP_TRAVEL_MAX_SEC + 0.5) return null;
  const { width, height } = CLIP_TRAVEL_SIZE;
  const frameBytes = width * height;
  const maxBytes = (CLIP_TRAVEL_MAX_SEC * CLIP_TRAVEL_FPS + 2) * frameBytes;
  const chunks = [];
  let bytes = 0;
  const run = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-v', 'error', '-t', String(CLIP_TRAVEL_MAX_SEC), '-i', videoPath, '-map', '0:v:0', '-an',
      '-vf', `fps=${CLIP_TRAVEL_FPS},scale=${width}:${height}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'],
    timeoutMs: MEASURE_TIMEOUT_MS,
    label: 'clip travel',
    onStdout: (chunk) => {
      if (bytes >= maxBytes) return;
      chunks.push(chunk);
      bytes += chunk.length;
    },
  });
  if (!run.ok) return null;
  const raw = Buffer.concat(chunks).subarray(0, Math.min(bytes, maxBytes));
  const frames = [];
  for (let at = 0; at + frameBytes <= raw.length; at += frameBytes) frames.push(raw.subarray(at, at + frameBytes));
  return estimateClipTravel(frames, { width, height, fps: CLIP_TRAVEL_FPS });
}
