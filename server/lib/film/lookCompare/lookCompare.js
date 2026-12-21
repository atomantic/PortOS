/**
 * Compare look (#25118): per-sample color statistics of a take against a target still or take.
 *
 * Pure math over RGB buffers and sample lists; the service reads the media. Units: luma, chroma and
 * clip shares are fractions of full scale (0 to 1), hues and hue shifts are degrees, times are seconds.
 * Every difference is source minus target. A hue is null for a near-neutral frame instead of an
 * invented angle. Samples either side of a detected cut are summarized apart (`segments`) and the
 * whole-window summary says `acrossCut` when it combines them. Measurements are observations only:
 * nothing here applies a correction or touches the shot color match.
 */

import { measureRgbStats } from '../../shotColorMatch.js';

export const LOOK_COMPARE_VERSION = 1;
export const LOOK_SAMPLE_COUNT_DEFAULT = 5;
export const LOOK_SAMPLE_COUNT_MAX = 12;

/** Mean signed cast (|U,V|) below this is a neutral frame: it has no hue. */
export const NEUTRAL_CAST = 0.01;
const CLIP_LOW = 2 / 255;
const CLIP_HIGH = 253 / 255;

export const LOOK_STAT_KEYS = Object.freeze([
  'lumaP5', 'lumaP50', 'lumaP95', 'lumaMean', 'lumaRange', 'chromaU', 'chromaV', 'chroma', 'clipLowShare', 'clipHighShare',
]);
// The stats that make up a sample's overall distance from the target.
const DISTANCE_KEYS = ['lumaP5', 'lumaP50', 'lumaP95', 'chromaU', 'chromaV'];

const round4 = (n) => Math.round(n * 1e4) / 1e4;
const round3 = (n) => Math.round(n * 1e3) / 1e3;

/** Hue angle of a cast in degrees (0 to 360), or null when the cast is too small to have one. */
export function hueOfCast(chromaU, chromaV) {
  if (Math.hypot(chromaU, chromaV) < NEUTRAL_CAST) return null;
  const deg = (Math.atan2(chromaU, chromaV) * 180) / Math.PI;
  return round3(deg < 0 ? deg + 360 : deg);
}

/** Signed shortest turn from `from` to `to` in degrees, or null when either has no hue. */
export function hueShiftOf(from, to) {
  if (from == null || to == null) return null;
  const turn = ((to - from + 540) % 360) - 180;
  return round3(turn);
}

