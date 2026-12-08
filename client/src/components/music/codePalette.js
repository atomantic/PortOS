/**
 * Deterministic, offline PCM sound palette for the sandboxed Strudel player.
 *
 * Synthesizes five short mono 16-bit WAV buffers (22050 Hz) in pure JS with
 * no Web Audio dependency and no external files:
 *   - `bd`    (~180ms) descending-sine kick
 *   - `sd`    (~160ms) short tonal body + noise snare
 *   - `hh`    (~40ms)  bright closed hi-hat noise
 *   - `oh`    (~200ms) open hi-hat noise
 *   - `pluck` (~400ms) decaying C3 tonal burst
 */

export const CODE_PALETTE_SAMPLE_RATE = 22050;
export const CODE_PALETTE_SCHEME = 'portos-palette:';
export const CODE_PALETTE_NAMES = Object.freeze(['bd', 'sd', 'hh', 'oh', 'pluck']);

const C3_HZ = 130.81278265;

// Mulberry32 deterministic PRNG so synthesized noise hits are byte-stable.
const createRng = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
};

const edgeGain = (index, total, attackSamples, releaseSamples) => {
  let gain = 1;
  if (attackSamples > 0 && index < attackSamples) gain *= index / attackSamples;
  const remaining = total - 1 - index;
  if (releaseSamples > 0 && remaining < releaseSamples) gain *= remaining / releaseSamples;
  return gain;
};

const encodeMonoWav = (samples, sampleRate = CODE_PALETTE_SAMPLE_RATE) => {
  const frames = samples.length;
  const dataBytes = frames * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byteRate
  view.setUint16(32, 2, true); // blockAlign
  view.setUint16(34, 16, true); // bitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < frames; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
    offset += 2;
  }
  return buffer;
};

const synthBd = (sampleRate) => {
  const frames = Math.round(0.18 * sampleRate);
  const attack = Math.round(0.0015 * sampleRate);
  const release = Math.round(0.005 * sampleRate);
  const out = new Float32Array(frames);
  let phase = 0;
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const freq = 46 + 109 * Math.exp(-t * 30);
    phase += (2 * Math.PI * freq) / sampleRate;
    const env = Math.exp(-t * 17) * edgeGain(i, frames, attack, release);
    out[i] = Math.sin(phase) * env * 0.92;
  }
  return encodeMonoWav(out, sampleRate);
};

const synthSd = (sampleRate) => {
  const frames = Math.round(0.16 * sampleRate);
  const attack = Math.round(0.001 * sampleRate);
  const release = Math.round(0.005 * sampleRate);
  const out = new Float32Array(frames);
  const nextNoise = createRng(0x53440001);
  let phase = 0;
  let prevNoise = 0;
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const freq = 145 + 45 * Math.exp(-t * 35);
    phase += (2 * Math.PI * freq) / sampleRate;
    const body = Math.sin(phase) * Math.exp(-t * 30) * 0.5;
    const raw = nextNoise();
    const bright = raw - 0.5 * prevNoise;
    prevNoise = raw;
    const snare = bright * Math.exp(-t * 20) * 0.52;
    out[i] = (body + snare) * edgeGain(i, frames, attack, release);
  }
  return encodeMonoWav(out, sampleRate);
};

const synthHh = (sampleRate) => {
  const frames = Math.round(0.04 * sampleRate);
  const attack = Math.round(0.0005 * sampleRate);
  const release = Math.round(0.003 * sampleRate);
  const out = new Float32Array(frames);
  const nextNoise = createRng(0x48480002);
  let prevNoise = 0;
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const raw = nextNoise();
    const bright = raw - 0.85 * prevNoise;
    prevNoise = raw;
    out[i] = bright * Math.exp(-t * 85) * edgeGain(i, frames, attack, release) * 0.55;
  }
  return encodeMonoWav(out, sampleRate);
};

const synthOh = (sampleRate) => {
  const frames = Math.round(0.2 * sampleRate);
  const attack = Math.round(0.001 * sampleRate);
  const release = Math.round(0.008 * sampleRate);
  const out = new Float32Array(frames);
  const nextNoise = createRng(0x4f480003);
  let prevNoise = 0;
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const raw = nextNoise();
    const bright = raw - 0.8 * prevNoise;
    prevNoise = raw;
    out[i] = bright * Math.exp(-t * 14) * edgeGain(i, frames, attack, release) * 0.5;
  }
  return encodeMonoWav(out, sampleRate);
};

const synthPluck = (sampleRate) => {
  const frames = Math.round(0.4 * sampleRate);
  const attack = Math.round(0.002 * sampleRate);
  const release = Math.round(0.01 * sampleRate);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    let sample = 0;
    for (let k = 1; k <= 6; k += 1) {
      sample += (1 / k) * Math.sin(2 * Math.PI * C3_HZ * k * t) * Math.exp(-t * (4.5 + k * 4.2));
    }
    out[i] = sample * 0.42 * edgeGain(i, frames, attack, release);
  }
  return encodeMonoWav(out, sampleRate);
};

const SYNTHS = {
  bd: synthBd,
  sd: synthSd,
  hh: synthHh,
  oh: synthOh,
  pluck: synthPluck,
};

/** Build fresh deterministic WAV ArrayBuffers for every local Strudel palette sound. */
export function buildCodePalette(sampleRate = CODE_PALETTE_SAMPLE_RATE) {
  const sounds = {};
  for (const name of CODE_PALETTE_NAMES) {
    sounds[name] = SYNTHS[name](sampleRate);
  }
  return sounds;
}
