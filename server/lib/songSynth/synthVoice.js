/** Initializes and renders pitched Synth voices, including oscillators, physical models and modulation. */

import { automationValue, clamp, decayCoef, makeSvf, runSvf, scoopRatio, tuneSvf, TWO_PI } from './synthDsp.js';
import { chopIndexForNote, isChoppedSample, SYNTH_SAMPLE_RATE } from './songSynthSample.js';

const CONTROL = 16;
const SYNTH_LEVEL = 0.3;
const CHOP_EDGE_FADE_FRAMES = Math.round(SYNTH_SAMPLE_RATE * 0.001);
const CHOP_CHOKE_SECONDS = 0.001;
const VOWEL_FORMANTS = {
  a: [800, 1150, 2900], e: [400, 1700, 2600], i: [300, 2200, 3000], o: [450, 800, 2830], u: [325, 700, 2530],
};

const midiToHz = (note) => 440 * 2 ** ((note - 69) / 12);

function filterSample(state, input, mode) {
  const low = runSvf(state, input);
  if (mode === 'band') return state.band;
  if (mode === 'high') return state.high;
  if (mode === 'notch') return low + state.high;
  return low;
}

function cycle(data, t) {
  const at = t * data.length;
  const i = Math.floor(at);
  return data[i] + (data[(i + 1) % data.length] - data[i]) * (at - i);
}

// Band-limited mipmaps for custom tables of 8+ samples prevent upper-octave aliasing.
const MIP_SIZE = 256;
export function buildMipTable(data) {
  const n = data.length;
  if (n < 8) return null;
  const maxK = Math.floor(n / 2);
  const re = new Float64Array(maxK + 1);
  const im = new Float64Array(maxK + 1);
  let dc = 0;
  for (let i = 0; i < n; i += 1) dc += data[i];
  dc /= n;
  for (let k = 1; k <= maxK; k += 1) {
    let r = 0;
    let j = 0;
    const step = TWO_PI * k / n;
    for (let i = 0; i < n; i += 1) {
      r += data[i] * Math.cos(step * i);
      j -= data[i] * Math.sin(step * i);
    }
    const scale = (k * 2 === n ? 1 : 2) / n;
    re[k] = r * scale;
    im[k] = j * scale;
  }
  const caps = [maxK, 32, 16, 8, 4, 2, 1].filter((c, idx, arr) => c <= maxK && (idx === 0 || c < arr[idx - 1]));
  return caps.map((harmonics) => {
    const buf = new Float32Array(MIP_SIZE + 1);
    for (let i = 0; i < MIP_SIZE; i += 1) {
      const phi = TWO_PI * i / MIP_SIZE;
      let val = dc;
      for (let k = 1; k <= harmonics; k += 1) val += re[k] * Math.cos(k * phi) - im[k] * Math.sin(k * phi);
      buf[i] = val;
    }
    buf[MIP_SIZE] = buf[0];
    return { harmonics, buf };
  });
}

function cycleMip(mips, t, dt) {
  const limit = Math.max(1, Math.floor(0.47 / Math.max(1e-6, dt)));
  let level = mips[mips.length - 1];
  for (let i = 0; i < mips.length; i += 1) {
    if (mips[i].harmonics <= limit) { level = mips[i]; break; }
  }
  const x = t * MIP_SIZE;
  const i = Math.floor(x);
  return level.buf[i] + (level.buf[i + 1] - level.buf[i]) * (x - i);
}

function readSlice(v, position) {
  const { pcm, sample } = v.layer;
  const start = v.sliceStart ?? Math.floor(sample.start * pcm.length);
  const end = v.sliceEnd ?? Math.ceil(sample.end * pcm.length);
  const length = end - start;
  if (length <= 0 || position < 0 || position >= length) return 0;
  const at = sample.reverse ? Math.max(start, end - 1 - position) : start + position;
  const i = Math.floor(at);
  const value = pcm[i] + (pcm[Math.min(end - 1, i + 1)] - pcm[i]) * (at - i);
  if (v.edgeFade > 0) {
    return value * Math.min(1, position / v.edgeFade, (length - position) / v.edgeFade);
  }
  return value;
}

// Two overlapping Hann windows decouple playback speed from grain pitch.
function sampled(v) {
  const { stretch, grain } = v.layer.sample;
  const rate = v.rate * v.pitch;
  if (grain === 0 && stretch === 1) {
    const value = readSlice(v, v.cursor);
    v.cursor += rate;
    return value;
  }
  const size = Math.max(32, Math.round((grain || 0.08) * v.sampleRate / 2)) * 2;
  const phase = v.age % size;
  const other = (phase + size / 2) % size;
  const weight = 0.5 - 0.5 * Math.cos(TWO_PI * phase / size);
  const speed = 48000 / v.sampleRate / stretch;
  return weight * readSlice(v, (v.age - phase) * speed + phase * rate)
    + (1 - weight) * readSlice(v, (v.age - other) * speed + other * rate);
}

// Band-limited step correction for saw and pulse edges.
const polyBlep = (t, dt) => {
  if (t < dt) { const x = t / dt; return x + x - x * x - 1; }
  if (t > 1 - dt) { const x = (t - 1) / dt; return x * x + x + x + 1; }
  return 0;
};

