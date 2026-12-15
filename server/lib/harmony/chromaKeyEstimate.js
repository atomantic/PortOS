/** Estimate a musical key from a weighted pitch-class histogram. */
import { PITCH_CLASS_NAMES } from '../pitchNames.js';

// Krumhansl-Kessler key profiles (major, minor), tonic first.
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const correlate = (a, b) => {
  const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i += 1) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
};

export function keyFromChroma(histogram) {
  if (!histogram.some((v) => v > 0)) return null;
  let best = null;
  for (let tonic = 0; tonic < 12; tonic += 1) {
    const rotated = histogram.map((_, i) => histogram[(i + tonic) % 12]);
    for (const [mode, profile] of [['major', MAJOR], ['minor', MINOR]]) {
      const r = correlate(rotated, profile);
      if (!best || r > best.r) best = { r, key: PITCH_CLASS_NAMES[tonic], mode };
    }
  }
  return best.r >= 0.5 ? { key: best.key, mode: best.mode, confidence: Number(best.r.toFixed(3)) } : null;
}
