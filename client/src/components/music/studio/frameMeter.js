/**
 * Turns the meter reports of a sandboxed player frame into what the studio
 * deck reads: an analyser-shaped spectrum source, a clock, and a looping lane
 * of the output's waveform that fills in as the code plays.
 *
 * The frame's audio graph lives in another origin, so the page never touches
 * it. Each report (`{ bins, lo, hi, time, sampleRate }`) comes from generated
 * code's sandbox and is checked before use.
 */

const BIN_COUNT = 1024;
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const clampSample = (value) => Math.min(1, Math.max(-1, value));

export function createFrameMeter({ buckets = 800, now = () => performance.now() } = {}) {
  const peaks = new Float32Array(buckets * 2);
  const bins = new Uint8Array(BIN_COUNT);
  let seconds = 30;
  let origin = null;
  let last = 0;
  let lastAt = 0;
  let lo = 0;
  let hi = 0;
  let sampleRate = 48000;

  const bucketAt = (elapsed) => Math.min(buckets - 1, Math.floor(((elapsed % seconds) / seconds) * buckets));

  return {
    peaks,
    /** Start a fresh picture for a lane `windowSeconds` long. */
    reset(windowSeconds) {
      if (finite(windowSeconds) && windowSeconds > 0) seconds = windowSeconds;
      peaks.fill(0);
      bins.fill(0);
      origin = null;
      lo = 0;
      hi = 0;
    },
    /** Take one report from the frame. Returns false when it is not a meter report. */
    accept(report) {
      if (!report || !(report.bins instanceof Uint8Array) || !finite(report.time) || !finite(report.lo) || !finite(report.hi)) return false;
      bins.fill(0);
      bins.set(report.bins.subarray(0, BIN_COUNT));
      if (finite(report.sampleRate) && report.sampleRate >= 8000 && report.sampleRate <= 384000) sampleRate = report.sampleRate;
      lo = clampSample(report.lo);
      hi = clampSample(report.hi);
      if (origin === null || report.time < last) {
        origin = report.time;
        last = report.time;
      }
      const from = bucketAt(last - origin);
      const to = bucketAt(report.time - origin);
      // Write every bucket since the last report, then blank a short gap ahead: the scan line.
      for (let step = 0, at = from; step < buckets; step += 1, at = (at + 1) % buckets) {
        peaks[at * 2] = lo;
        peaks[at * 2 + 1] = hi;
        if (at === to) break;
      }
      for (let gap = 1; gap <= 6; gap += 1) {
        const at = (to + gap) % buckets;
        peaks[at * 2] = 0;
        peaks[at * 2 + 1] = 0;
      }
      last = report.time;
      lastAt = now();
      return true;
    },
    /** Seconds into the lane, carried forward between reports. */
    position() {
      if (origin === null) return 0;
      return (last - origin + Math.min(0.25, (now() - lastAt) / 1000)) % seconds;
    },
    loops() {
      return origin === null ? 0 : Math.floor((last - origin) / seconds);
    },
    analyser: {
      frequencyBinCount: BIN_COUNT,
      fftSize: 2,
      context: { get sampleRate() { return sampleRate; } },
      getByteFrequencyData(out) {
        out.set(bins.subarray(0, out.length));
      },
      // The deck's output meter only needs the swing: hand it the two extremes.
      getFloatTimeDomainData(out) {
        out.fill(0);
        out[0] = lo;
        if (out.length > 1) out[1] = hi;
      },
    },
  };
}
