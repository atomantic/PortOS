/** Synthetic scores for the Fit music to cut tests: a 120 BPM groove between an opening and an ending that sound like nothing else. */

export const RATE = 22_050;
const NOTE = { C: 261.63, E: 329.63, G: 392, A: 440, F: 349.23, B: 246.94, D: 293.66 };
const GROOVE = [['C', 'E', 'G'], ['A', 'C', 'E'], ['F', 'A', 'C'], ['G', 'B', 'D']];

const add = (samples, rate, from, sec, voice) => {
  const start = Math.round(from * rate);
  for (let i = 0; i < Math.round(sec * rate) && start + i < samples.length; i++) samples[start + i] += voice(i / rate);
};
const kick = (t) => 0.5 * Math.exp(-t * 25) * Math.sin(2 * Math.PI * 60 * t);
const click = (t) => 0.25 * Math.exp(-t * 120) * Math.sin(2 * Math.PI * 3100 * t);
const chord = (hz, level) => (t) => level * Math.min(1, t * 50) * Math.exp(-t * 0.8) * hz.reduce((sum, f) => sum + Math.sin(2 * Math.PI * f * t), 0) / hz.length;

/** A deterministic noise source, −1 to 1. */
export const noise = (seed = 1) => {
  let state = seed;
  return () => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state / 1_073_741_824 - 1; };
};

/**
 * `sec` seconds of 120 BPM music: a four-chord groove, one chord a bar, that repeats every 8 s. The first and last 4 s hold a
 * high and a low tone of their own instead. `chordAt(bar)` gives each bar its own pitches and level in place of the groove.
 */
export function score({ sec = 32, rate = RATE, edgeSec = 4, chordAt } = {}) {
  const samples = new Float32Array(Math.round(sec * rate));
  for (let beat = 0; beat * 0.5 < sec; beat++) {
    const at = beat * 0.5;
    add(samples, rate, at, 0.3, beat % 4 === 0 ? kick : (t) => kick(t) * 0.5);
    add(samples, rate, at, 0.05, click);
    if (beat % 4 || at < edgeSec || at >= sec - edgeSec) continue;
    const bar = beat / 4;
    const { hz, level } = chordAt?.(bar) ?? { hz: GROOVE[bar % 4].map((name) => NOTE[name]), level: 0.3 };
    add(samples, rate, at, 2, chord(hz, level));
  }
  add(samples, rate, 0, edgeSec, (t) => 0.2 * Math.sin(2 * Math.PI * 1244.5 * t));
  add(samples, rate, sec - edgeSec, edgeSec, (t) => 0.2 * Math.sin(2 * Math.PI * 138.6 * t));
  return samples;
}
