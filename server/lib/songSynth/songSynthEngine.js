/**
 * PortOS Synth engine: plays a compiled song score (`songSynthLanguage.js`) as stereo audio, block by block, in plain JavaScript.
 *
 * No platform APIs: the same code runs in an AudioWorklet for
 * live playback, in a worker for offline renders and lane pictures, and in
 * Node for tests. Decoded local samples arrive with the score.
 * The engine never fetches files.
 *
 * Signal path: each note is a voice (oscillators → filter → envelope → drive
 * → pan) summed into its part's bus (vocoder → filters → phaser → chorus → tape wobble
 * → multiband width and drive → saturation → sample-rate and bit crush → sidechain duck → delay), parts sum into their track (level and intensity fades), and
 * tracks, mix groups and shared reverbs sum into the master limiter.
 *
 * `score` must already be validated (`validateSongSynthScore`): the engine
 * trusts its shapes and ranges.
 */

import { automationValue, clamp, decayCoef, makeSvf, runSvf, scoopRatio, tuneSvf, TWO_PI } from './synthDsp.js';
import { buildMipTable, makeSynthVoice, renderSynthVoice } from './synthVoice.js';

export { automationValue } from './synthDsp.js';

const BLOCK = 64;
const MAX_VOICES_PER_LAYER = 48;
const HELD_NOTE_MIN_SECONDS = 0.3;

const DRUM_SOUNDS = new Set(['kick', 'snare', 'clap', 'hat', 'openhat', 'rim', 'tom', 'crash', 'ride', 'cowbell', 'shaker']);
const HAT_PARTIALS = [3100, 4370, 5730, 8200];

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

// ---------------------------------------------------------------------------
// Drum voices: every drum is built from sine sweeps and filtered noise.

function makeDrumVoice(note, sampleRate, delay) {
  const p = note.p || {};
  const pan = p.pan ?? 0.5;
  const tune = 2 ** ((p.tune ?? 0) / 12);
  const defaults = {
    kick: 0.45, snare: 0.22, clap: 0.28, hat: 0.05, openhat: 0.38, rim: 0.04, tom: 0.35, crash: 1.7, ride: 0.7, cowbell: 0.3, shaker: 0.07,
  };
  const voice = {
    p, kind: 'drum', sound: note.s, delay, tune, sampleRate, noteTime: note.t,
    level: (p.gain ?? 1) * (p.velocity ?? 1),
    panL: Math.cos(pan * Math.PI * 0.5) * 1.414, panR: Math.sin(pan * Math.PI * 0.5) * 1.414,
    age: 0, phase: 0, phase2: 0,
    decay: p.decay ?? defaults[note.s],
    rng: ((Math.imul((note.t * 1000) | 0, 2654435761) >>> 0) | 1) >>> 0,
    filter: makeSvf(), filter2: makeSvf(), choke: 1,
    partials: note.s === 'hat' || note.s === 'openhat' || note.s === 'crash' || note.s === 'ride' ? new Float64Array(HAT_PARTIALS.length) : null,
  };
  voice.ampMul = decayCoef(voice.decay, sampleRate);
  voice.amp = 1;
  const s = note.s;
  if (s === 'snare') tuneSvf(voice.filter, 1400 * tune, 0.7, sampleRate);
  else if (s === 'clap') tuneSvf(voice.filter, 1150 * tune, 2.2, sampleRate);
  else if (s === 'hat' || s === 'openhat') tuneSvf(voice.filter, 7200 * tune, 0.9, sampleRate);
  else if (s === 'crash') tuneSvf(voice.filter, 4200 * tune, 0.7, sampleRate);
  else if (s === 'ride') tuneSvf(voice.filter, 6000 * tune, 1.4, sampleRate);
  else if (s === 'cowbell') tuneSvf(voice.filter, 860 * tune, 3, sampleRate);
  else if (s === 'shaker') tuneSvf(voice.filter, 6500 * tune, 1.5, sampleRate);
  return voice;
}

