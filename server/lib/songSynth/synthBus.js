/** Configures and processes Synth mix buses, including vocoders, delay and multiband color. */

import { automationValue, clamp, makeSvf, runSvf, tuneSvf, TWO_PI } from './synthDsp.js';
import { makeReverb, runReverb } from './synthReverb.js';

const BLOCK = 64;

/** Same value as the language's `signalAt`, with no compiler dependency. */
function signalValue(spec, bars) {
  if (spec.curve) {
    const x = clamp(bars / spec.bars, 0, 1) * (spec.curve.length - 1);
    const i = Math.min(Math.floor(x), spec.curve.length - 2);
    return spec.curve[i] + (spec.curve[i + 1] - spec.curve[i]) * (x - i);
  }
  const turns = bars / spec.period + (spec.phase || 0);
  const frac = turns - Math.floor(turns);
  let unit;
  if (spec.shape === 'sine') unit = 0.5 - 0.5 * Math.cos(frac * TWO_PI);
  else if (spec.shape === 'saw') unit = frac;
  else if (spec.shape === 'tri') unit = 1 - Math.abs(2 * frac - 1);
  else if (spec.shape === 'square') unit = frac < 0.5 ? 0 : 1;
  else {
    let h = (Math.imul(spec.seed | 0, 0x9e3779b1) ^ Math.imul((Math.floor(turns * 64) | 0) + 0x7f4a7c15, 0x85ebca6b)) >>> 0;
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0;
    h ^= h >>> 12; h = Math.imul(h, 0x297a2d39) >>> 0;
    h ^= h >>> 15;
    unit = (h >>> 0) / 4294967296;
  }
  return spec.exp ? spec.low * (spec.high / spec.low) ** unit : spec.low + (spec.high - spec.low) * unit;
}

export const busValue = (setting, bars, fallback) => (
  setting === undefined ? fallback : typeof setting === 'number' ? setting : setting.points ? automationValue(setting, bars, busValue(setting.base, bars, fallback)) : signalValue(setting, bars)
);

// The carrier keeps its stereo image. Each analysis band follows the absolute
// modulator level and applies its envelope to the matching synthesis band.
export function makeVocoder(input, rate) {
  const tuned = (freq, q) => {
    const filter = makeSvf();
    tuneSvf(filter, freq, q, rate);
    return filter;
  };
  const bands = Array.from({ length: 16 }, (_, i) => {
    const hz = 95 * (Math.min(rate * 0.41, 8400) / 95) ** (i / 15);
    return { analysis: tuned(hz, 3.4), left: tuned(hz, 3.4), right: tuned(hz, 3.4), envelope: 0 };
  });
  return { input, bands, air: tuned(4700, 0.707) };
}

function vocodeBlock(layer, frames, bars, rate) {
  const { input, bands, air } = layer.vocoder;
  const { left, right, bus } = layer;
  const wet = busValue(bus.vocoder, bars, 1);
  const attack = 1 - Math.exp(-1 / (rate * busValue(bus.vocattack, bars, 0.006)));
  const release = 1 - Math.exp(-1 / (rate * busValue(bus.vocrelease, bars, 0.067)));
  const sibilance = busValue(bus.vocair, bars, 0);
  for (let i = 0; i < frames; i += 1) {
    runSvf(air, input[i]);
    let l = air.high * sibilance;
    let r = l;
    for (const band of bands) {
      runSvf(band.analysis, input[i]);
      const value = Math.abs(band.analysis.band);
      band.envelope += (value - band.envelope) * (value > band.envelope ? attack : release);
      runSvf(band.left, left[i]);
      runSvf(band.right, right[i]);
      // Normalize the resonant synthesis peak before summing overlapping bands.
      const gain = Math.min(3.5, band.envelope * 10) / 3.4;
      l += band.left.band * gain;
      r += band.right.band * gain;
    }
    left[i] += (l - left[i]) * wet;
    right[i] += (r - right[i]) * wet;
  }
}

const BAND_KEYS = ['low', 'mid', 'high'];
const usesBands = (bus) => BAND_KEYS.some((key) => bus[key + 'width'] !== undefined || bus[key + 'drive'] !== undefined || bus[key + 'trim'] !== undefined);
export function makeBands(bus) {
  if (!usesBands(bus)) return null;
  return {
    lowL: 0, lowR: 0, bodyL: 0, bodyR: 0, follower: 0, phase: 0,
    dcInL: 0, dcInR: 0, dcOutL: 0, dcOutR: 0,
    bands: BAND_KEYS.map((key) => ({ widthKey: key + 'width', driveKey: key + 'drive', trimKey: key + 'trim', prevL: 0, prevR: 0 })),
  };
}