// Interpolate phase within each cycle and crossfade two spectra. Select a
// harmonic budget below Nyquist before synthesizing the bright endpoint.
const TABLE_SIZE = 1024;
const spectra = [1, 2, 4, 8, 16].map((harmonics) => {
  const table = new Float32Array(TABLE_SIZE + 1);
  for (let i = 0; i < TABLE_SIZE; i += 1) {
    for (let h = 1; h <= harmonics; h += 1) table[i] += Math.sin(TWO_PI * h * i / TABLE_SIZE) / h;
    table[i] *= 0.6;
  }
  return table;
});
function tableSample(phase, dt, morph) {
  const table = spectra[clamp(Math.floor(Math.log2(0.49 / dt)), 0, spectra.length - 1)];
  const x = (phase - Math.floor(phase)) * TABLE_SIZE;
  const at = Math.floor(x);
  const bright = table[at] + (table[at + 1] - table[at]) * (x - at);
  return Math.sin(TWO_PI * phase) * (1 - morph) + bright * morph;
}

// Karplus–Strong. One finite excitation per voice, with a half-sample
// correction for the two-point loop filter. No random input after attack.
function stringModel(period, next) {
  const samples = new Float32Array(clamp(Math.round(period - 0.5), 2, 8192));
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = next() * 2 - 1;
    sum += samples[i];
  }
  for (let i = 0; i < samples.length; i += 1) samples[i] -= sum / samples.length;
  return { samples, index: 0, last: 0 };
}

function pluck(model, damping) {
  const { samples, index, last } = model;
  const current = samples[index];
  samples[index] = (current + last) * 0.5 * (0.999 - damping * 0.08);
  model.last = current;
  model.index = (index + 1) % samples.length;
  return current;
}

// A mallet impulse excites a finite set of damped normal modes. Strike position
// suppresses modes at their nodes. Rotations preserve phase during pitch bends.
const MODE_RATIOS = {
  metal: [1, 1.47, 2.09, 2.56, 3.74, 4.19, 5.43, 6.79],
  wood: [1, 2.76, 5.4, 8.93, 13.34, 18.64],
  glass: [1, 2.32, 4.25, 6.63, 9.38, 12.56],
  skin: [1, 1.59, 2.14, 2.3, 2.65, 2.92, 3.16, 3.5],
};

function makeModes(p, skipSeconds, step, rate) {
  const hard = p.hardness ?? 0.6;
  return MODE_RATIOS[p.material ?? 'metal'].map((ratio, i) => {
    const partial = i + 1 + (ratio - i - 1) * (p.inharmonic ?? 1);
    const time = (p.ringtime ?? 1.4) / (1 + i * (0.65 - hard * 0.55));
    const gain = Math.sin(Math.PI * (i + 1) * (p.strike ?? 0.32)) * (0.25 + hard * 0.62) ** i;
    const amplitude = gain * Math.exp(-6.9078 * skipSeconds / time);
    const phase = TWO_PI * step * partial * skipSeconds * rate;
    return { partial, decay: decayCoef(time, rate), re: amplitude * Math.cos(phase), im: amplitude * Math.sin(phase), step: 0, cos: 0, sin: 0 };
  });
}

function strikeModes(modes, step) {
  let out = 0;
  for (const mode of modes) {
    const rate = step * mode.partial;
    if (mode.step !== rate) {
      mode.step = rate;
      mode.cos = Math.cos(TWO_PI * rate) * mode.decay;
      mode.sin = Math.sin(TWO_PI * rate) * mode.decay;
    }
    const real = mode.re * mode.cos - mode.im * mode.sin;
    mode.im = mode.im * mode.cos + mode.re * mode.sin;
    mode.re = real;
    if (rate < 0.48) out += mode.im * Math.min(1, (0.48 - rate) * 25);
  }
  return out * 0.72;
}

// Fractional-delay bore. A low-pass reflection and a nonlinear reed sustain
// a pressure wave. The glottal pulse and turbulence feed the same resonator.
function reedSample(v, phase, step) {
  const reed = v.reed;
  const { line, head } = reed;
  const bore = v.p.bore ?? 0.5;
  const breath = v.p.breath ?? 0.24;
  const loss = 0.25 + bore * 0.7;
  const delay = clamp(1 / step - (1 - loss) / loss, 2, line.length - 2);
  const pos = (head - delay + line.length) % line.length;
  const i = Math.floor(pos);
  const back = line[i] + (line[(i + 1) % line.length] - line[i]) * (pos - i);
  reed.reflection += (back - reed.reflection) * loss;
  v.rng = (Math.imul(v.rng, 1664525) + 1013904223) >>> 0;
  const turbulence = (v.rng / 2147483648 - 1) * breath * 0.42;
  const air = Math.sin(TWO_PI * phase) * 0.22 + turbulence;
  const pressure = Math.tanh(air + reed.reflection * (0.87 + 0.22 * bore));
  line[head] = pressure;
  reed.head = (head + 1) % line.length;
  return pressure + turbulence * 0.32;
}

// Noise center, noise level, voicing and resonant center respectively.
// Plosives close the voiced path before a brief burst, nasals keep pitch.
const CONSONANT_SHAPES = {
  s: [6900, 1.4, 0, 0], sh: [3200, 1.35, 0, 0], f: [4900, 0.82, 0, 0],
  h: [1500, 0.7, 0.18, 0], z: [5600, 0.87, 0.35, 0], ch: [3600, 1.48, 0, 0],
  t: [5700, 1.8, 0, 0], k: [2200, 1.72, 0, 0], p: [850, 2, 0, 0],
  m: [800, 0.04, 0.07, 250], n: [1700, 0.08, 0.1, 340], l: [1650, 0.05, 0.35, 460],
  r: [1500, 0.13, 0.3, 1150], w: [800, 0.07, 0.35, 370],
};