/** Luma percentiles, cast, per-pixel chroma and endpoint clipping of an RGB buffer, or null when it holds no pixels. */
export function measureLookFrame(data, width, height, channels = 3) {
  const base = measureRgbStats(data, width, height, channels);
  if (!base) return null;
  const count = width * height;
  let low = 0;
  let high = 0;
  let chromaSum = 0;
  for (let i = 0; i < count; i += 1) {
    const o = i * channels;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (y <= CLIP_LOW) low += 1;
    if (y >= CLIP_HIGH) high += 1;
    chromaSum += (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
  }
  return {
    lumaP5: round4(base.lumaP5),
    lumaP50: round4(base.lumaP50),
    lumaP95: round4(base.lumaP95),
    lumaMean: round4(base.lumaMean),
    lumaRange: round4(base.lumaP95 - base.lumaP5),
    chromaU: round4(base.chromaU),
    chromaV: round4(base.chromaV),
    chroma: round4(chromaSum / count),
    clipLowShare: round4(low / count),
    clipHighShare: round4(high / count),
    hueDeg: hueOfCast(base.chromaU, base.chromaV),
  };
}

/** Which side of the window's detected cuts a time falls on (0 before the first cut). */
export function segmentOf(atSec, cuts = []) {
  return cuts.filter((cut) => cut <= atSec).length;
}

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

function meanStats(samples) {
  const out = {};
  for (const key of LOOK_STAT_KEYS) out[key] = round4(mean(samples.map((s) => s.stats[key])));
  out.hueDeg = hueOfCast(out.chromaU, out.chromaV);
  return out;
}

function spreadOf(samples) {
  const out = {};
  for (const key of LOOK_STAT_KEYS) {
    const values = samples.map((s) => s.stats[key]);
    out[key] = round4(Math.max(...values) - Math.min(...values));
  }
  return out;
}

/**
 * Mean, per-stat spread (max minus min) and per-cut segments of measured samples
 * (`{ atSec, segment, stats }`), or null for none. A mean hides change inside the window; the
 * spread and the segments keep it.
 */
export function summarizeSamples(samples) {
  const usable = (samples || []).filter((s) => s?.stats);
  if (!usable.length) return null;
  const bySegment = new Map();
  for (const sample of usable) {
    const list = bySegment.get(sample.segment ?? 0) || [];
    list.push(sample);
    bySegment.set(sample.segment ?? 0, list);
  }
  const segments = [...bySegment.entries()].sort(([a], [b]) => a - b).map(([index, list]) => ({
    index,
    startSec: list[0].atSec,
    endSec: list.at(-1).atSec,
    count: list.length,
    mean: meanStats(list),
    spread: spreadOf(list),
  }));
  return {
    count: usable.length,
    mean: meanStats(usable),
    spread: spreadOf(usable),
    acrossCut: segments.length > 1,
    segments,
  };
}

/** Palette shift 0 to 1: how far each source color sits from its nearest target color, weighted by share. */
export function paletteShift(sourcePalette, targetPalette) {
  if (!sourcePalette?.length || !targetPalette?.length) return null;
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const target = targetPalette.map((entry) => rgb(entry.hex));
  const total = sourcePalette.reduce((sum, entry) => sum + entry.share, 0) || 1;
  let sum = 0;
  for (const entry of sourcePalette) {
    const [r, g, b] = rgb(entry.hex);
    const nearest = Math.min(...target.map(([tr, tg, tb]) => Math.hypot(r - tr, g - tg, b - tb)));
    sum += (entry.share / total) * (nearest / Math.hypot(255, 255, 255));
  }
  return round4(sum);
}

/** One sample's stats minus the target's, with the hue turn, palette shift and the combined distance. */
export function differenceFrom(stats, targetStats, { palette = null, targetPalette = null } = {}) {
  const delta = {};
  for (const key of LOOK_STAT_KEYS) delta[key] = round4(stats[key] - targetStats[key]);
  delta.hueShiftDeg = hueShiftOf(targetStats.hueDeg, stats.hueDeg);
  delta.paletteShift = paletteShift(palette, targetPalette);
  delta.distance = round4(Math.hypot(...DISTANCE_KEYS.map((key) => delta[key])));
  return delta;
}

/** Timestamped differences of each sample from the target mean, plus start, mean, and the largest. */
export function compareToTarget(samples, targetSummary, targetPalette = null) {
  const measured = (samples || []).filter((s) => s?.stats);
  if (!measured.length || !targetSummary) return null;
  const perSample = measured.map((sample) => ({
    atSec: sample.atSec,
    segment: sample.segment ?? 0,
    ...differenceFrom(sample.stats, targetSummary.mean, { palette: sample.palette, targetPalette }),
  }));
  const summary = summarizeSamples(measured);
  const largest = perSample.reduce((best, entry) => (entry.distance > best.distance ? entry : best), perSample[0]);
  return {
    samples: perSample,
    start: perSample[0],
    mean: differenceFrom(summary.mean, targetSummary.mean),
    largest: { atSec: largest.atSec, distance: largest.distance },
  };
}

const pts = (n) => `${Math.abs(n * 100).toFixed(1)} pts`;

/**
 * Plain observations with an optional check to make, from `compareToTarget` output and the
 * source summary. They describe; they never apply a correction, and a change across a detected
 * cut or a fade is named so an intentional lighting change is not read as an error.
 */
export function lookObservations(comparison, summary, samples) {
  if (!comparison || !summary) return [];
  const out = [];
  const { start, mean: avg } = comparison;
  const shadowSample = comparison.samples.reduce((a, b) => (Math.abs(b.lumaP5) > Math.abs(a.lumaP5) ? b : a));
  if (shadowSample.lumaP5 > 0.04) {
    out.push({ code: 'lifted-shadows', atSec: shadowSample.atSec, text: `Shadows sit ${pts(shadowSample.lumaP5)} above the target.`, check: 'Check for haze or lifted blacks.' });
  } else if (shadowSample.lumaP5 < -0.04) {
    out.push({ code: 'crushed-shadows', atSec: shadowSample.atSec, text: `Shadows sit ${pts(shadowSample.lumaP5)} below the target.`, check: 'Check for crushed blacks.' });
  }
  const clipped = (samples || []).filter((s) => s?.stats).reduce((a, b) => (b.stats.clipHighShare > (a?.stats.clipHighShare ?? -1) ? b : a), null);
  const clipDelta = comparison.samples.find((s) => s.atSec === clipped?.atSec)?.clipHighShare ?? 0;
  if (clipped && clipped.stats.clipHighShare > 0.02 && clipDelta > 0.01) {
    out.push({ code: 'clipped-highlights', atSec: clipped.atSec, text: `${(clipped.stats.clipHighShare * 100).toFixed(1)}% of the frame is at full white.`, check: 'Check for a clipped window or blown highlight.' });
  }
  if (Math.abs(avg.lumaP50) > 0.06) {
    out.push({ code: avg.lumaP50 > 0 ? 'brighter' : 'darker', atSec: null, text: `Midtones are ${pts(avg.lumaP50)} ${avg.lumaP50 > 0 ? 'brighter' : 'darker'} than the target.`, check: 'Check exposure.' });
  }
  if (Math.abs(avg.lumaRange) > 0.1) {
    out.push({ code: avg.lumaRange > 0 ? 'wider-range' : 'narrower-range', atSec: null, text: `Exposure range is ${pts(avg.lumaRange)} ${avg.lumaRange > 0 ? 'wider' : 'narrower'} than the target.`, check: 'Check contrast.' });
  }
  if (Math.hypot(avg.chromaU, avg.chromaV) > 0.02 && avg.hueShiftDeg != null) {
    out.push({ code: 'color-cast', atSec: null, text: `The color cast turns ${Math.abs(avg.hueShiftDeg).toFixed(0)} degrees ${avg.hueShiftDeg >= 0 ? 'clockwise' : 'counter-clockwise'} on the hue wheel from the target.`, check: 'Check white balance.' });
  }
  if (Math.abs(avg.chroma) > 0.03) {
    out.push({ code: avg.chroma > 0 ? 'more-saturated' : 'less-saturated', atSec: null, text: `Color is ${pts(avg.chroma)} ${avg.chroma > 0 ? 'more' : 'less'} saturated than the target.`, check: 'Check saturation.' });
  }
  const driftSegment = summary.segments.reduce((a, b) => (b.spread.lumaMean > a.spread.lumaMean ? b : a), summary.segments[0]);
  if (driftSegment.spread.lumaMean > 0.1) {
    out.push({ code: 'drift', atSec: driftSegment.startSec, text: `Brightness moves ${pts(driftSegment.spread.lumaMean)} inside one shot of the window.`, check: 'A fade or a deliberate lighting change is expected; otherwise check the take.' });
  }
  if (summary.acrossCut) {
    out.push({ code: 'across-cut', atSec: null, text: `The window crosses ${summary.segments.length - 1} detected cut(s); each part is summarized separately.`, check: null });
  }
  if (start.distance > 0.08 && comparison.largest.distance < start.distance + 1e-9 && comparison.samples.length > 1) {
    out.push({ code: 'starts-far', atSec: start.atSec, text: 'The take starts furthest from the target.', check: 'Check the first frames, or trim them.' });
  }
  return out;
}
