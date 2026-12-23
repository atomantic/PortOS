/** The Synth's feedback-delay reverb: the two shared sends (room and hall) and each part's private gated reverb. */

import { clamp, TWO_PI } from './synthDsp.js';

const BLOCK = 64;
const REVERB_LINES = [1087, 1283, 1447, 1663, 1871, 2053, 2311, 2539];
const SHIMMER_SIZE = 4096;

export function makeReverb(room, sampleRate) {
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

export function runReverb(reverb, outL, outR, frames) {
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
