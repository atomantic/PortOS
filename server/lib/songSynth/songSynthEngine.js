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
import { busValue, configureEffects, makeBands, makeVocoder, processBands, runBus } from './synthBus.js';
import { buildMipTable, makeSynthVoice, renderSynthVoice } from './synthVoice.js';

export { automationValue, busValue };

const BLOCK = 64;
const MAX_VOICES_PER_LAYER = 48;
const HELD_NOTE_MIN_SECONDS = 0.3;

const DRUM_SOUNDS = new Set(['kick', 'snare', 'clap', 'hat', 'openhat', 'rim', 'tom', 'crash', 'ride', 'cowbell', 'shaker']);
const HAT_PARTIALS = [3100, 4370, 5730, 8200];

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
// Track layers and send reverb.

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

const RENDER_BLOCK_FRAMES = 4096;
// About 5.5 s of 48 kHz audio, or 1 MiB of PCM, per streamed write.
const STREAM_SEGMENT_FRAMES = 64 * RENDER_BLOCK_FRAMES;
const WAV_HEADER_BYTES = 44;

/**
 * Renders a score offline. Returns `{ left, right, sampleRate, peaks }`;
 * `peaks[track]` holds `peakBuckets` min/max pairs over one loop (the lane
 * picture) when `peakBuckets` is set. `levels` maps track names to fader
 * levels; `onProgress(seconds)` reports as the render advances; `fadeOut`
 * fades the last so many seconds to silence. Use output "wav" or "peaks"
 * to skip allocating two full-length float channels for long arrangements,
 * or "none" with `onBlock(left, right, frames)` to take each finished block
 * of at most `RENDER_BLOCK_FRAMES` frames as it is made.
 */
export function renderSongSynth(score, {
  output = 'channels', sampleRate = 44100, seconds = score.seconds, intensity = 1, peakBuckets = 0, levels = null, onProgress = null, fadeOut = 0,
  onBlock = null,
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
  const chunk = RENDER_BLOCK_FRAMES;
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
    if (wav) writeSamples(wav, blockL, blockR, count, WAV_HEADER_BYTES + done * 4);
    onBlock?.(blockL, blockR, count);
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
  writeSamples(view, left, right, frames, WAV_HEADER_BYTES);
  return view.buffer;
}

/**
 * Renders a score as 16-bit stereo WAV bytes handed to `write(bytes)` in
 * order: the header, then segments of PCM, so a long render never holds the
 * whole file. `write` must consume the bytes before it returns, because the
 * segment buffer is reused. Returns the number of frames written.
 */
export function streamSongSynthWav(score, { sampleRate, seconds = score.seconds, intensity = 1, levels = null, fadeOut = 0, onProgress = null, write }) {
  const frames = Math.max(1, Math.round(seconds * sampleRate));
  checkWavFrames(frames);
  const header = new DataView(new ArrayBuffer(WAV_HEADER_BYTES));
  writeWavHeader(header, frames, sampleRate);
  write(new Uint8Array(header.buffer));
  const segment = new DataView(new ArrayBuffer(STREAM_SEGMENT_FRAMES * 4));
  let filled = 0;
  const flush = () => {
    if (filled) write(new Uint8Array(segment.buffer, 0, filled * 4));
    filled = 0;
  };
  renderSongSynth(score, {
    output: 'none', sampleRate, seconds, intensity, levels, fadeOut, onProgress,
    onBlock: (left, right, count) => {
      if (filled + count > STREAM_SEGMENT_FRAMES) flush();
      writeSamples(segment, left, right, count, filled * 4);
      filled += count;
    },
  });
  flush();
  return frames;
}

function checkWavFrames(frames) {
  if (!Number.isSafeInteger(frames) || 36 + frames * 4 > 0xffffffff) {
    throw new Error('This take exceeds the RIFF WAV file size. Export a shorter take.');
  }
}

function writeWavHeader(view, frames, sampleRate) {
  const text = (offset, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 4, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 4, true);
}

function wavView(frames, sampleRate) {
  checkWavFrames(frames);
  const view = new DataView(new ArrayBuffer(WAV_HEADER_BYTES + frames * 4));
  writeWavHeader(view, frames, sampleRate);
  return view;
}

/** Writes `frames` stereo 16-bit samples into `view` from byte `offset`. */
function writeSamples(view, left, right, frames, offset) {
  for (let i = 0; i < frames; i += 1) {
    const l = clamp(left[i], -1, 1);
    const r = clamp(right[i], -1, 1);
    view.setInt16(offset + i * 4, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(offset + 2 + i * 4, r < 0 ? r * 0x8000 : r * 0x7fff, true);
  }
}