function makeConsonant(name, rate) {
  const shape = CONSONANT_SHAPES[name];
  if (!shape) return null;
  const [freq, hiss, voiced, resonance] = shape;
  const noise = makeSvf();
  const formant = makeSvf();
  tuneSvf(noise, freq, 1.3, rate);
  tuneSvf(formant, resonance || freq, 3, rate);
  return { noise, formant, hiss, voiced, resonance, burst: ['t', 'k', 'p', 'ch'].includes(name) };
}

function articulate(v, state, progress, excitation) {
  v.rng = (Math.imul(v.rng, 1664525) + 1013904223) >>> 0;
  runSvf(state.noise, v.rng / 2147483648 - 1);
  const envelope = state.burst ? (progress < 0.23 ? 0 : Math.exp(-7 * (progress - 0.23))) : Math.sin(Math.PI * progress);
  let sound = state.noise.band * state.hiss * envelope;
  if (state.resonance) {
    runSvf(state.formant, excitation);
    sound += state.formant.band * 0.39;
  }
  return sound * (v.p.consonantgain ?? 1);
}

// Motion belongs to the performed bar grid. Only the voice-local parameter
// copy is mutable, so seeking, replay and a second render share the same score.
function followMotion(v) {
  const { layer, p, base, sampleRate, freq, unison } = v;
  const m = layer.motion;
  for (const key of layer.motionKeys) p[key] = automationValue(m[key], layer.bar, base[key]);
  if (m.lpf) v.lpf = p.lpf ?? 20000;
  if (m.lpq) v.lpq = 0.707 + (p.lpq ?? 0) * 0.5;
  if (m.lpenv) v.lpenv = p.lpenv ?? 0;
  if (m.lpdecay) v.fenvMul = decayCoef(p.lpdecay ?? 0.2, sampleRate) ** CONTROL;
  if (m.lpattack) v.fenvInc = CONTROL / Math.max(1, (p.lpattack ?? 0) * sampleRate);
  if (m.hpf && p.hpf) for (const state of v.hpFilters) tuneSvf(state, p.hpf, 0.707, sampleRate);
  if (v.secondary && (m.cutoff2 || m.resonance2)) {
    for (const state of v.secondary) tuneSvf(state, p.cutoff2 ?? freq, p.resonance2 ?? 0.707, sampleRate);
  }
  if (m.pan || m.detune || m.spread) {
    const pan = p.pan ?? 0.5;
    const spread = p.spread ?? (unison > 1 ? 0.7 : 0);
    const norm = 1 / Math.sqrt(unison);
    for (let i = 0; i < unison; i += 1) {
      const offset = unison === 1 ? 0 : i / (unison - 1) * 2 - 1;
      const angle = clamp(pan + offset * spread * 0.5, 0, 1) * Math.PI / 2;
      v.gainL[i] = Math.cos(angle) * norm;
      v.gainR[i] = Math.sin(angle) * norm;
      if (m.detune) v.inc[i] = freq * 2 ** (offset * (p.detune ?? 0.12) / 12) / sampleRate;
    }
    v.panL = Math.cos(pan * Math.PI / 2);
    v.panR = Math.sin(pan * Math.PI / 2);
  }
  if (m.attack || m.velattack) v.attackInc = 1 / Math.max(1, (p.attack ?? 0.003) * (1 + (1 - (p.velocity ?? 1)) * (p.velattack ?? 0)) * sampleRate);
  if (m.decay) v.decayMul = decayCoef(p.decay ?? 0.2, sampleRate);
  if (m.release && !v.choked) v.releaseMul = decayCoef(p.release ?? 0.08, sampleRate);
  if (m.sustain) v.sustain = p.sustain ?? 0.8;
  if (m.fmdecay) v.fmMul = p.fmdecay ? decayCoef(p.fmdecay, sampleRate) : 1;
  if (m.fmh) v.fmInc = freq * (p.fmh ?? 2) / sampleRate;
  if (m.glide) v.glideMul = Math.exp(-CONTROL / (Math.max(0.005, p.glide ?? 0) * 0.35 * sampleRate));
  v.morph = p.morph ?? 0.5;
  v.morphDepth = p.morphdepth ?? 0;
  v.morphRate = (p.morphrate ?? 0.5) / sampleRate;
  v.pw = p.pw ?? 0.5;
  v.drive = p.drive ?? 0;
  v.sub = p.sub ?? 0;
  v.noise = p.noise ?? 0;
  v.damping = p.damping ?? 0.18;
  v.vibrato = p.vibrato ?? 0;
  v.vibInc = ((p.vibrate ?? 5.5) * CONTROL) / sampleRate;
  v.vibDelay = p.vibdelay ?? 0.25;
  v.lfoDelay = p.lfodelay ?? 0;
  v.keytrack = p.keytrack ?? 0;
  v.level = v.chopSilent ? 0 : SYNTH_LEVEL * (p.gain ?? 1) * (p.velocity ?? 1);
}