// Evaluate at the midpoint as well as the sample, removing the offset of
// the biased transfer curve so an undriven band always stays silent.
function colorBand(band, left, right, voltage, bias, zero) {
  if (band.width !== 1) {
    const mid = (left + right) * 0.5;
    const side = (left - right) * 0.5 * band.width;
    left = mid + side;
    right = mid - side;
  }
  const amount = band.amount;
  band.l = left;
  band.r = right;
  if (amount > 0) {
    const drive = 1 + voltage * amount;
    const trim = 0.5 / Math.sqrt(drive);
    const l = Math.tanh(left * drive + bias) + Math.tanh((left + band.prevL) * 0.5 * drive + bias);
    const r = Math.tanh(right * drive + bias) + Math.tanh((right + band.prevR) * 0.5 * drive + bias);
    band.l += amount * ((l - zero) * trim - left);
    band.r += amount * ((r - zero) * trim - right);
  }
  band.l *= band.gain;
  band.r *= band.gain;
  band.prevL = left;
  band.prevR = right;
}

export function processBands(layer, frames, bars, rate) {
  const { left, right, bus, color } = layer;
  const [low, mid, high] = color.bands;
  for (const band of color.bands) {
    band.width = busValue(bus[band.widthKey], bars, 1);
    band.gain = 10 ** (busValue(bus[band.trimKey], bars, 0) / 20);
    band.amount = busValue(bus[band.driveKey], bars, 0);
  }
  const pole = (freq) => 1 - Math.exp(-TWO_PI * Math.min(freq, 0.45 * rate) / rate);
  const bass = pole(busValue(bus.lowcross, bars, 180));
  const top = pole(busValue(bus.highcross, bars, 3200));
  const sag = busValue(bus.sag, bars, 0);
  const wander = busValue(bus.wander, bars, 0);
  const motion = wander * (Math.sin(color.phase) + 0.37 * Math.sin(color.phase * 4.71));
  color.phase += TWO_PI * 0.37 * frames / rate;
  const bias = busValue(bus.bias, bars, 0) * 0.78 + motion * 0.26;
  const zero = 2 * Math.tanh(bias);
  const blockDc = Math.abs(bias) > 1e-6 || wander > 0;
  const dcR = blockDc ? Math.exp(-TWO_PI * 7 / rate) : 0;
  const attack = 1 - Math.exp(-1 / (rate * 0.008));
  const release = 1 - Math.exp(-1 / (rate * 0.21));
  for (let i = 0; i < frames; i += 1) {
    const l = left[i];
    const r = right[i];
    const size = Math.max(Math.abs(l), Math.abs(r));
    color.follower += (size - color.follower) * (size > color.follower ? attack : release);
    const voltage = (15 + motion * 3) / (1 + sag * 6 * color.follower);
    // Subtract the two low passes to form a complementary mid band.
    color.lowL += bass * (l - color.lowL);
    color.lowR += bass * (r - color.lowR);
    color.bodyL += top * (l - color.bodyL);
    color.bodyR += top * (r - color.bodyR);
    colorBand(low, color.lowL, color.lowR, voltage, bias, zero);
    colorBand(mid, color.bodyL - color.lowL, color.bodyR - color.lowR, voltage, bias, zero);
    colorBand(high, l - color.bodyL, r - color.bodyR, voltage, bias, zero);
    const outL = low.l + mid.l + high.l;
    const outR = low.r + mid.r + high.r;
    if (blockDc) {
      color.dcOutL = outL - color.dcInL + dcR * color.dcOutL;
      color.dcInL = outL;
      color.dcOutR = outR - color.dcInR + dcR * color.dcOutR;
      color.dcInR = outR;
      left[i] = color.dcOutL;
      right[i] = color.dcOutR;
    } else {
      left[i] = outL;
      right[i] = outR;
    }
  }
}

const makeDelay = (sampleRate) => ({
  left: new Float32Array(Math.ceil(sampleRate * 2.1)), right: new Float32Array(Math.ceil(sampleRate * 2.1)),
  write: 0, dampL: 0, dampR: 0, lowL: 0, lowR: 0,
});

