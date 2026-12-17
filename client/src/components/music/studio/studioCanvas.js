/**
 * Canvas pictures for the music studio deck: a lane's waveform or note
 * blocks, and the ridgeline spectrum. Pure drawing on a 2D context the
 * caller sized; colors are passed in so the deck can follow the theme.
 */

/**
 * Size a canvas to its box in device pixels. `maxWidth` caps the backing width
 * (browsers refuse canvases over 32,767 px); CSS stretches the result back to the box.
 * Returns the 2D context, or null where there is none.
 */
export function fitCanvas(canvas, { maxWidth = Infinity } = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const ratio = Math.min(2, globalThis.devicePixelRatio || 1);
  let width = Math.max(1, Math.round((canvas.clientWidth || 300) * ratio));
  if (width > maxWidth) width = Math.max(1, Math.floor(maxWidth));
  const height = Math.max(1, Math.round((canvas.clientHeight || 40) * ratio));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  // A test DOM hands back a stub without a surface: there is nothing to draw on.
  return ctx?.canvas ? ctx : null;
}

/**
 * Draw one lane. `peaks` is a Float32Array of min/max pairs over the loop
 * (a rendered waveform); without it, `events` (`{ t, d }` in seconds) are
 * drawn as note blocks so every engine gets a picture.
 */
export function drawLane(ctx, { peaks = null, events = null, seconds = 0, color = '#888' }) {
  const { width, height } = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = color;
  const mid = height / 2;
  if (peaks && peaks.length >= 2) {
    const buckets = peaks.length / 2;
    let top = 0;
    for (let i = 0; i < peaks.length; i += 1) top = Math.max(top, Math.abs(peaks[i]));
    // Quiet parts still deserve a readable shape: scale each lane toward its own peak, gently.
    const scale = top > 0 ? (mid - 1) / Math.max(top, 0.25) : 0;
    for (let x = 0; x < width; x += 1) {
      const from = Math.floor((x / width) * buckets);
      const to = Math.max(from + 1, Math.floor(((x + 1) / width) * buckets));
      let lo = 0;
      let hi = 0;
      for (let b = from; b < to && b < buckets; b += 1) {
        lo = Math.min(lo, peaks[b * 2]);
        hi = Math.max(hi, peaks[b * 2 + 1]);
      }
      const y0 = mid - hi * scale;
      const y1 = mid - lo * scale;
      if (y1 - y0 > 0.5) ctx.fillRect(x, y0, 1, y1 - y0);
    }
    ctx.globalAlpha = 0.35;
    ctx.fillRect(0, mid, width, 1);
    ctx.globalAlpha = 1;
    return;
  }
  if (!events || !(seconds > 0)) return;
  const pad = Math.max(2, Math.round(height * 0.2));
  for (const event of events) {
    const x = (event.t / seconds) * width;
    const w = Math.max(1.5, (Math.max(0, event.d) / seconds) * width - 0.5);
    ctx.fillRect(x, pad, w, height - pad * 2);
  }
}

const byteLevel = (value) => value / 255;
/** Level of a decibel bin on a fixed -66..-16 dB scale, curved toward the peaks, so loud songs do not flatten against the top. */
export const decibelLevel = (value) => Math.min(1, Math.max(0, (value + 66) / 50)) ** 1.5;

/**
 * Fold an analyser's bins into `count` bands spaced evenly in pitch, each 0..1.
 * `level` maps one bin to 0..1: byte bins by default, `decibelLevel` for float bins.
 */
export function spectrumBands(bins, sampleRate, count, out = new Float32Array(count), level = byteLevel) {
  const nyquist = sampleRate / 2;
  const low = 32;
  const high = Math.min(16000, nyquist);
  const span = Math.log(high / low);
  for (let band = 0; band < count; band += 1) {
    const f0 = low * Math.exp((band / count) * span);
    const f1 = low * Math.exp(((band + 1) / count) * span);
    const from = Math.min(bins.length - 1, Math.floor((f0 / nyquist) * bins.length));
    const to = Math.min(bins.length, Math.max(from + 1, Math.ceil((f1 / nyquist) * bins.length)));
    let peak = 0;
    for (let i = from; i < to; i += 1) peak = Math.max(peak, level(bins[i]));
    out[band] = peak;
  }
  return out;
}

/** Where `hz` sits across the band axis of `spectrumBands`, as 0..1. */
export function spectrumPosition(hz, sampleRate) {
  const high = Math.min(16000, sampleRate / 2);
  return Math.log(hz / 32) / Math.log(high / 32);
}

/**
 * Draw the ridgeline: `rows[0]` is the newest spectrum at the front, older
 * rows step back, up and inward and fade. Lines only: nothing is filled, so
 * the rows behind show through.
 */
export function drawRidgeline(ctx, rows, { line = '#a78bfa' }) {
  const { width, height } = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  const depth = rows.length;
  if (!depth) return;
  const rise = height * 0.5;
  const amp = height * 0.42;
  const inset = width * 0.16;
  ctx.lineJoin = 'round';
  for (let r = depth - 1; r >= 0; r -= 1) {
    const row = rows[r];
    const back = depth > 1 ? r / (depth - 1) : 0;
    const left = inset * back;
    const right = width - inset * back;
    const base = height - 2 - rise * back;
    const reach = amp * (1 - back * 0.45);
    ctx.beginPath();
    ctx.moveTo(left, base);
    for (let i = 0; i < row.length; i += 1) {
      const x = left + ((i + 0.5) / row.length) * (right - left);
      ctx.lineTo(x, base - row[i] * reach);
    }
    ctx.lineTo(right, base);
    ctx.globalAlpha = 0.25 + 0.75 * (1 - back) ** 1.5;
    ctx.strokeStyle = line;
    ctx.lineWidth = r === 0 ? 2 : 1;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}