function modulate(v) {
  const { p, sampleRate, age, expression, routes, layer } = v;
  const seconds = age / sampleRate;
  const fraction = Math.min(1, age / v.gate);
  const vel = p.velocity ?? 1;
  const pressure = automationValue(expression?.pressure, fraction, 1);
  let pitch = automationValue(expression?.bend, fraction, 0) + (p.drift ?? 0) * Math.sin(3.17 * seconds + v.noteTime * 7.7) * 0.3;
  if (layer.motion?.tune) pitch += p.tune ?? 0;
  let filter = automationValue(expression?.brightness, fraction, 0) + (vel - 1) * (p.velcut ?? 0);
  let morph = (vel - 1) * (p.velmorph ?? 0);
  let amp = pressure;
  let pan = 0;
  let blend = p.blend ?? 0;
  let fm = p.fm ?? 0;
  let pwShift = 0;
  let resShift = 0;
  let driveShift = 0;
  if (routes) {
    const attack = p.modattack ?? 0.01;
    const sustain = p.modsustain ?? 0;
    const held = Math.min(seconds, v.gate / sampleRate);
    const envelope = (held < attack ? held / attack : sustain + (1 - sustain) * Math.exp(-6.9 * (held - attack) / (p.moddecay ?? 0.4)))
      * Math.exp(-6.9 * (seconds - held) / (p.modrelease ?? 0.1));
    const lfoFade = v.lfoDelay > 0 ? Math.min(1, seconds / v.lfoDelay) : 1;
    for (const route of routes) {
      const x = route.amount * (route.source === 'envelope' ? envelope : route.source === 'velocity' ? vel :
        route.source === 'lfo' ? Math.sin(TWO_PI * seconds * (p.modrate ?? 1)) * lfoFade : route.source === 'key' ? v.key : pressure);
      if (route.target === 'pitch') pitch += x * 12;
      if (route.target === 'filter') filter += x * 6;
      if (route.target === 'amp') amp *= Math.max(0, 1 + x);
      if (route.target === 'morph') morph += x;
      if (route.target === 'blend') blend += x;
      if (route.target === 'pan') pan += x;
      if (route.target === 'fm') fm += x * 10;
      if (route.target === 'pw') pwShift += x * 0.45;
      if (route.target === 'resonance') resShift += x * 10;
      if (route.target === 'drive') driveShift += x;
    }
  }
  v.balance = clamp(pan, -1, 1);
  v.blend = clamp(blend, 0, 1);
  v.fm = clamp(fm, 0, 30);
  v.modPw = pwShift;
  v.modRes = resShift;
  v.modDrive = driveShift;
  v.modMorph = clamp(v.modMorph + morph, -1, 1);
  v.modAmp *= clamp(amp, 0, 4);
  v.pitch *= 2 ** (clamp(pitch, -72, 72) / 12);
  return clamp(filter, -12, 12);
}

function initUnisonArrays(p, sound, layer, freq, pan, sampleRate, next) {
  const supersaw = sound === 'supersaw';
  const wave = supersaw ? 'sawtooth' : sound;
  const unison = layer.sample || wave === 'reed' ? 1 : Math.round(clamp(p.unison ?? (supersaw ? 7 : 1), 1, 9));
  const detune = p.detune ?? (supersaw ? 0.22 : unison > 1 ? 0.12 : 0);
  const spread = p.spread ?? (unison > 1 ? 0.7 : 0);
  const inc = new Float64Array(unison);
  const phase = new Float64Array(unison);
  const gainL = new Float32Array(unison);
  const gainR = new Float32Array(unison);
  const norm = 1 / Math.sqrt(unison);
  for (let u = 0; u < unison; u += 1) {
    const offset = unison === 1 ? 0 : (u / (unison - 1)) * 2 - 1;
    inc[u] = (freq * 2 ** ((offset * detune) / 12)) / sampleRate;
    phase[u] = unison === 1 ? 0 : next();
    const position = clamp(pan + offset * spread * 0.5, 0, 1);
    gainL[u] = Math.cos(position * Math.PI * 0.5) * norm;
    gainR[u] = Math.sin(position * Math.PI * 0.5) * norm;
  }
  return { wave, unison, inc, phase, gainL, gainR, second: new Float64Array(unison) };
}

function primaryCutoff(p, expression, motion, routes) {
  const modFilter = p.lfofilter || p.envfilter || p.velcut || expression?.brightness || routes?.some((r) => r.target === 'filter');
  return p.lpf ?? (modFilter || motion?.velcut || motion?.lfofilter || motion?.envfilter ? 1500 :
    motion?.lpf || ['high', 'band', 'notch'].includes(p.ftype) ? 20000 : null);
}

function initVoiceFilters(p, expression, layer, freq, sampleRate) {
  const { motion, routes } = layer;
  const lpf = primaryCutoff(p, expression, motion, routes);
  const ladder = p.ftype === 'ladder';
  const secondary = p.cutoff2 || p.filter2 || p.resonate || motion?.cutoff2 || motion?.resonate ? [makeSvf(), makeSvf()] : null;
  const hpf = p.hpf ?? null;
  const hpFilters = hpf || motion?.hpf ? [makeSvf(), makeSvf()] : null;
  const vowel = p.vowel ? VOWEL_FORMANTS[p.vowel] : null;
  const vowelFilters = p.vowel ? [makeSvf(), makeSvf(), makeSvf()] : null;
  if (secondary) for (const svf of secondary) tuneSvf(svf, p.cutoff2 ?? freq, p.resonance2 ?? (p.resonate ? 15 : 0.707), sampleRate);
  if (hpf) for (const svf of hpFilters) tuneSvf(svf, hpf, 0.707, sampleRate);
  if (vowelFilters) vowelFilters.forEach((svf, index) => tuneSvf(svf, vowel[index], 9, sampleRate));
  const lpAttack = p.lpattack ?? 0;
  return {
    lpf, lpq: 0.707 + (p.lpq ?? 0) * 0.5, lpenv: p.lpenv ?? 0,
    fenv: lpAttack > 0 ? 0 : 1, fenvRising: lpAttack > 0,
    fenvInc: CONTROL / Math.max(1, lpAttack * sampleRate),
    fenvMul: decayCoef(p.lpdecay ?? 0.2, sampleRate) ** CONTROL,
    filters: lpf === null ? null : ladder ? [makeSvf(), makeSvf(), makeSvf(), makeSvf()] : [makeSvf(), makeSvf()],
    ladder, secondary, hpFilters, vowel, vowelFilters,
  };
}

