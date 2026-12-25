// Pure time-domain voice modulation, harmonic sub-octave, ensemble chorus, droid ring-mod, lo-fi bitcrush and room ambience.
// Every stage preserves exact frame count so non-destructive take offsets and pace contracts stay invariant.

import { SAMPLE_RATE } from '../../../server/lib/voice/sampleControls.js';

const TWO_PI = 2 * Math.PI;
const COMB_DELAYS = [1499, 1777, 2081, 2389];
const ALLPASS_DELAYS = [347, 113];

function readCubic(source, at) {
  const maxIndex = source.length - 1;
  if (at <= 0) return source[0] ?? 0;
  if (at >= maxIndex) return source[maxIndex] ?? 0;
  const k = Math.floor(at);
  const t = at - k;
  const a = source[k > 0 ? k - 1 : 0];
  const b = source[k];
  const c = source[k < maxIndex ? k + 1 : maxIndex];
  const d = source[k + 2 <= maxIndex ? k + 2 : maxIndex];
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

function applySubOctave(samples, amount) {
  const mix = amount / 100;
  const trackAlpha = 1 - Math.exp(-TWO_PI * 360 / SAMPLE_RATE);
  const toneAlpha = 1 - Math.exp(-TWO_PI * 310 / SAMPLE_RATE);
  const envAttack = 1 - Math.exp(-1 / (0.004 * SAMPLE_RATE));
  const envRelease = 1 - Math.exp(-1 / (0.045 * SAMPLE_RATE));
  const minHold = Math.round(SAMPLE_RATE / 450);
  let lp1 = 0;
  let lp2 = 0;
  let sub1 = 0;
  let sub2 = 0;
  let env = 0;
  let flip = 1;
  let sinceFlip = minHold;
  for (let i = 0; i < samples.length; i++) {
    const dry = samples[i];
    const prev = lp2;
    lp1 += trackAlpha * (dry - lp1);
    lp2 += trackAlpha * (lp1 - lp2);
    sinceFlip += 1;
    if (prev <= 0 && lp2 > 0 && sinceFlip >= minHold) {
      flip = -flip;
      sinceFlip = 0;
    }
    const level = Math.abs(lp2);
    env += (level - env) * (level > env ? envAttack : envRelease);
    const rawSub = flip * env * 1.45;
    sub1 += toneAlpha * (rawSub - sub1);
    sub2 += toneAlpha * (sub1 - sub2);
    samples[i] = dry * (1 - 0.2 * mix) + sub2 * (1.25 * mix);
  }
}

function applyVibrato(samples, depthPercent, rateHz) {
  const maxRatioDelta = 2 ** (0.85 / 12) - 1;
  const delta = (depthPercent / 100) * maxRatioDelta;
  const omega = TWO_PI * rateHz / SAMPLE_RATE;
  const ampSamples = (delta * SAMPLE_RATE) / (TWO_PI * rateHz);
  const source = samples.slice();
  for (let i = 0; i < samples.length; i++) {
    const delay = ampSamples * (1 - Math.cos(omega * i));
    samples[i] = readCubic(source, i - delay);
  }
}

function applyChorus(samples, amount) {
  const mix = amount / 100;
  const source = samples.slice();
  const base1 = 0.0135 * SAMPLE_RATE;
  const base2 = 0.0215 * SAMPLE_RATE;
  const depth1 = 0.0022 * SAMPLE_RATE * (0.35 + 0.65 * mix);
  const depth2 = 0.0026 * SAMPLE_RATE * (0.35 + 0.65 * mix);
  const w1 = TWO_PI * 0.85 / SAMPLE_RATE;
  const w2 = TWO_PI * 1.37 / SAMPLE_RATE;
  for (let i = 0; i < samples.length; i++) {
    const idx1 = i - (base1 + depth1 * Math.sin(w1 * i));
    const idx2 = i - (base2 + depth2 * Math.sin(w2 * i + 1.7));
    const tap1 = idx1 >= 0 ? readCubic(source, idx1) : 0;
    const tap2 = idx2 >= 0 ? readCubic(source, idx2) : 0;
    samples[i] = source[i] * (1 - 0.36 * mix) + 0.34 * mix * (tap1 + tap2);
  }
}

function applyRingMod(samples, amount, hz) {
  const mix = amount / 100;
  const omega = TWO_PI * hz / SAMPLE_RATE;
  for (let i = 0; i < samples.length; i++) {
    const phase = omega * i;
    const carrier = 0.86 * Math.sin(phase) + 0.22 * Math.sin(2 * phase);
    const dry = samples[i];
    samples[i] = dry * (1 - 0.88 * mix) + dry * carrier * (1.25 * mix);
  }
}

function applyTremolo(samples, amount, rateHz) {
  const depth = amount / 100;
  const omega = TWO_PI * rateHz / SAMPLE_RATE;
  for (let i = 0; i < samples.length; i++) {
    const gain = 1 - depth * 0.475 * (1 - Math.cos(omega * i));
    samples[i] *= gain;
  }
}

function applyBitcrush(samples, amount) {
  const crush = amount / 100;
  const hold = 1 + Math.round(17 * crush ** 1.25);
  const step = 2 / Math.max(5, Math.round(2 ** (12 - 9.2 * crush)));
  const wet = Math.min(1, crush * 1.15);
  let held = 0;
  for (let i = 0; i < samples.length; i++) {
    const dry = samples[i];
    if (i % hold === 0) held = Math.round(dry / step) * step;
    samples[i] = dry * (1 - wet) + held * wet;
  }
}

function applyAmbience(samples, amount) {
  const mix = amount / 100;
  const feedback = 0.38 + 0.44 * mix;
  const damp = 0.36;
  const combs = COMB_DELAYS.map(size => ({ buf: new Float32Array(size), pos: 0, store: 0 }));
  const allpasses = ALLPASS_DELAYS.map(size => ({ buf: new Float32Array(size), pos: 0 }));
  const hpAlpha = 1 - Math.exp(-TWO_PI * 180 / SAMPLE_RATE);
  let hpLp = 0;
  for (let i = 0; i < samples.length; i++) {
    const dry = samples[i];
    hpLp += hpAlpha * (dry - hpLp);
    const send = (dry - hpLp) * 0.25;
    let sum = 0;
    for (let c = 0; c < combs.length; c++) {
      const comb = combs[c];
      const out = comb.buf[comb.pos];
      comb.store = out * (1 - damp) + comb.store * damp;
      comb.buf[comb.pos] = send + comb.store * feedback;
      comb.pos = (comb.pos + 1) % comb.buf.length;
      sum += out;
    }
    let diffused = sum;
    for (let a = 0; a < allpasses.length; a++) {
      const ap = allpasses[a];
      const bufOut = ap.buf[ap.pos];
      ap.buf[ap.pos] = diffused + bufOut * 0.5;
      ap.pos = (ap.pos + 1) % ap.buf.length;
      diffused = bufOut - diffused * 0.5;
    }
    samples[i] = dry * (1 - 0.26 * mix) + diffused * (0.52 * mix);
  }
}

export function modulateVoiceSample(input, settings) {
  const {
    subOctave = 0,
    vibrato = 0,
    vibratoRate = 5.5,
    tremolo = 0,
    chorus = 0,
    ringMod = 0,
    ringHz = 110,
    bitcrush = 0,
    ambience = 0,
  } = settings;
  if (!(subOctave || vibrato || tremolo || chorus || ringMod || bitcrush || ambience)) return input;
  const samples = input.slice();
  if (subOctave) applySubOctave(samples, subOctave);
  if (vibrato) applyVibrato(samples, vibrato, vibratoRate);
  if (chorus) applyChorus(samples, chorus);
  if (ringMod) applyRingMod(samples, ringMod, ringHz);
  if (tremolo) applyTremolo(samples, tremolo, vibratoRate);
  if (bitcrush) applyBitcrush(samples, bitcrush);
  if (ambience) applyAmbience(samples, ambience);
  return samples;
}
