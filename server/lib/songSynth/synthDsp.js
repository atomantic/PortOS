/** Numeric helpers, automation interpolation and state-variable filters shared by Synth voices and mixing. */

export const TWO_PI = Math.PI * 2;
export const clamp = (value, min, max) => (value < min ? min : value > max ? max : value);
/** Per-sample factor that falls 60 dB in `seconds`. */
export const decayCoef = (seconds, sampleRate) => Math.exp(-6.9078 / (Math.max(0.0005, seconds) * sampleRate));

export function automationValue(lane, time, fallback) {
  if (!lane || time < lane.from || time > lane.to) return fallback;
  const x = lane.repeat ? (time - lane.from) % lane.repeat : time - lane.from;
  const pts = lane.points;
  let lo = 0;
  let hi = pts.length - 1;
  if (x <= pts[0][0]) return pts[0][1];
  if (x >= pts[hi][0]) return pts[hi][1];
  while (hi - lo > 1) {
    const mid = (hi + lo) >> 1;
    if (pts[mid][0] <= x) lo = mid;
    else hi = mid;
  }
  const [start, a, tension = 0.5] = pts[lo];
  const [end, b] = pts[hi];
  let t = (x - start) / (end - start);
  if (lane.shape === 'step') return a;
  if (lane.shape === 'exp') return a * (b / a) ** t;
  if (lane.shape === 'bezier') t = 2 * t * (1 - t) * tension + t * t;
  return a + (b - a) * t;
}

// A state-variable filter (Simper's trapezoidal form): stable when swept fast.
export const makeSvf = () => ({ ic1: 0, ic2: 0, a1: 0, a2: 0, a3: 0, k: 1 });
export const tuneSvf = (svf, cutoff, q, sampleRate) => {
  const g = Math.tan(Math.PI * clamp(cutoff, 16, sampleRate * 0.45) / sampleRate);
  svf.k = 1 / Math.max(0.3, q);
  svf.a1 = 1 / (1 + g * (g + svf.k));
  svf.a2 = g * svf.a1;
  svf.a3 = g * svf.a2;
};
// Returns the lowpass output; `svf.band` and `svf.high` hold the others.
export const runSvf = (svf, x) => {
  const v3 = x - svf.ic2;
  const v1 = svf.a1 * svf.ic1 + svf.a2 * v3;
  const v2 = svf.ic2 + svf.a2 * svf.ic1 + svf.a3 * v3;
  svf.ic1 = 2 * v1 - svf.ic1;
  svf.ic2 = 2 * v2 - svf.ic2;
  svf.band = v1;
  svf.high = x - svf.k * v1 - v2;
  return v2;
};

// The pitch transient is independent of the amplitude envelope and previous note.
export function scoopRatio(p, seconds) {
  const left = Math.max(0, 1 - seconds / (p.scooptime ?? 0.16));
  return 2 ** (p.scoop * left * left / 12);
}