function initPhysicalModels(p, wave, inc, skipSeconds, sampleRate, next) {
  return {
    modes: wave === 'modal' ? Array.from(inc, (step) => makeModes(p, skipSeconds, step, sampleRate)) : null,
    reed: wave === 'reed' ? { line: new Float32Array(Math.ceil(sampleRate / 8) + 2), reflection: 0, head: 0 } : null,
    initial: makeConsonant(p.onset, sampleRate), final: makeConsonant(p.coda, sampleRate),
    strings: wave === 'string' ? Array.from(inc, (step) => stringModel(1 / step, next)) : null,
    damping: p.damping ?? 0.18,
  };
}

function initVoiceEnvelope(p, duration, sampleRate) {
  const attack = (p.attack ?? 0.003) * (1 + (1 - (p.velocity ?? 1)) * (p.velattack ?? 0));
  return {
    stage: 0, env: 0, age: 0,
    gate: Math.max(1, Math.round(duration * sampleRate)),
    attackInc: 1 / Math.max(1, attack * sampleRate),
    decayMul: decayCoef(p.decay ?? 0.2, sampleRate),
    sustain: p.sustain ?? 0.8,
    releaseMul: decayCoef(p.release ?? 0.08, sampleRate),
  };
}

function initVoiceModulation(p, motion, freq, glideFrom, sampleRate) {
  return {
    mod: motion || p.lfofilter || p.lfopitch || p.lfomorph || p.lfoamp || p.envpitch || p.envmorph || p.envfilter ? p : null,
    modAmp: 1, modMorph: 0, modPw: 0, modRes: 0, modDrive: 0,
    keytrack: p.keytrack ?? 0,
    vibDelay: p.vibdelay ?? 0.25,
    lfoDelay: p.lfodelay ?? 0,
    morph: p.morph ?? 0.5, morphDepth: p.morphdepth ?? 0, morphRate: (p.morphrate ?? 0.5) / sampleRate,
    pw: p.pw ?? 0.5,
    fm: p.fm ?? 0, fmPhase: 0, fmInc: (freq * (p.fmh ?? 2)) / sampleRate, fmEnv: 1,
    fmMul: p.fmdecay ? decayCoef(p.fmdecay, sampleRate) : 1,
    pitch: glideFrom, glide: glideFrom,
    glideMul: glideFrom === 1 ? 1 : Math.exp(-CONTROL / (Math.max(0.005, p.glide) * 0.35 * sampleRate)),
    vibrato: p.vibrato ?? 0, vibPhase: 0, vibInc: ((p.vibrate ?? 5.5) * CONTROL) / sampleRate,
    control: 0,
  };
}

function applySeekOffset(voice, skipSeconds) {
  voice.cursor = skipSeconds * voice.sampleRate * voice.rate;
  if (skipSeconds > 0) {
    // A held note joined part-way (after a seek) starts in its sustain.
    const skipped = skipSeconds * voice.sampleRate;
    voice.stage = 1;
    voice.env = voice.sustain + (1 - voice.sustain) * voice.decayMul ** skipped;
    voice.fenv = voice.fenvMul ** (skipped / CONTROL);
    voice.fenvRising = false;
    voice.age = Math.round(skipped);
    voice.glide = 1;
    voice.pitch = 1;
    voice.fmEnv = voice.fmMul ** skipped;
  }
}