function renderDrumVoice(voice, left, right, frames) {
  let index = 0;
  if (voice.delay > 0) {
    if (voice.delay >= frames) { voice.delay -= frames; return true; }
    index = voice.delay;
    voice.delay = 0;
  }
  const { sound, sampleRate } = voice;
  const dt = 1 / sampleRate;
  for (; index < frames; index += 1) {
    const t = voice.age * dt;
    const tune = voice.p.scoop ? voice.tune * scoopRatio(voice.p, t) : voice.tune;
    voice.age += 1;
    voice.amp *= voice.ampMul;
    voice.rng = (Math.imul(voice.rng, 1664525) + 1013904223) >>> 0;
    const noise = voice.rng / 2147483648 - 1;
    let out = 0;
    if (sound === 'kick') {
      const freq = 47 * tune * (1 + 4.2 * Math.exp(-t / 0.019) + 0.9 * Math.exp(-t / 0.09));
      voice.phase += freq * dt;
      const body = Math.sin(voice.phase * TWO_PI) * voice.amp;
      out = Math.tanh(body * 1.9) * 0.82 + noise * Math.exp(-t / 0.0016) * 0.22;
    } else if (sound === 'snare') {
      voice.phase += 186 * tune * (1 + 0.5 * Math.exp(-t / 0.012)) * dt;
      voice.phase2 += 331 * tune * dt;
      const tone = Math.sin(voice.phase * TWO_PI) * Math.exp(-t / 0.045) * 0.55 + Math.sin(voice.phase2 * TWO_PI) * Math.exp(-t / 0.028) * 0.25;
      runSvf(voice.filter, noise);
      out = tone + voice.filter.high * voice.amp * 0.6;
    } else if (sound === 'clap') {
      runSvf(voice.filter, noise);
      const burst = t < 0.033 ? Math.exp(-((t % 0.011) / 0.0035)) : voice.amp;
      if (t < 0.033) voice.amp = 1;
      out = voice.filter.band * burst * 1.7;
    } else if (sound === 'hat' || sound === 'openhat' || sound === 'crash' || sound === 'ride') {
      let metal = 0;
      for (let k = 0; k < HAT_PARTIALS.length; k += 1) {
        voice.partials[k] += HAT_PARTIALS[k] * tune * (sound === 'ride' ? 0.72 : 1) * dt;
        if (voice.partials[k] >= 1) voice.partials[k] -= 1;
        metal += voice.partials[k] < 0.5 ? 1 : -1;
      }
      runSvf(voice.filter, noise * 0.75 + metal * (sound === 'crash' ? 0.1 : 0.16));
      const rise = sound === 'crash' ? Math.min(1, t / 0.004) : 1;
      out = voice.filter.high * voice.amp * rise * (sound === 'crash' ? 0.55 : sound === 'ride' ? 0.4 : 0.6);
    } else if (sound === 'rim') {
      voice.phase += 1720 * tune * dt;
      voice.phase2 += 487 * tune * dt;
      out = (Math.sin(voice.phase * TWO_PI) * 0.6 + Math.sin(voice.phase2 * TWO_PI) * 0.4) * voice.amp + noise * Math.exp(-t / 0.001) * 0.3;
    } else if (sound === 'tom') {
      voice.phase += 112 * tune * (1 + 0.7 * Math.exp(-t / 0.035)) * dt;
      out = Math.tanh(Math.sin(voice.phase * TWO_PI) * voice.amp * 1.4) * 0.8 + noise * Math.exp(-t / 0.003) * 0.12;
    } else if (sound === 'cowbell') {
      voice.phase += 540 * tune * dt;
      voice.phase2 += 800 * tune * dt;
      if (voice.phase >= 1) voice.phase -= 1;
      if (voice.phase2 >= 1) voice.phase2 -= 1;
      runSvf(voice.filter, (voice.phase < 0.5 ? 1 : -1) + (voice.phase2 < 0.5 ? 1 : -1));
      out = voice.filter.band * (0.6 * Math.exp(-t / 0.018) + 0.4 * voice.amp) * 0.5;
    } else {
      runSvf(voice.filter, noise);
      out = voice.filter.band * Math.min(1, t / 0.008) * voice.amp * 0.9;
    }
    if (voice.choke < 1) { voice.amp *= voice.choke; }
    out *= voice.level;
    left[index] += out * voice.panL * 0.6;
    right[index] += out * voice.panR * 0.6;
    if (voice.amp < 1e-4 && t > 0.04) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Part bus effects and the shared reverb.

// The carrier keeps its stereo image. Each analysis band follows the absolute
// modulator level and applies its envelope to the matching synthesis band.
function makeVocoder(input, rate) {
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
function makeBands(bus) {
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

function processBands(layer, frames, bars, rate) {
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
function configureEffects(layer, bus, sampleRate) {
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
}

function makeLayer(spec, sampleRate) {
  const bus = spec.bus || {};
  if (spec.sample && !spec.pcm?.length) throw new Error('Relink the local sample before playing.');

  const times = new Float64Array(spec.notes.length);
  spec.notes.forEach((note, index) => { times[index] = note.t; });
  const layer = {
    sample: spec.sample, pcm: spec.pcm, routes: spec.routes, table: spec.table, mips: spec.table ? buildMipTable(spec.table) : null, motion: spec.motion, motionKeys: Object.keys(spec.motion ?? {}), bar: 0,
    echo: spec.echo, detector: 0, notes: spec.notes, times, next: 0, voices: [], bus, originalBus: bus, lastFreq: 0,
    left: new Float32Array(BLOCK), right: new Float32Array(BLOCK),
    duckEnv: 0, duckAttack: 0, duckTrack: -1,
    cut: Math.round(typeof bus.cut === 'number' ? bus.cut : 0),
  };
  configureEffects(layer, bus, sampleRate);
  return layer;
}

// A default cutoff or sample hold is not a bypass. Inserting a filter on a
// dry part must leave earlier audio alone, even with overlapping punches.
function enabledAt(setting, bars) {
  while (setting?.punch && (bars < setting.from || bars > setting.to)) setting = setting.base;
  return setting !== undefined;
}

function runBus(layer, frames, bars, sampleRate, duckOffset, elapsedBars, score) {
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

const REVERB_LINES = [1087, 1283, 1447, 1663, 1871, 2053, 2311, 2539];
const SHIMMER_SIZE = 4096;

function makeReverb(room, sampleRate) {
  const scale = (sampleRate / 44100) * (0.7 + room.size * 0.7);
  const seconds = room.fade ?? (0.5 + room.size * 4.2);
  const mod = clamp(room.mod ?? 0, 0, 1);
  const lowcut = clamp(room.lowcut ?? 0, 0, 2000);
  const shimmer = clamp(room.shimmer ?? 0, 0, 0.7);
  const lines = REVERB_LINES.map((length, idx) => {
    const base = Math.max(8, Math.round(length * scale));
    const depth = mod > 0 ? Math.min(base * 0.25, 0.0014 * sampleRate * mod) : 0;
    const extra = Math.ceil(depth) + 2;
    const size = mod > 0 ? base + extra * 2 : base;
    return {
      buffer: new Float32Array(size), at: 0, base, depth,
      gain: 10 ** ((-3 * base) / (seconds * sampleRate)), damp: 0,
      phase: idx * 0.79, inc: TWO_PI * (0.17 + idx * 0.037) / sampleRate,
    };
  });
  const preLen = Math.round((room.predelay ?? 0.018) * sampleRate);
  return {
    lines, damping: 0.15 + room.damp * 0.6, mod,
    hpCoef: lowcut > 0 ? 1 - Math.exp(-TWO_PI * Math.min(lowcut, sampleRate * 0.4) / sampleRate) : 0,
    hpL: 0, hpR: 0,
    shimmer,
    shBuf: shimmer > 0 ? new Float32Array(SHIMMER_SIZE) : null,
    shWrite: 0, shPhase: 0, shLpL: 0, shLpR: 0,
    preL: new Float32Array(preLen), preR: new Float32Array(preLen), preAt: 0,
    inL: new Float32Array(BLOCK), inR: new Float32Array(BLOCK), reads: new Float32Array(REVERB_LINES.length),
  };
}

function runReverb(reverb, outL, outR, frames) {
  const { lines, reads, preL, preR, damping, mod, hpCoef, shimmer, shBuf } = reverb;
  const count = lines.length;
  for (let i = 0; i < frames; i += 1) {
    let dryL = reverb.inL[i];
    let dryR = reverb.inR[i];
    if (hpCoef > 0) {
      reverb.hpL += hpCoef * (dryL - reverb.hpL);
      reverb.hpR += hpCoef * (dryR - reverb.hpR);
      dryL -= reverb.hpL;
      dryR -= reverb.hpR;
    }
    let inL = dryL;
    let inR = dryR;
    if (preL.length) {
      inL = preL[reverb.preAt];
      inR = preR[reverb.preAt];
      preL[reverb.preAt] = dryL;
      preR[reverb.preAt] = dryR;
      reverb.preAt += 1;
      if (reverb.preAt >= preL.length) reverb.preAt = 0;
    }
    let sum = 0;
    let sumAlt = 0;
    for (let k = 0; k < count; k += 1) {
      const line = lines[k];
      let sample;
      if (mod > 0) {
        line.phase += line.inc;
        if (line.phase >= TWO_PI) line.phase -= TWO_PI;
        const delay = line.base + line.depth * Math.sin(line.phase);
        const len = line.buffer.length;
        let pos = line.at - delay;
        if (pos < 0) pos += len;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        sample = line.buffer[idx] + (line.buffer[idx + 1 >= len ? 0 : idx + 1] - line.buffer[idx]) * frac;
      } else {
        sample = line.buffer[line.at];
      }
      line.damp += (sample - line.damp) * (1 - damping);
      reads[k] = line.damp;
      sum += line.damp;
      if (shBuf) sumAlt += (k & 2) ? -line.damp : line.damp;
    }
    let shimL = 0;
    let shimR = 0;
    if (shBuf) {
      // Tap the symmetric (+1 eigenvalue) mode into two constant-power half-sine
      // octave-up grains routed L/R so every pitch stays centered at 2x with no comb nulls.
      shBuf[reverb.shWrite] = sumAlt / count;
      const half = SHIMMER_SIZE >> 1;
      const p1 = reverb.shPhase;
      const p2 = (p1 + half) & (SHIMMER_SIZE - 1);
      const w1 = Math.sin(Math.PI * p1 / SHIMMER_SIZE);
      const w2 = Math.sin(Math.PI * p2 / SHIMMER_SIZE);
      const readOct = (p) => shBuf[(reverb.shWrite - SHIMMER_SIZE + p) & (SHIMMER_SIZE - 1)];
      reverb.shLpL += (w1 * readOct(p1) - reverb.shLpL) * 0.45;
      reverb.shLpR += (w2 * readOct(p2) - reverb.shLpR) * 0.45;
      shimL = reverb.shLpL * shimmer * 0.42;
      shimR = reverb.shLpR * shimmer * 0.42;
      reverb.shWrite = (reverb.shWrite + 1) & (SHIMMER_SIZE - 1);
      reverb.shPhase = (reverb.shPhase + 1) & (SHIMMER_SIZE - 1);
    }
    const mixed = sum * (2 / count);
    const fbScale = shBuf ? 1 - shimmer * 0.14 : 1;
    let wetL = 0;
    let wetR = 0;
    for (let k = 0; k < count; k += 1) {
      const line = lines[k];
      const shimIn = (k & 1 ? shimR : shimL) * ((k & 2) ? -1 : 1);
      const feed = (k & 1 ? inR : inL) + shimIn;
      line.buffer[line.at] = feed + (reads[k] - mixed) * line.gain * fbScale;
      line.at += 1;
      if (line.at >= line.buffer.length) line.at = 0;
      if (k & 1) wetR += reads[k]; else wetL += reads[k];
    }
    outL[i] += (wetL + shimL * 1.6) * 0.32;
    outR[i] += (wetR + shimR * 1.6) * 0.32;
  }
}

// ---------------------------------------------------------------------------
// The engine.

// Four-times peak estimate with a Hann-windowed sinc. The limiter can use
// its existing stereo lookahead as history, with no new audio latency.
const PEAK_TAPS = [0.25, 0.5, 0.75].map((fraction) => {
  const taps = Array.from({ length: 24 }, (_, i) => {
    const x = Math.PI * (i - 11 - fraction);
    return Math.sin(x) / x * (0.5 + 0.5 * Math.cos(x / 12));
  });
  const total = taps.reduce((a, b) => a + b, 0);
  return taps.map((value) => value / total);
});

export function interpolatedPeak(samples, at, circular = false) {
  let peak = 0;
  for (const taps of PEAK_TAPS) {
    let sum = 0;
    for (let i = 0; i < taps.length; i += 1) {
      const pos = at + i;
      sum += taps[i] * (samples[circular && pos >= samples.length ? pos - samples.length : pos] ?? 0);
    }
    peak = Math.max(peak, Math.abs(sum));
  }
  return peak;
}

const lowerBound = (times, value) => {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (times[mid] < value) low = mid + 1; else high = mid;
  }
  return low;
};

/**
 * Creates a player for one score.
 *
 * - `process(left, right, frames, taps?)` fills `frames` samples; `taps[i]`
 *   (optional Float32Array per track) receives that track's mono signal
 *   before its level and intensity fade, for lane pictures.
 * - `seek(seconds)`, `position()` (seconds in the loop), `loops()`.
 * - `setIntensity(0..1)`: tracks in an intensity group fade in at their threshold.
 * - `setTrackLevel(name, level | undefined)`: 1 as written, 0 silent.
 * - `setScore(score)`: swaps the song and keeps the place in the bar.
 * - `trackPeaks`: per-track peak since the caller last zeroed it, after the fader.
 */
export function createSongSynthEngine(initialScore, sampleRate, { intensity: initialIntensity = 1, levels: initialLevels = null, offline = false } = {}) {
  let score;
  let loopFrames;
  let range = null;
  let tracks;
  let reverb;
  let hall;
  let groups;
  let position = 0;
  let loopCount = 0;
  let elapsedBars = 0;
  let intensity = clamp(initialIntensity, 0, 1);
  // Set offline gains before the first attack, without the live fader ramp.
  const levels = new Map(Object.entries(initialLevels ?? {}).filter(([, level]) => Number.isFinite(level))
    .map(([name, level]) => [name, clamp(level, 0, 2)]));
  const mixL = new Float32Array(BLOCK);
  const mixR = new Float32Array(BLOCK);
  const trackL = new Float32Array(BLOCK);
  const trackR = new Float32Array(BLOCK);
  // Limiter: a short look-ahead so gain falls before a peak arrives.
  const LOOKAHEAD = 96;
  const aheadL = new Float32Array(LOOKAHEAD);
  const aheadR = new Float32Array(LOOKAHEAD);
  let aheadAt = 0;
  let limiterEnv = 0;
  let limiterGain = 1;
  let peakHold = 0;
  const limiterRelease = Math.exp(-1 / (0.12 * sampleRate));
  const DEFAULT_CEILING = 0.89;
  let ceiling = DEFAULT_CEILING;
  let masterBus;
  let compressor = null;
  let compEnv = 0;
  const engine = { trackPeaks: new Float32Array(0) };

  const targetGain = (track) => (levels.get(track.name) ?? 1) * (track.intensity === null || intensity >= track.intensity - 1e-9 ? 1 : 0);

  // A cut group is monophonic across every part that names it: a new note silences the ones still ringing.
  const chokeGroup = (group, time) => {
    for (const track of tracks) {
      for (const layer of track.layers) {
        if (layer.cut !== group) continue;
        for (const voice of layer.voices) {
          if (voice.noteTime >= time - 1e-6) continue;
          if (voice.kind === 'drum') voice.choke = 0.99;
          else voice.gate = Math.min(voice.gate, voice.age);
        }
      }
    }
  };

  const spawn = (layer, note, delay, skipSeconds) => {
    if (layer.cut > 0 && skipSeconds === 0) chokeGroup(layer.cut, note.t);
    if (layer.voices.length >= MAX_VOICES_PER_LAYER) layer.voices.shift();
    if (layer.motion) {
      const p = { ...note.p };
      const onset = musicalPosition(note.t);
      for (const key of layer.motionKeys) p[key] = automationValue(layer.motion[key], onset, p[key]);
      note = { ...note, p, original: note.p };
    }
    if (!layer.sample && !layer.table && DRUM_SOUNDS.has(note.s)) {
      if (skipSeconds > 0) return;
      if (note.s === 'hat') for (const voice of layer.voices) if (voice.kind === 'drum' && voice.sound === 'openhat') voice.choke = 0.994;
      layer.voices.push(makeDrumVoice(note, sampleRate, delay));
    } else layer.voices.push(makeSynthVoice(note, layer, sampleRate, delay, skipSeconds));
  };

  const load = (next) => {
    score = next;
    loopFrames = Math.max(BLOCK, Math.round(score.seconds * sampleRate));
    const names = score.tracks.map((track) => track.name);
    groups = (score.groups ?? []).map((bus) => {
      const made = makeLayer({ bus, notes: [] }, sampleRate);
      made.duckTrack = names.indexOf(bus.duckBy || 'kick');
      return made;
    });
    tracks = score.tracks.map((track, trackIndex) => ({
      name: track.name, group: groups[track.group],
      intensity: typeof track.intensity === 'number' ? track.intensity : null,
      gain: 0,
      onset: -1,
      layers: track.layers.map((layer, index) => {
        const made = makeLayer(layer, sampleRate);
        const hash = Math.imul((score.seed ^ ((trackIndex + 1) * 131 + index)), 2654435761) >>> 0;
        made.driftPhase = hash / 4294967296 * TWO_PI;
        made.driftRate = 0.11 + (hash % 127) / 700;
        made.duckTrack = names.indexOf(layer.bus.duckBy || 'kick');
        return made;
      }),
    }));
    for (const track of tracks) {
      track.gain = targetGain(track);
      for (const layer of track.layers) {
        if (!layer.bus.vocodeBy) continue;
        const source = tracks[names.indexOf(layer.bus.vocodeBy)];
        source.modulator ??= new Float32Array(BLOCK);
        layer.vocoder = makeVocoder(source.modulator, sampleRate);
      }
    }
    peakHold = 0;
    ceiling = typeof score.master?.ceiling === 'number' ? Math.min(0.999, 10 ** (score.master.ceiling / 20)) : DEFAULT_CEILING;
    const bus = { ...score.master };
    for (const [key, lane] of Object.entries(score.master?.automation ?? {})) bus[key] = { ...lane, base: bus[key] };
    masterBus = { bus, left: mixL, right: mixR, color: makeBands(bus) };
    const comp = score.master?.compressor;
    compressor = comp ? {
      threshold: comp.threshold, slope: 1 - 1 / comp.ratio, knee: comp.knee, makeup: 10 ** (comp.makeup / 20),
      attack: 1 - Math.exp(-1 / (comp.attack * sampleRate)), release: 1 - Math.exp(-1 / (comp.release * sampleRate)),
    } : null;
    hall = groups.some((g) => g.bus.hall) || tracks.some((t) => t.layers.some((l) => l.bus.hall))
      ? makeReverb(score.hall ?? { size: 0.94, damp: 0.3 }, sampleRate) : null;
    reverb = makeReverb(score.room || { size: 0.5, damp: 0.5 }, sampleRate);
    engine.trackPeaks = new Float32Array(tracks.length);
  };

  const locate = (frames) => {
    position = ((Math.round(frames) % loopFrames) + loopFrames) % loopFrames;
    const seconds = position / sampleRate;
    for (const track of tracks) {
      for (const layer of track.layers) {
        layer.voices.length = 0;
        layer.next = lowerBound(layer.times, seconds - 1e-9);
        for (let i = 0; i < layer.next; i += 1) {
          const note = layer.notes[i];
          if (note.d >= HELD_NOTE_MIN_SECONDS && note.t + note.d > seconds + 0.02) spawn(layer, note, 0, seconds - note.t);
        }
      }
    }
  };

  const barTime = (bar) => score.barTimes?.[bar] ?? bar * score.barSeconds;
  const musicalPosition = (time) => {
    if (!score.barTimes) return time / score.barSeconds;
    const i = clamp(lowerBound(score.barTimes, time) - 1, 0, score.bars - 1);
    return i + (time - barTime(i)) / (barTime(i + 1) - barTime(i));
  };

  const renderBlock = (frames, taps, tapOffset) => {
    const startSeconds = position / sampleRate;
    const endSeconds = (position + frames) / sampleRate;
    const bars = musicalPosition(startSeconds);
    const skipTrack = (track) => offline && !taps && !track.modulator && track.gain === 0 && targetGain(track) === 0;
    // Pass 1: start the notes that begin in this block.
    for (const track of tracks) {
      track.onset = -1;
      const muted = skipTrack(track);
      for (const layer of track.layers) {
        while (layer.next < layer.times.length && layer.times[layer.next] < endSeconds - 1e-9) {
          const note = layer.notes[layer.next];
          const delay = clamp(Math.round((note.t - startSeconds) * sampleRate), 0, frames - 1);
          if (!muted) spawn(layer, note, delay, 0);
          if (track.onset < 0) track.onset = delay;
          layer.next += 1;
        }
      }
    }
    mixL.fill(0, 0, frames); mixR.fill(0, 0, frames);
    reverb.inL.fill(0, 0, frames); reverb.inR.fill(0, 0, frames);
    if (hall) { hall.inL.fill(0); hall.inR.fill(0); }
    for (const group of groups) { group.left.fill(0); group.right.fill(0); }
    // Collect dry modulation before processing any buses. A source can
    // appear after its carrier, be muted or feed multiple carriers.
    for (const track of tracks) {
      if (skipTrack(track)) continue;
      const input = track.modulator;
      if (input) input.fill(0, 0, frames);
      for (const layer of track.layers) {
        layer.bar = bars;
        const { left, right, voices } = layer;
        left.fill(0, 0, frames); right.fill(0, 0, frames);
        let kept = 0;
        for (let v = 0; v < voices.length; v += 1) {
          const voice = voices[v];
          const alive = voice.kind === 'drum' ? renderDrumVoice(voice, left, right, frames) : renderSynthVoice(voice, left, right, frames);
          if (alive) { voices[kept] = voice; kept += 1; }
        }
        voices.length = kept;
        if (input) {
          for (let i = 0; i < frames; i += 1) input[i] += (left[i] + right[i]) * 0.5;
        }
      }
    }
    // Pass 3: part bus → track → mix.
    for (let t = 0; t < tracks.length; t += 1) {
      const track = tracks[t];
      if (skipTrack(track)) continue;
      trackL.fill(0, 0, frames); trackR.fill(0, 0, frames);
      const target = targetGain(track);
      const from = track.gain;
      // Level moves settle in ~30 ms; intensity fades take about half a second.
      const rate = (levels.has(track.name) && Math.abs(target - from) < 1 ? 0.08 : 0.004) * (frames / BLOCK);
      const to = Math.abs(target - from) < 1e-4 ? target : from + (target - from) * Math.min(1, rate);
      track.gain = to;
      for (const layer of track.layers) {
        const { left, right } = layer;
        runBus(layer, frames, bars, sampleRate, layer.duckTrack >= 0 ? tracks[layer.duckTrack].onset : -1, elapsedBars, score);
        const aux = busValue(layer.bus.hall, bars, 0) * to;
        const send = busValue(layer.bus.room, bars, 0) * to;
        for (let i = 0; i < frames; i += 1) {
          trackL[i] += left[i]; trackR[i] += right[i];
          if (aux > 0) { hall.inL[i] += left[i] * aux; hall.inR[i] += right[i] * aux; }
          if (send > 0) { reverb.inL[i] += left[i] * send; reverb.inR[i] += right[i] * send; }
        }
      }
      const tap = taps ? taps[t] : null;
      let peak = engine.trackPeaks[t];
      const slope = (to - from) / frames;
      for (let i = 0; i < frames; i += 1) {
        if (tap) tap[tapOffset + i] = (trackL[i] + trackR[i]) * 0.5;
        const gain = from + slope * (i + 1);
        const l = trackL[i] * gain;
        const r = trackR[i] * gain;
        if (track.group) { track.group.left[i] += l; track.group.right[i] += r; }
        else { mixL[i] += l; mixR[i] += r; }
        const size = Math.max(Math.abs(l), Math.abs(r));
        if (size > peak) peak = size;
      }
      engine.trackPeaks[t] = peak;
    }
    for (const group of groups) {
      runBus(group, frames, bars, sampleRate, group.duckTrack >= 0 ? tracks[group.duckTrack].onset : -1, elapsedBars, score);
      const roomSend = busValue(group.bus.room, bars, 0);
      const hallSend = busValue(group.bus.hall, bars, 0);
      for (let i = 0; i < frames; i += 1) {
        const l = group.left[i];
        const r = group.right[i];
        mixL[i] += l; mixR[i] += r;
        reverb.inL[i] += l * roomSend;
        reverb.inR[i] += r * roomSend;
        if (hall) { hall.inL[i] += l * hallSend; hall.inR[i] += r * hallSend; }
      }
    }
    if (hall) runReverb(hall, mixL, mixR, frames);
    runReverb(reverb, mixL, mixR, frames);
    // Shape the returns too, while letting the limiter see every boost.
    if (masterBus.color) processBands(masterBus, frames, bars, sampleRate);
    const masterGain = (score.master?.gain ?? 1) * busValue(masterBus.bus.volume, bars, 1);
    for (let i = 0; i < frames; i += 1) {
      let l = mixL[i] * masterGain;
      let r = mixR[i] * masterGain;
      if (compressor) {
        // Stereo-linked, soft-knee: the level over the threshold is turned down by the ratio.
        const level = Math.max(l < 0 ? -l : l, r < 0 ? -r : r);
        compEnv += (level - compEnv) * (level > compEnv ? compressor.attack : compressor.release);
        const over = 20 * Math.log10(compEnv + 1e-9) - compressor.threshold;
        const { knee } = compressor;
        const excess = over <= -knee / 2 ? 0 : over >= knee / 2 ? over : (over + knee / 2) ** 2 / (2 * knee);
        const gain = 10 ** ((-excess * compressor.slope) / 20) * compressor.makeup;
        l *= gain; r *= gain;
      }
      const size = Math.max(l < 0 ? -l : l, r < 0 ? -r : r);
      if (score.master?.truePeak) {
        const start = (aheadAt + LOOKAHEAD - 24) % LOOKAHEAD;
        const detected = Math.max(size, interpolatedPeak(aheadL, start, true), interpolatedPeak(aheadR, start, true));
        // Hold through the delayed transient, with 0.3 dB reconstruction margin.
        const level = detected * 1.035142;
        if (level >= limiterEnv) { limiterEnv = level; peakHold = LOOKAHEAD; }
        else if (peakHold > 0) peakHold -= 1;
        else limiterEnv *= limiterRelease;
      } else limiterEnv = size > limiterEnv ? size : limiterEnv * limiterRelease;
      const wanted = limiterEnv > ceiling ? ceiling / limiterEnv : 1;
      limiterGain += (wanted - limiterGain) * (wanted < limiterGain ? 0.2 : 0.002);
      const outL = aheadL[aheadAt] * limiterGain;
      const outR = aheadR[aheadAt] * limiterGain;
      aheadL[aheadAt] = l; aheadR[aheadAt] = r;
      aheadAt += 1;
      if (aheadAt >= LOOKAHEAD) aheadAt = 0;
      mixL[i] = clamp(outL, -0.999, 0.999);
      mixR[i] = clamp(outR, -0.999, 0.999);
    }
    const currentBar = Math.min(score.bars - 1, Math.floor(bars));
    elapsedBars += frames / sampleRate / (barTime(currentBar + 1) - barTime(currentBar));
    position += frames;
    if (range && position >= range.end) {
      locate(range.start);
      loopCount += 1;
    } else if (position >= loopFrames) {
      position = 0;
      loopCount += 1;
      for (const track of tracks) for (const layer of track.layers) layer.next = 0;
    }
  };

  engine.process = (left, right, frames, taps = null) => {
    let done = 0;
    while (done < frames) {
      const count = Math.min(BLOCK, frames - done, (range?.end ?? loopFrames) - position);
      renderBlock(count, taps, done);
      left.set(mixL.subarray(0, count), done);
      right.set(mixR.subarray(0, count), done);
      done += count;
    }
  };
  // Audition ranges use whole bars, with an exclusive end. Split audio blocks at
  // the exact sample boundary even if the page is backgrounded.
  engine.setLoop = (start, end) => {
    range = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= score.bars
      ? { start: Math.round(barTime(start) * sampleRate), end: Math.round(barTime(end) * sampleRate) }
      : null;
    if (range && (position < range.start || position >= range.end)) locate(range.start);
  };
  engine.seek = (seconds) => {
    const frame = Math.round(clamp(Number(seconds) || 0, 0, score.seconds) * sampleRate);
    locate(range && (frame < range.start || frame >= range.end) ? range.start : frame);
  };
  engine.position = () => position / sampleRate;
  engine.loops = () => loopCount;
  engine.setIntensity = (value) => { intensity = clamp(Number(value) || 0, 0, 1); };
  engine.intensity = () => intensity;
  // A monitor pass overlays the bus only. Keep voices, playback clock and
  // effect tails running while a control moves, and never mutate the score.
  engine.setRemix = (name, index, values) => {
    const layer = tracks.find((track) => track.name === name)?.layers[index];
    if (!layer) return;
    const bus = values ? { ...layer.originalBus, ...values } : layer.originalBus;
    configureEffects(layer, bus, sampleRate);
    if (bus.hall) hall ??= makeReverb(score.hall ?? { size: 0.94, damp: 0.3 }, sampleRate);
  };
  engine.setGroupRemix = (groupIndex, values) => {
    const group = groups[groupIndex];
    if (!group) return;
    const bus = values ? { ...group.originalBus, ...values } : group.originalBus;
    configureEffects(group, bus, sampleRate);
    if (bus.hall) hall ??= makeReverb(score.hall ?? { size: 0.94, damp: 0.3 }, sampleRate);
  };
  engine.setTrackLevel = (name, level) => {
    if (typeof level === 'number' && Number.isFinite(level)) levels.set(name, clamp(level, 0, 2));
    else levels.delete(name);
  };
  engine.setScore = (next) => {
    const barsIn = musicalPosition(position / sampleRate) % next.bars;
    range = null;
    load(next);
    const bar = Math.floor(barsIn);
    locate((barTime(bar) + (barsIn - bar) * (barTime(bar + 1) - barTime(bar))) * sampleRate);
  };
  engine.trackNames = () => tracks.map((track) => track.name);

  load(initialScore);
  locate(0);
  return engine;
}

/**
 * Renders a score offline. Returns `{ left, right, sampleRate, peaks }`;
 * `peaks[track]` holds `peakBuckets` min/max pairs over one loop (the lane
 * picture) when `peakBuckets` is set. `levels` maps track names to fader
 * levels; `onProgress(seconds)` reports as the render advances; `fadeOut`
 * fades the last so many seconds to silence. Use output "wav" or "peaks"
 * to skip allocating two full-length float channels for long arrangements.
 */
export function renderSongSynth(score, {
  output = 'channels', sampleRate = 44100, seconds = score.seconds, intensity = 1, peakBuckets = 0, levels = null, onProgress = null, fadeOut = 0,
} = {}) {
  const engine = createSongSynthEngine(score, sampleRate, { intensity, levels, offline: true });
  const frames = Math.max(1, Math.round(seconds * sampleRate));
  const wav = output === 'wav' ? wavView(frames, sampleRate) : null;
  const left = output === 'channels' ? new Float32Array(frames) : null;
  const right = output === 'channels' ? new Float32Array(frames) : null;
  // A hard cut adds a discontinuity after the limiter. Taper the last two
  // filter lengths for true-peak exports, even when no musical fade was set.
  const fadeFrames = Math.min(frames, Math.max(score.master?.truePeak ? 48 : 0, Math.round(fadeOut * sampleRate)));
  const trackCount = score.tracks.length;
  const chunk = 4096;
  const taps = peakBuckets > 0 ? score.tracks.map(() => new Float32Array(chunk)) : null;
  const peaks = peakBuckets > 0 ? score.tracks.map(() => new Float32Array(peakBuckets * 2)) : null;
  const loopFrames = Math.round(score.seconds * sampleRate);
  const blockL = new Float32Array(chunk);
  const blockR = new Float32Array(chunk);
  for (let done = 0; done < frames; done += chunk) {
    const count = Math.min(chunk, frames - done);
    engine.process(blockL, blockR, count, taps);
    for (let i = Math.max(0, frames - fadeFrames - done); i < count; i += 1) {
      const gain = 0.5 - 0.5 * Math.cos((Math.PI * (frames - done - i)) / fadeFrames);
      blockL[i] *= gain;
      blockR[i] *= gain;
    }
    if (wav) writeSamples(wav, blockL, blockR, count, done);
    left?.set(blockL.subarray(0, count), done);
    right?.set(blockR.subarray(0, count), done);
    if (onProgress && (done / chunk) % 32 === 0) onProgress(done / sampleRate);
    if (peaks) {
      for (let t = 0; t < trackCount; t += 1) {
        const tap = taps[t];
        const lane = peaks[t];
        for (let i = 0; i < count; i += 1) {
          const bucket = Math.min(peakBuckets - 1, Math.floor((((done + i) % loopFrames) / loopFrames) * peakBuckets)) * 2;
          const value = tap[i];
          if (value < lane[bucket]) lane[bucket] = value;
          if (value > lane[bucket + 1]) lane[bucket + 1] = value;
        }
      }
    }
  }
  return { left, right, sampleRate, peaks, wav: wav?.buffer };
}

/** 16-bit stereo PCM WAV bytes for two channels of floats. */
export function encodeSongSynthWav(left, right, sampleRate) {
  const frames = Math.min(left.length, right.length);
  const view = wavView(frames, sampleRate);
  writeSamples(view, left, right, frames, 0);
  return view.buffer;
}

function wavView(frames, sampleRate) {
  if (!Number.isSafeInteger(frames) || 36 + frames * 4 > 0xffffffff) {
    throw new Error('This take exceeds the RIFF WAV file size. Export a shorter take.');
  }
  const buffer = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(buffer);
  const text = (offset, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 4, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 4, true);
  return view;
}

function writeSamples(view, left, right, frames, start) {
  for (let i = 0; i < frames; i += 1) {
    const l = clamp(left[i], -1, 1);
    const r = clamp(right[i], -1, 1);
    view.setInt16(44 + (start + i) * 4, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(46 + (start + i) * 4, r < 0 ? r * 0x8000 : r * 0x7fff, true);
  }
}