const makeStereoFilter = () => [makeSvf(), makeSvf()];
const makeModDelay = () => ({ left: new Float32Array(4096), right: new Float32Array(4096), write: 0, lfo: 0 });

// Live gestures can introduce effects on a dry layer. Retain existing filter
// histories and delay buffers across moves, and release them on reset.
export function configureEffects(layer, bus, sampleRate) {
  layer.bus = bus;
  layer.color = usesBands(bus) ? layer.color ?? makeBands(bus) : null;
  layer.eq = bus.eqgain === undefined ? null : layer.eq ?? makeStereoFilter();
  layer.eq2 = bus.eq2gain === undefined ? null : layer.eq2 ?? makeStereoFilter();
  layer.lp = bus.buslpf === undefined && bus.evolve === undefined ? null : layer.lp ?? makeStereoFilter();
  layer.hp = bus.bushpf === undefined ? null : layer.hp ?? makeStereoFilter();
  layer.phaser = bus.phaser ? layer.phaser ?? { stages: new Float32Array(16), lfo: 0, feedbackL: 0, feedbackR: 0 } : null;
  layer.chorus = bus.chorus ? layer.chorus ?? makeModDelay() : null;
  layer.wow = bus.wow ? layer.wow ?? makeModDelay() : null;
  layer.coarse = bus.coarse === undefined ? null : layer.coarse ?? { count: 0, holdL: 0, holdR: 0 };
  layer.delay = bus.delay === undefined ? null : layer.delay ?? (bus.delay ? makeDelay(sampleRate) : null);
  layer.transient = bus.transient === undefined ? null : layer.transient ?? { fast: 0, slow: 0 };
  layer.gated = bus.gatedverb === undefined ? null : layer.gated ?? makeGatedVerb(sampleRate);
}

// The 1980s gated snare: a dense, bright private reverb whose tail holds level
// for `gatetime` after each of the part's own hits, then shuts in about 15 ms.
function makeGatedVerb(sampleRate) {
  return {
    reverb: makeReverb({ size: 0.82, damp: 0.18, fade: 2.4, predelay: 0.003, lowcut: 180 }, sampleRate),
    wetL: new Float32Array(BLOCK), wetR: new Float32Array(BLOCK),
    gate: 0, hold: 0,
    open: 1 - Math.exp(-1 / (0.0015 * sampleRate)),
    close: Math.exp(-1 / (0.015 * sampleRate)),
  };
}

function runGatedVerb(layer, frames, bars, sampleRate) {
  const state = layer.gated;
  const amount = busValue(layer.bus.gatedverb, bars, 0);
  const holdFrames = Math.round(busValue(layer.bus.gatetime, bars, 0.25) * sampleRate);
  const { reverb, wetL, wetR } = state;
  const { left, right } = layer;
  for (let i = 0; i < frames; i += 1) { reverb.inL[i] = left[i]; reverb.inR[i] = right[i]; }
  wetL.fill(0, 0, frames); wetR.fill(0, 0, frames);
  runReverb(reverb, wetL, wetR, frames);
  // Each hit of this part reopens the gate; with no hit the tail keeps closing.
  const onset = layer.onset ?? -1;
  for (let i = 0; i < frames; i += 1) {
    if (i === onset) state.hold = holdFrames;
    if (state.hold > 0) { state.gate += (1 - state.gate) * state.open; state.hold -= 1; } else state.gate *= state.close;
    const level = state.gate * amount * 1.6;
    left[i] += wetL[i] * level;
    right[i] += wetR[i] * level;
  }
}

// A default cutoff or sample hold is not a bypass. Inserting a filter on a
// dry part must leave earlier audio alone, even with overlapping punches.
function enabledAt(setting, bars) {
  while (setting?.punch && (bars < setting.from || bars > setting.to)) setting = setting.base;
  return setting !== undefined;
}