export function makeSynthVoice(note, layer, sampleRate, delay, skipSeconds) {
  const p = note.p || {};
  const pan = p.pan ?? 0.5;
  const freq = midiToHz(note.n ?? 60);
  const sample = layer.sample;
  const chopped = isChoppedSample(sample);
  let sliceStart;
  let sliceEnd;
  let edgeFade = 0;
  let chopSilent = false;
  if (chopped) {
    const chopIndex = chopIndexForNote(sample, note.n ?? 60);
    if (chopIndex < 0) {
      sliceStart = 0;
      sliceEnd = 0;
      chopSilent = true;
    } else {
      sliceStart = Math.floor(sample.cuts[chopIndex] * layer.pcm.length);
      sliceEnd = Math.min(layer.pcm.length, Math.ceil(sample.cuts[chopIndex + 1] * layer.pcm.length));
      edgeFade = Math.min(CHOP_EDGE_FADE_FRAMES, Math.floor((sliceEnd - sliceStart) / 2));
    }
  }
  // Fixed per-note pseudo-random start phases keep a render repeatable.
  let seed = (Math.imul((note.t * 1000) | 0, 2654435761) ^ Math.imul(((note.n ?? 60) * 64) | 0, 40503)) >>> 0;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const unisonState = initUnisonArrays(p, note.s, layer, freq, pan, sampleRate, next);
  const linked = p.articulation === 'legato' && layer.lastEnd >= note.t - 1e-6;
  const previous = layer.voices.at(-1);
  const glideFrom = !chopped && (p.glide ?? 0) > 0 && layer.lastFreq && (p.articulation !== 'legato' || linked) ? layer.lastFreq / freq : 1;
  layer.lastFreq = freq;
  layer.lastEnd = note.t + note.d;
  const voice = {
    p, base: note.original ?? {}, layer, routes: layer.routes, expression: note.expression, key: (note.n ?? 60) / 127,
    extended: p.scoop || layer.motion || layer.routes || note.expression || p.drift || p.velcut || p.velmorph,
    kind: 'synth', freq, delay, noteTime: note.t, sampleRate,
    balance: 0, blend: p.blend ?? 0, feedback: 0,
    rate: sample ? (chopped ? SYNTH_SAMPLE_RATE / sampleRate : SYNTH_SAMPLE_RATE / sampleRate * 2 ** (((note.n ?? 60) - sample.root) / 12)) : 1,
    level: chopSilent ? 0 : SYNTH_LEVEL * (p.gain ?? 1) * (p.velocity ?? 1),
    sliceStart, sliceEnd, edgeFade, chopSilent,
    chokeAge: undefined, chokeMul: 1, choked: false,
    drive: p.drive ?? 0,
    sub: p.sub ?? 0, subPhase: 0, subInc: (freq * 0.5) / sampleRate,
    noise: p.noise ?? 0, rng: (seed | 1) >>> 0, crackleOdds: Math.round((14 / sampleRate) * 4294967296),
    panL: Math.cos(pan * Math.PI * 0.5), panR: Math.sin(pan * Math.PI * 0.5),
    ...unisonState,
    oscillator: choosePrimaryOscillator(unisonState.wave, layer),
    ...initVoiceEnvelope(p, note.d, sampleRate),
    ...initVoiceFilters(p, note.expression, layer, freq, sampleRate),
    ...initPhysicalModels(p, unisonState.wave, unisonState.inc, skipSeconds, sampleRate, next),
    ...initVoiceModulation(p, layer.motion, freq, glideFrom, sampleRate),
  };
  if (chopped && sample.choke && !chopSilent) {
    const chokeMul = decayCoef(CHOP_CHOKE_SECONDS, sampleRate);
    for (const prior of layer.voices) {
      if (prior.kind !== 'synth' || prior.chopSilent || prior.noteTime >= note.t - 1e-6) continue;
      const chokeAt = prior.age + Math.max(0, delay - prior.delay);
      prior.gate = Math.min(prior.gate, chokeAt);
      prior.chokeAge = prior.chokeAge === undefined ? chokeAt : Math.min(prior.chokeAge, chokeAt);
      prior.chokeMul = chokeMul;
    }
  }
  if (previous?.kind === 'synth' && (linked || p.articulation === 'mono')) {
    if (linked) voice.env = previous.env;
    previous.gate = previous.age + Math.max(1, delay - previous.delay);
    previous.releaseMul = decayCoef(0.008, sampleRate);
  }
  applySeekOffset(voice, skipSeconds);
  return voice;
}

function moveFormants(voice) {
  const { p, sampleRate, vowel, vowelFilters } = voice;
  const target = VOWEL_FORMANTS[p.vowelto] ?? vowel;
  const t = Math.min(1, voice.age / (sampleRate * (p.voweltime ?? 0.25)));
  const amount = t * t * (3 - 2 * t);
  const scale = 2 ** ((p.throat ?? 0) / 12);
  for (let i = 0; i < 3; i += 1) {
    const freq = vowel[i] * (target[i] / vowel[i]) ** amount;
    tuneSvf(vowelFilters[i], freq * scale, 9, sampleRate);
  }
}

function tuneVoiceFilters(voice, cutoffShift) {
  const { filters, sampleRate } = voice;
  if (voice.fenvRising) {
    voice.fenv += voice.fenvInc;
    if (voice.fenv >= 1) { voice.fenv = 1; voice.fenvRising = false; }
  } else voice.fenv *= voice.fenvMul;
  const keyShift = voice.keytrack ? ((voice.key * 127 - 60) / 12) * voice.keytrack : 0;
  const cutoff = voice.lpf * 2 ** (voice.lpenv * voice.fenv + cutoffShift + keyShift);
  const q = Math.max(0.5, voice.lpq + voice.modRes);
  if (voice.ladder) {
    tuneSvf(filters[0], cutoff, 0.6, sampleRate); tuneSvf(filters[1], cutoff, 0.6, sampleRate);
    tuneSvf(filters[2], cutoff, q, sampleRate); tuneSvf(filters[3], cutoff, q, sampleRate);
  } else {
    tuneSvf(filters[0], cutoff, q, sampleRate); tuneSvf(filters[1], cutoff, q, sampleRate);
  }
}

