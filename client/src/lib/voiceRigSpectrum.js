/** Estimate continuous OpenXR articulation from a short window of scheduled assistant speech. */
import { fftInPlace } from './fft.js';
import { NEUTRAL_RIG_POSE } from './voiceRigMotion.js';

const unit = value => Math.min(1, Math.max(0, value));

// Estimate the mouth shape directly. Spectral balance distinguishes a
// loud nasal hum from an open vowel, and a quiet hiss from a pause. A single
// winning viseme would move every part of the mouth in lockstep.
function articulation({ low, middle, back, front, hiss }, strength, hint) {
  const noise = unit((hiss - .16) * 2.4);
  const open = unit((Math.hypot(middle, back * .86) - .09) * 1.4) * (1 - noise);
  const bright = unit((front - .025) * 9);
  const seal = unit((.135 - Math.hypot(middle, back, front * 2, hiss * 2)) * 17) * unit((.32 - low) * 9);
  const voiced = strength * (1 - seal);
  const round = voiced * (1 - bright) * (1 - noise) * (1 - open) * unit((low + back) * 3);
  const spread = voiced * Math.max(bright, noise * .75);
  const jaw = voiced * (.142 + .414 * open - .055 * noise);
  const pressure = .22 * strength * seal;
  // The parallel classifier can refine the consonants. Keep its delayed
  // decision out of the jaw and gate it against the current sound.
  const curl = (hint?.lip_suck_lb ?? 0) * voiced * .7;
  const lift = voiced * (1 - open) * (.24 - .14 * noise);
  return {
    jaw_drop: jaw,
    lip_pressor_l: pressure, lip_pressor_r: pressure,
    lip_pucker_l: .56 * round, lip_pucker_r: .56 * round,
    lip_funneler_lt: lift, lip_funneler_rt: lift,
    lip_funneler_lb: .13 * round, lip_funneler_rb: .13 * round,
    lip_corner_puller_l: .23 * spread, lip_corner_puller_r: .23 * spread,
    lip_stretcher_l: .11 * spread, lip_stretcher_r: .11 * spread,
    lip_suck_lb: curl, lip_suck_rb: curl,
    tongue_up: voiced * Math.max(.12 * noise, hint?.tongue_up ?? 0),
    tongue_out: voiced * (hint?.tongue_out ?? 0) * .6,
  };
}

export function createVoiceRigSpectrum(rate) {
  const length = Math.round(rate * .032);
  const size = 2 ** Math.ceil(Math.log2(length));
  const samples = new Float32Array(length);
  const channel = new Float32Array(length);
  const taper = Float32Array.from(samples, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / (length - 1)));
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  function analyze(hint) {
    let power = 0;
    for (let i = 0; i < length; i++) {
      re[i] = samples[i] * taper[i];
      power += re[i] * re[i];
    }
    const rms = Math.sqrt(power / (length * .375));
    if (!(rms > .003)) return NEUTRAL_RIG_POSE;
    im.fill(0);
    re.fill(0, length);
    fftInPlace(re, im);
    // Fractions of total amplitude are independent of the voice's gain.
    let i = 1;
    function band(hz) {
      let energy = 0;
      for (; i < size / 2 && i * rate / size < hz; i++) energy += re[i] * re[i] + im[i] * im[i];
      return Math.sqrt(2 * energy / (size * power));
    }
    band(380);
    const bands = { low: band(540), middle: band(1020), back: band(1800), front: band(3400), hiss: band(9000) };
    return articulation(bands, unit((rms - .003) / .025), hint);
  }
  // Aim 20 ms ahead to cover the easing already applied by the face. A
  // realtime packet can be shorter than the window, so stitch all available
  // chunks on their actual playback clock and leave genuine gaps silent.
  return (clips, now, hint) => {
    const start = now + .004;
    samples.fill(0);
    let filled = false;
    for (const { buffer, at } of clips) {
      if (at >= start + length / rate) break;
      if (at + buffer.duration <= start) continue;
      const offset = Math.round((at - start) * rate);
      const first = Math.max(0, offset);
      const from = Math.max(0, -offset);
      const count = Math.min(length - first, buffer.length - from);
      if (count <= 0) continue;
      filled = true;
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        buffer.copyFromChannel(channel.subarray(0, count), c, from);
        for (let i = 0; i < count; i++) samples[first + i] += channel[i] / buffer.numberOfChannels;
      }
    }
    return filled ? analyze(hint) : NEUTRAL_RIG_POSE;
  };
}