export function runBus(layer, frames, bars, sampleRate, duckOffset, elapsedBars, score) {
  const { left, right, bus } = layer;
  if (layer.vocoder) vocodeBlock(layer, frames, bars, sampleRate);
  const depth = busValue(bus.evolve, bars, 0);
  const drift = depth ? depth * (Math.sin(layer.driftPhase + elapsedBars * layer.driftRate) + 1) * 0.5 : 0;
  if (layer.hp && enabledAt(bus.bushpf, bars)) {
    const cutoff = busValue(bus.bushpf, bars, 20);
    tuneSvf(layer.hp[0], cutoff, 0.707, sampleRate); tuneSvf(layer.hp[1], cutoff, 0.707, sampleRate);
    for (let i = 0; i < frames; i += 1) {
      runSvf(layer.hp[0], left[i]); left[i] = layer.hp[0].high;
      runSvf(layer.hp[1], right[i]); right[i] = layer.hp[1].high;
    }
  }
  if (layer.lp && (enabledAt(bus.buslpf, bars) || enabledAt(bus.evolve, bars))) {
    const cutoff = busValue(bus.buslpf, bars, 20000) * (drift ? 2 ** (-4 * drift) : 1);
    const q = 0.707 + busValue(bus.busq, bars, 0) * 0.5;
    tuneSvf(layer.lp[0], cutoff, q, sampleRate); tuneSvf(layer.lp[1], cutoff, q, sampleRate);
    for (let i = 0; i < frames; i += 1) { left[i] = runSvf(layer.lp[0], left[i]); right[i] = runSvf(layer.lp[1], right[i]); }
  }
  if (layer.phaser) {
    const state = layer.phaser;
    const mix = busValue(bus.phaser, bars, 0);
    state.lfo += (busValue(bus.phaserrate, bars, 0.35) * frames) / sampleRate;
    const sweep = 0.5 - 0.5 * Math.cos(state.lfo * TWO_PI);
    const coefFor = (freq) => { const w = Math.tan(Math.PI * freq / sampleRate); return (w - 1) / (w + 1); };
    const coefL = coefFor(280 * 9 ** sweep);
    const coefR = coefFor(280 * 9 ** (1 - sweep));
    const stages = state.stages;
    for (let i = 0; i < frames; i += 1) {
      let l = left[i] + state.feedbackL * 0.55;
      let r = right[i] + state.feedbackR * 0.55;
      for (let s = 0; s < 4; s += 1) {
        const outL = coefL * l + stages[s * 2]; stages[s * 2] = l - coefL * outL; l = outL;
        const outR = coefR * r + stages[8 + s * 2]; stages[8 + s * 2] = r - coefR * outR; r = outR;
      }
      state.feedbackL = l; state.feedbackR = r;
      left[i] += l * mix; right[i] += r * mix;
    }
  }
  if (layer.chorus) {
    const state = layer.chorus;
    const mix = busValue(bus.chorus, bars, 0);
    const base = 0.014 * sampleRate;
    const depth = 0.0045 * sampleRate;
    const step = 0.55 / sampleRate;
    for (let i = 0; i < frames; i += 1) {
      state.left[state.write] = left[i]; state.right[state.write] = right[i];
      state.lfo += step;
      const tapL = base + depth * Math.sin(state.lfo * TWO_PI);
      const tapR = base + depth * Math.sin(state.lfo * TWO_PI + 2.1);
      const readTap = (buffer, tap) => {
        const at = state.write - tap + 4096;
        const whole = Math.floor(at);
        const frac = at - whole;
        return buffer[whole & 4095] * (1 - frac) + buffer[(whole + 1) & 4095] * frac;
      };
      const wetL = readTap(state.left, tapL);
      const wetR = readTap(state.right, tapR);
      state.write = (state.write + 1) & 4095;
      left[i] = left[i] * (1 - mix * 0.3) + wetL * mix * 0.8;
      right[i] = right[i] * (1 - mix * 0.3) + wetR * mix * 0.8;
    }
  }
  if (layer.wow) {
    // Tape wobble: the whole part is read back through a delay that drifts slowly and flutters fast.
    const state = layer.wow;
    const amount = busValue(bus.wow, bars, 0);
    const base = 0.012 * sampleRate;
    const drift = 0.0035 * sampleRate * amount;
    const flutter = 0.00035 * sampleRate * amount;
    const step = 1 / sampleRate;
    for (let i = 0; i < frames; i += 1) {
      state.left[state.write] = left[i]; state.right[state.write] = right[i];
      state.lfo += step;
      const tap = base + drift * Math.sin(state.lfo * TWO_PI * 0.55) + flutter * Math.sin(state.lfo * TWO_PI * 6.3);
      const at = state.write - tap + 4096;
      const whole = Math.floor(at);
      const frac = at - whole;
      left[i] = state.left[whole & 4095] * (1 - frac) + state.left[(whole + 1) & 4095] * frac;
      right[i] = state.right[whole & 4095] * (1 - frac) + state.right[(whole + 1) & 4095] * frac;
      state.write = (state.write + 1) & 4095;
    }
  }
  if (layer.transient) {
    // Transient shaper: a fast and a slow level follower; where the fast one leads, a hit is starting.
    const state = layer.transient;
    const amount = busValue(bus.transient, bars, 0);
    const fastUp = 1 - Math.exp(-1 / (0.0008 * sampleRate));
    const slowUp = 1 - Math.exp(-1 / (0.02 * sampleRate));
    const down = 1 - Math.exp(-1 / (0.06 * sampleRate));
    for (let i = 0; i < frames; i += 1) {
      const size = Math.max(left[i] < 0 ? -left[i] : left[i], right[i] < 0 ? -right[i] : right[i]);
      state.fast += (size - state.fast) * (size > state.fast ? fastUp : down);
      state.slow += (size - state.slow) * (size > state.slow ? slowUp : down);
      const lead = clamp((state.fast - state.slow) / (state.slow + 0.02), 0, 2);
      const gain = clamp(1 + amount * lead, 0.25, 3);
      left[i] *= gain; right[i] *= gain;
    }
  }
  if (layer.color) processBands(layer, frames, bars, sampleRate);
  const saturate = busValue(bus.saturate, bars, 0);
  if (saturate > 0) {
    // Driven into a soft clipper, then turned back down so more grit is not simply more level.
    const push = 1 + saturate * 9;
    const trim = 1 / push ** 0.55;
    for (let i = 0; i < frames; i += 1) { left[i] = Math.tanh(left[i] * push) * trim; right[i] = Math.tanh(right[i] * push) * trim; }
  }
  if (layer.coarse && enabledAt(bus.coarse, bars)) {
    // Sample-rate reduction: hold each sample for several frames (counted at 44.1 kHz so it sounds alike at any rate).
    const state = layer.coarse;
    const hold = Math.max(1, busValue(bus.coarse, bars, 1) * (sampleRate / 44100));
    for (let i = 0; i < frames; i += 1) {
      state.count += 1;
      if (state.count >= hold) { state.count -= hold; state.holdL = left[i]; state.holdR = right[i]; }
      left[i] = state.holdL; right[i] = state.holdR;
    }
  }
  const crush = busValue(bus.crush, bars, 0);
  if (crush > 0) {
    // Bit-depth reduction: from 16 bits down to 3 as the amount rises.
    const steps = 2 ** (16 - crush * 13) / 2;
    for (let i = 0; i < frames; i += 1) { left[i] = Math.round(left[i] * steps) / steps; right[i] = Math.round(right[i] * steps) / steps; }
  }
  if (layer.gated) runGatedVerb(layer, frames, bars, sampleRate);
  const duck = busValue(bus.duck, bars, 0);
  if (duck > 0) {
    const releaseMul = Math.exp(-1 / (busValue(bus.duckrelease, bars, 0.18) * 0.4 * sampleRate));
    for (let i = 0; i < frames; i += 1) {
      if (i === duckOffset) layer.duckAttack = Math.round(0.004 * sampleRate);
      if (layer.duckAttack > 0) { layer.duckEnv += (1 - layer.duckEnv) * 0.03; layer.duckAttack -= 1; } else layer.duckEnv *= releaseMul;
      const gain = 1 - duck * layer.duckEnv;
      left[i] *= gain; right[i] *= gain;
    }
  }
  if (layer.delay) {
    const state = layer.delay;
    const send = busValue(bus.delay, bars, 0);
    const feedback = busValue(bus.delayfeedback, bars, 0.4);
    const tone = clamp(busValue(bus.delaytone, bars, 0.45), 0.04, 1);
    const ping = clamp(busValue(bus.delayping, bars, 1), 0, 1);
    const size = state.left.length;
    const bar = Math.floor(bars);
    const seconds = layer.echo
      ? layer.echo.amount * 60 / (score.tempos?.[bar] ?? score.bpm) * (layer.echo.unit === 'bar' ? score.meters?.[bar] ?? score.beats : 1)
      : busValue(bus.delaytime, bars, 0.25);
    const time = Math.min(size - 2, Math.max(1, Math.round(Math.min(2, seconds) * sampleRate)));
    // Crossfade taps at tempo/meter boundaries without clearing the echo tail.
    if (layer.echo && time !== state.time) {
      state.previous = state.time ?? time;
      state.time = time;
      state.fade = Math.round(sampleRate * 0.012);
      state.remaining = state.fade;
    }
    for (let i = 0; i < frames; i += 1) {
      let read = state.write - time;
      if (read < 0) read += size;
      let echoL = state.left[read];
      let echoR = state.right[read];
      if (state.remaining) {
        const old = (state.write - state.previous + size) % size;
        const weight = state.remaining-- / state.fade;
        echoL += (state.left[old] - echoL) * weight;
        echoR += (state.right[old] - echoR) * weight;
      }
      // Echoes lose highs and lows each pass, like tape.
      state.dampL += (echoL - state.dampL) * tone; state.dampR += (echoR - state.dampR) * tone;
      state.lowL += (state.dampL - state.lowL) * 0.02; state.lowR += (state.dampR - state.lowR) * 0.02;
      echoL = state.dampL - state.lowL; echoR = state.dampR - state.lowR;
      if (ping === 1) {
        const input = (left[i] + right[i]) * 0.5 * send;
        state.left[state.write] = input + echoR * feedback;
        state.right[state.write] = echoL * feedback;
      } else {
        const mono = (left[i] + right[i]) * 0.5 * send;
        const inL = left[i] * send * (1 - ping) + mono * ping;
        const inR = right[i] * send * (1 - ping);
        state.left[state.write] = inL + (echoL * (1 - ping) + echoR * ping) * feedback;
        state.right[state.write] = inR + (echoR * (1 - ping) + echoL * ping) * feedback;
      }
      state.write += 1;
      if (state.write >= size) state.write = 0;
      left[i] += echoL; right[i] += echoR;
    }
  }
  if (layer.eq) {
    const center = busValue(bus.eqfreq, bars, 1000);
    const q = busValue(bus.eqq, bars, 1);
    const gain = (10 ** (busValue(bus.eqgain, bars, 0) / 20) - 1) / q;
    const [a, b] = layer.eq;
    tuneSvf(a, center, q, sampleRate);
    tuneSvf(b, center, q, sampleRate);
    for (let i = 0; i < frames; i += 1) {
      runSvf(a, left[i]); runSvf(b, right[i]);
      left[i] += gain * a.band;
      right[i] += gain * b.band;
    }
  }
  if (layer.eq2) {
    const center = busValue(bus.eq2freq, bars, 3200);
    const q = busValue(bus.eq2q, bars, 1);
    const gain = (10 ** (busValue(bus.eq2gain, bars, 0) / 20) - 1) / q;
    const [a, b] = layer.eq2;
    tuneSvf(a, center, q, sampleRate);
    tuneSvf(b, center, q, sampleRate);
    for (let i = 0; i < frames; i += 1) {
      runSvf(a, left[i]); runSvf(b, right[i]);
      left[i] += gain * a.band;
      right[i] += gain * b.band;
    }
  }
  if (bus.ratio !== undefined || bus.width !== undefined || bus.midgain !== undefined || bus.makeup !== undefined) {
    const width = busValue(bus.width, bars, 1);
    const midGain = 10 ** (busValue(bus.midgain, bars, 0) / 20);
    const attack = 1 - Math.exp(-1 / (busValue(bus.compattack, bars, 0.01) * sampleRate));
    const release = 1 - Math.exp(-1 / (busValue(bus.comprelease, bars, 0.15) * sampleRate));
    const slope = 1 / busValue(bus.ratio, bars, 1) - 1;
    const threshold = 10 ** (busValue(bus.threshold, bars, -18) / 20);
    const makeup = 10 ** (busValue(bus.makeup, bars, 0) / 20);
    for (let i = 0; i < frames; i += 1) {
      const mid = (left[i] + right[i]) * 0.5 * midGain;
      const side = (left[i] - right[i]) * 0.5 * width;
      const peak = Math.abs(mid) + Math.abs(side);
      layer.detector += (peak - layer.detector) * (peak > layer.detector ? attack : release);
      const gain = makeup * (layer.detector > threshold ? (layer.detector / threshold) ** slope : 1);
      left[i] = (mid + side) * gain;
      right[i] = (mid - side) * gain;
    }
  }
  if (bus.volume !== undefined || bus.evolve !== undefined) {
    const gain = busValue(bus.volume, bars, 1) * (1 - 0.7 * drift);
    for (let i = 0; i < frames; i += 1) {
      left[i] *= gain;
      right[i] *= gain;
    }
  }
}