function stepControlRate(voice) {
  const { sampleRate } = voice;
  voice.control = CONTROL;
  if (voice.glide !== 1) {
    voice.glide = 1 + (voice.glide - 1) * voice.glideMul;
    if (Math.abs(voice.glide - 1) < 1e-4) voice.glide = 1;
  }
  let pitch = voice.glide;
  if (voice.p.scoop) pitch *= scoopRatio(voice.p, voice.age / sampleRate);
  if (voice.vowelFilters && (voice.p.vowelto || voice.p.throat || voice.layer.motion?.throat)) moveFormants(voice);
  if (voice.vibrato > 0) {
    voice.vibPhase += voice.vibInc;
    const fade = voice.vibDelay > 0 ? Math.min(1, voice.age / (voice.vibDelay * sampleRate)) : 1;
    pitch *= 2 ** ((Math.sin(voice.vibPhase * TWO_PI) * voice.vibrato * fade) / 12);
  }
  const mod = voice.mod;
  let cutoffShift = 0;
  if (mod) {
    const lfoFade = voice.lfoDelay > 0 ? Math.min(1, voice.age / (voice.lfoDelay * sampleRate)) : 1;
    const lfo = Math.sin(TWO_PI * voice.age * (mod.modrate ?? 1) / sampleRate) * lfoFade;
    pitch *= 2 ** ((lfo * (mod.lfopitch ?? 0) + voice.env * (mod.envpitch ?? 0)) / 12);
    cutoffShift = lfo * (mod.lfofilter ?? 0) + voice.env * (mod.envfilter ?? 0);
    voice.modMorph = lfo * (mod.lfomorph ?? 0) + voice.env * (mod.envmorph ?? 0);
    voice.modAmp = 1 - Math.abs(mod.lfoamp ?? 0) * 0.5 + lfo * (mod.lfoamp ?? 0) * 0.5;
  }
  voice.pitch = pitch;
  if (voice.extended) {
    if (!mod) { voice.modMorph = 0; voice.modAmp = 1; }
    cutoffShift += modulate(voice);
  }
  if (voice.filters) tuneVoiceFilters(voice, cutoffShift);
}

function pulseSample(phase, dt, width) {
  let shifted = phase + 1 - width;
  if (shifted >= 1) shifted -= 1;
  return (phase < width ? 1 : -1) + polyBlep(phase, dt) - polyBlep(shifted, dt);
}

const primaryOscillators = {
  sawtooth: (_voice, _u, t, dt) => 2 * t - 1 - polyBlep(t, dt),
  modal: (voice, u, _t, dt) => strikeModes(voice.modes[u], dt),
  reed: (voice, _u, t, dt) => reedSample(voice, t, dt),
  string: (voice, u) => pluck(voice.strings[u], voice.damping),
  wavetable(voice, _u, t, dt) {
    const morph = voice.morphDepth ? voice.morph + voice.morphDepth * Math.sin(TWO_PI * voice.age * voice.morphRate) : voice.morph;
    return tableSample(t, dt, clamp(morph + voice.modMorph, 0, 1));
  },
  pulse: (voice, _u, t, dt) => pulseSample(t, dt, clamp(voice.pw + voice.modPw, 0.05, 0.95)),
  triangle: (_voice, _u, t) => 1 - 4 * Math.abs(t - 0.5),
  noise(voice) {
    voice.rng = (Math.imul(voice.rng, 1664525) + 1013904223) >>> 0;
    return voice.rng / 2147483648 - 1;
  },
  crackle(voice) {
    // Record surface: a faint hiss with a sharp click a few times a second.
    voice.rng = (Math.imul(voice.rng, 1664525) + 1013904223) >>> 0;
    const hiss = voice.rng / 2147483648 - 1;
    voice.rng = (Math.imul(voice.rng, 1664525) + 1013904223) >>> 0;
    return hiss * 0.05 + (voice.rng < voice.crackleOdds ? hiss * 2.5 : 0);
  },
  sine(voice, u, t, _dt, pitch) {
    if (voice.fm > 0) {
      if (u === 0) {
        voice.fmPhase += voice.fmInc * pitch;
        if (voice.fmPhase >= 1) voice.fmPhase %= 1;
        voice.fmEnv *= voice.fmMul;
      }
      voice.feedback = Math.sin(voice.fmPhase * TWO_PI + voice.feedback * (voice.p.fmfeedback ?? 0) * 3);
      return Math.sin(t * TWO_PI + voice.fm * voice.fmEnv * voice.feedback);
    }
    return Math.sin(t * TWO_PI);
  },
};

const sampleLayer = (voice, u) => (u === 0 ? sampled(voice) : 0);
const sampleMip = (voice, _u, t, dt) => cycleMip(voice.layer.mips, t, dt);
const sampleTable = (voice, _u, t) => cycle(voice.layer.table, t);

function choosePrimaryOscillator(wave, layer) {
  if (layer.sample) return sampleLayer;
  if (layer.mips) return sampleMip;
  if (layer.table) return sampleTable;
  if (wave === 'square') return primaryOscillators.pulse;
  return primaryOscillators[wave] ?? primaryOscillators.sine;
}

function mixSecondOscillator(voice, sample, u, dt, wrapped) {
  const { p } = voice;
  const step = Math.min(0.49, dt * 2 ** (((p.interval ?? 0) + (p.detune2 ?? 0)) / 12));
  let b = (voice.second[u] + step) % 1;
  if (wrapped && p.sync) b *= 1 - p.sync;
  voice.second[u] = b;
  let osc;
  if (p.osc2 === 'sawtooth') osc = 2 * b - 1 - polyBlep(b, step);
  else if (p.osc2 === 'triangle') osc = 1 - 4 * Math.abs(b - 0.5);
  else if (p.osc2 === 'square' || p.osc2 === 'pulse') {
    const width = p.osc2 === 'pulse' ? clamp(voice.pw + voice.modPw, 0.05, 0.95) : 0.5;
    osc = pulseSample(b, step, width);
  } else osc = Math.sin(TWO_PI * b);
  return sample + ((osc - sample) * voice.blend + sample * (osc - 1) * (p.ring ?? 0));
}

function mixVoiceSample(voice, left, right, index, l, r) {
  const { filters, sampleRate } = voice;
  const dryL = l;
  const dryR = r;
  const activeDrive = clamp(voice.drive + voice.modDrive, 0, 1);
  if (filters) {
    l = filterSample(filters[0], l, voice.p.ftype); r = filterSample(filters[1], r, voice.p.ftype);
    if (voice.ladder) {
      if (activeDrive > 0) {
        const sat = 1 + activeDrive * 1.4;
        l = Math.tanh(l * sat) / sat;
        r = Math.tanh(r * sat) / sat;
      }
      l = runSvf(filters[2], l); r = runSvf(filters[3], r);
    }
  }
  if (voice.secondary && (voice.p.cutoff2 || voice.p.filter2 || voice.p.resonate)) {
    const parallel = voice.p.parallel ?? 0;
    const mode = voice.p.resonate ? 'band' : voice.p.filter2;
    const wet = voice.p.resonate ?? (1 - parallel * 0.5);
    l += (filterSample(voice.secondary[0], l + (dryL - l) * parallel, mode) - l) * wet;
    r += (filterSample(voice.secondary[1], r + (dryR - r) * parallel, mode) - r) * wet;
  }
  if (voice.hpFilters && voice.p.hpf) {
    runSvf(voice.hpFilters[0], l); l = voice.hpFilters[0].high;
    runSvf(voice.hpFilters[1], r); r = voice.hpFilters[1].high;
  }
  if (voice.vowelFilters) {
    const mid = (l + r) * 0.7;
    let formed = 0;
    for (let f = 0; f < 3; f += 1) { runSvf(voice.vowelFilters[f], mid); formed += voice.vowelFilters[f].band * (f === 0 ? 1 : f === 1 ? 0.7 : 0.35); }
    l = formed * voice.panL * 0.6; r = formed * voice.panR * 0.6;
  }
  if (voice.initial || voice.final) {
    const span = Math.min(voice.gate * 0.4, (voice.p.consonant ?? 0.075) * sampleRate);
    const opening = voice.age < span;
    const closing = voice.age > voice.gate - span;
    const state = opening ? voice.initial : closing ? voice.final : null;
    if (state) {
      const progress = clamp((opening ? voice.age : voice.age - voice.gate + span) / span, 0, 1);
      const mix = Math.min(1, (opening ? 1 - progress : progress) * 3);
      const sound = articulate(voice, state, progress, (dryL + dryR) * 0.5) * mix;
      const voiced = 1 - mix * (1 - state.voiced);
      l = l * voiced + sound * voice.panL;
      r = r * voiced + sound * voice.panR;
    }
  }
  if (activeDrive > 0) {
    const amount = 1 + activeDrive * 7;
    const makeup = 1 / Math.tanh(amount * 0.6);
    l = Math.tanh(l * amount) * makeup * 0.6; r = Math.tanh(r * amount) * makeup * 0.6;
  }
  const amp = voice.env * voice.env * voice.level * voice.modAmp;
  left[index] += l * amp * (1 - Math.max(0, voice.balance));
  right[index] += r * amp * (1 + Math.min(0, voice.balance));
}

export function renderSynthVoice(voice, left, right, frames) {
  let index = 0;
  if (voice.delay > 0) {
    if (voice.delay >= frames) { voice.delay -= frames; return true; }
    index = voice.delay;
    voice.delay = 0;
  }
  const { oscillator, unison, inc, phase, gainL, gainR } = voice;
  if (voice.layer.motion) followMotion(voice);
  for (; index < frames; index += 1) {
    if (voice.control === 0) stepControlRate(voice);
    voice.control -= 1;

    if (voice.chokeAge !== undefined && voice.age >= voice.chokeAge) {
      voice.stage = 2;
      voice.releaseMul = voice.chokeMul;
      voice.chokeAge = undefined;
      voice.choked = true;
    }
    if (voice.stage === 0) {
      voice.env += voice.attackInc;
      if (voice.env >= 1) { voice.env = 1; voice.stage = 1; }
    } else if (voice.stage === 1) voice.env = voice.sustain + (voice.env - voice.sustain) * voice.decayMul;
    else {
      voice.env *= voice.releaseMul;
      if (voice.env < 1e-4) return false;
    }
    voice.age += 1;
    if (voice.stage !== 2 && voice.age >= voice.gate) voice.stage = 2;

    const pitch = voice.pitch;
    let l = 0;
    let r = 0;
    for (let u = 0; u < unison; u += 1) {
      const dt = voice.extended ? Math.min(0.49, inc[u] * pitch) : inc[u] * pitch;
      let t = phase[u] + dt;
      const wrapped = t >= 1;
      if (wrapped) t -= Math.floor(t);
      phase[u] = t;
      let sample = oscillator(voice, u, t, dt, pitch);
      if (voice.blend || voice.p.ring) sample = mixSecondOscillator(voice, sample, u, dt, wrapped);
      l += sample * gainL[u];
      r += sample * gainR[u];
    }
    if (voice.sub > 0) {
      voice.subPhase += voice.subInc * pitch;
      if (voice.subPhase >= 1) voice.subPhase -= 1;
      const sub = Math.sin(voice.subPhase * TWO_PI) * voice.sub;
      l += sub * voice.panL; r += sub * voice.panR;
    }
    if (voice.noise > 0) {
      voice.rng = (Math.imul(voice.rng, 1664525) + 1013904223) >>> 0;
      const hiss = (voice.rng / 2147483648 - 1) * voice.noise;
      l += hiss * voice.panL; r += hiss * voice.panR;
    }
    mixVoiceSample(voice, left, right, index, l, r);
  }
  return true;
}
