import { describe, expect, it } from 'vitest';
import { compileSongSynth } from './songSynthLanguage.js';
import { createSongSynthEngine, encodeSongSynthWav, renderSongSynth } from './songSynthEngine.js';
import { validateSongSynthScore } from './songSynthScore.js';

const RATE = 22050;
const scoreOf = (source) => {
  const checked = validateSongSynthScore(compileSongSynth(source));
  if (!checked.ok) throw new Error(checked.error);
  return checked.score;
};
const peak = (samples, from = 0, to = samples.length) => {
  let max = 0;
  for (let i = from; i < to; i += 1) max = Math.max(max, Math.abs(samples[i]));
  return max;
};

const SONG = `
const kick = sound("kick*4").gain(0.9);
const bass = note("c2*8").sound("sawtooth").lpf(600).gain(0.8).duck(0.7);
const lead = note("<c4 e4>").sound("supersaw").room(0.4).delay(0.3).chorus(0.4).phaser(0.3).gain(0.5);
export default song({ bpm: 120, bars: 2 }, { kick, bass, 0.5: { lead } });`;

describe('song synth engine', () => {
  it('loops selected bars across a partial block, bounds seeks and releases on score change', () => {
    const score = scoreOf(SONG);
    const engine = createSongSynthEngine(score, RATE);
    engine.setLoop(1, 2);
    engine.seek(0);
    expect(engine.position()).toBe(2);
    const left = new Float32Array(RATE * 2 + 35);
    engine.process(left, new Float32Array(left.length), left.length);
    expect(peak(left)).toBeGreaterThan(0.1);
    expect(engine.position()).toBeCloseTo(2 + 35 / RATE, 6);
    expect(engine.loops()).toBe(1);
    engine.setScore(score);
    engine.seek(0);
    expect(engine.position()).toBe(0);
  });

  it('renders deterministic modeled strings, wavetable spectra and modulation routes', () => {
    const render = (chain) => renderSongSynth(scoreOf(`export default song({ bpm: 120, bars: 1 }, { lead: note("c4")${chain} });`),
      { seconds: 0.5, sampleRate: RATE }).left;
    const string = render('.sound("string").damping(0.1)');
    expect(peak(string)).toBeGreaterThan(0.01);
    expect(string).toEqual(render('.sound("string").damping(0.1)'));
    expect(peak(string, Math.floor(RATE / 4))).toBeGreaterThan(peak(render('.sound("string").damping(1)'), Math.floor(RATE / 4)));
    const base = '.sound("wavetable").morph(0)';
    const sine = render(base);
    expect(sine).toEqual(render('.sound("sine")'));
    for (const route of ['.morph(1)', '.mod("env","morph",1)', '.mod("lfo","pitch",2).mod("lfo","filter",3).modrate(4)']) {
      const samples = render(base + route);
      expect(samples.every(Number.isFinite)).toBe(true);
      expect(samples.some((value, i) => Math.abs(value - sine[i]) > 0.01)).toBe(true);
    }
  });

  it('renders bounded, finite, repeatable audio for every sound and effect', () => {
    const all = scoreOf(`
      const drums = sound("kick snare clap hat openhat rim tom crash ride cowbell shaker ~").scoop(-4);
      const waves = note("c3 e3 g3 b3 c4 e4 g4").sound("sine triangle sawtooth square pulse supersaw noise")
        .lpf(2000).lpenv(2).hpf(80).drive(0.4).sub(0.5).noise(0.1).glide(0.05).vibrato(0.2).ftype("ladder");
      const voice = note("c4 e4").sound("sawtooth").vowel("<a o>").fm(2);
      const bell = note("c5*4").sound("sine").fm(4).fmh(3.5).fmdecay(0.3).bushpf(200).buslpf(sine.exp(400, 8000));
      export default song({ bpm: 90, bars: 1 }, { drums, waves, voice, bell });`);
    const first = renderSongSynth(all, { sampleRate: RATE });
    const second = renderSongSynth(all, { sampleRate: RATE });
    expect(first.left.every(Number.isFinite) && first.right.every(Number.isFinite)).toBe(true);
    expect(peak(first.left)).toBeGreaterThan(0.05);
    expect(peak(first.left)).toBeLessThanOrEqual(0.999);
    expect(Array.from(first.left.subarray(0, 4000))).toEqual(Array.from(second.left.subarray(0, 4000)));
  });

  it('keeps a track silent until the intensity reaches its group, and obeys track levels', () => {
    const score = scoreOf(SONG);
    const solo = (configure) => {
      const engine = createSongSynthEngine(score, RATE, { intensity: 0 });
      configure(engine);
      const taps = score.tracks.map(() => new Float32Array(RATE));
      const out = [new Float32Array(RATE), new Float32Array(RATE)];
      engine.process(out[0], out[1], RATE, taps);
      engine.trackPeaks.fill(0);
      engine.process(out[0], out[1], RATE);
      return Array.from(engine.trackPeaks);
    };
    const quiet = solo(() => {});
    expect(quiet[0]).toBeGreaterThan(0.1);
    expect(quiet[2]).toBe(0);
    const full = solo((engine) => engine.setIntensity(1));
    expect(full[2]).toBeGreaterThan(0.01);
    const muted = solo((engine) => engine.setTrackLevel('kick', 0));
    expect(muted[0]).toBeLessThan(0.001);
  });

  it('loops, reports its place, and seeks into a held note', () => {
    const score = scoreOf('const pad = note("c3").slow(2).sound("sawtooth").gain(0.5);\nexport default song({ bpm: 120, bars: 2 }, { pad });');
    const engine = createSongSynthEngine(score, RATE);
    const left = new Float32Array(RATE);
    const right = new Float32Array(RATE);
    engine.seek(2.5);
    expect(engine.position()).toBeCloseTo(2.5, 2);
    engine.process(left, right, RATE);
    // The four-second note began before the seek point and still sounds.
    expect(peak(left, 0, 2000)).toBeGreaterThan(0.02);
    engine.process(left, right, RATE);
    expect(engine.loops()).toBe(1);
    expect(engine.position()).toBeCloseTo(0.5, 2);
  });

  it('swaps the song in place and keeps the bar position', () => {
    const engine = createSongSynthEngine(scoreOf(SONG), RATE);
    const buffer = [new Float32Array(RATE), new Float32Array(RATE)];
    engine.process(buffer[0], buffer[1], RATE);
    engine.setScore(scoreOf(SONG.replace('bpm: 120', 'bpm: 60')));
    // One second at 120 BPM is half a bar; half a bar at 60 BPM is two seconds.
    expect(engine.position()).toBeCloseTo(2, 2);
    expect(engine.trackNames()).toEqual(['kick', 'bass', 'lead']);
  });

  it('grit effects each change the sound, stay bounded, and crackle is sparse surface noise', () => {
    const tone = (effect) => scoreOf(`
      const line = note("c3*2").sound("sawtooth").lpf(1200).gain(0.5)${effect};
      export default song({ bpm: 120, bars: 1 }, { line });`);
    const clean = renderSongSynth(tone(''), { sampleRate: RATE }).left;
    for (const effect of ['.saturate(0.8)', '.crush(0.8)', '.coarse(12)', '.wow(1)']) {
      const dirty = renderSongSynth(tone(effect), { sampleRate: RATE }).left;
      let difference = 0;
      for (let i = 0; i < clean.length; i += 1) difference = Math.max(difference, Math.abs(dirty[i] - clean[i]));
      expect(dirty.every(Number.isFinite), effect).toBe(true);
      expect(difference, effect).toBeGreaterThan(0.02);
      expect(peak(dirty), effect).toBeLessThanOrEqual(0.999);
    }
    // Eight levels a side at full crush: only a handful of distinct sample values remain before the limiter.
    const crushed = scoreOf(`
      const line = note("c3").sound("sine").gain(0.5).crush(1);
      export default song({ bpm: 120, bars: 1, master: { gain: 0.5 } }, { line });`);
    expect(new Set(renderSongSynth(crushed, { sampleRate: RATE, seconds: 0.5 }).left).size).toBeLessThan(40);

    const dust = scoreOf(`
      const surface = note("c4").sound("crackle").adsr(0.001, 0.1, 1, 0.1).gain(1);
      export default song({ bpm: 60, bars: 1 }, { surface });`);
    const noise = renderSongSynth(dust, { sampleRate: RATE, seconds: 3 }).left;
    const floor = peak(noise) * 0.5;
    const clicks = noise.reduce((count, value) => count + (Math.abs(value) > floor ? 1 : 0), 0);
    expect(clicks).toBeGreaterThan(3);
    expect(clicks).toBeLessThan(noise.length / 100);
  });

  it('fades a render out over its last seconds when asked', () => {
    const score = scoreOf(SONG);
    const plain = renderSongSynth(score, { sampleRate: RATE, seconds: 2 }).left;
    const faded = renderSongSynth(score, { sampleRate: RATE, seconds: 2, fadeOut: 1 }).left;
    expect(Array.from(faded.subarray(0, RATE - 1))).toEqual(Array.from(plain.subarray(0, RATE - 1)));
    expect(Math.abs(faded[faded.length - 1])).toBeLessThan(1e-4);
    expect(peak(faded, RATE * 1.9)).toBeLessThan(peak(plain, RATE * 1.9) * 0.2);
  });

  it('renders directly to WAV or peaks without retaining full float channels', () => {
    const score = scoreOf(SONG);
    const options = { sampleRate: RATE, seconds: 1.23, fadeOut: 0.6, peakBuckets: 16 };
    const { left, right, peaks } = renderSongSynth(score, options);
    const direct = renderSongSynth(score, { ...options, output: 'wav' });
    expect(direct.left).toBeNull();
    expect(Buffer.from(direct.wav).equals(Buffer.from(encodeSongSynthWav(left, right, RATE)))).toBe(true);
    expect(renderSongSynth(score, { ...options, output: 'peaks' })).toMatchObject({ left: null, right: null, peaks });
    expect(() => renderSongSynth(score, { output: 'wav', seconds: 1e9 })).toThrow(/RIFF/);
  });

  it('pictures each track as min/max peaks and encodes a stereo WAV', () => {
    const score = scoreOf(SONG);
    const { left, right, peaks } = renderSongSynth(score, { sampleRate: RATE, seconds: 1, peakBuckets: 16 });
    expect(peaks).toHaveLength(3);
    expect(peaks[0]).toHaveLength(32);
    expect(Math.min(...peaks[0])).toBeLessThan(-0.05);
    const wav = new DataView(encodeSongSynthWav(left, right, RATE));
    expect(wav.byteLength).toBe(44 + RATE * 4);
    expect(String.fromCharCode(wav.getUint8(0), wav.getUint8(1), wav.getUint8(2), wav.getUint8(3))).toBe('RIFF');
    expect(wav.getUint32(24, true)).toBe(RATE);
    expect(wav.getUint16(22, true)).toBe(2);
  });
  it('a master compressor and ceiling hold the mix down, a cut group silences ringing notes, and transient shaping changes a hit', () => {
    const render = (options, body = 'const a = note("[c3,e3,g3,c4]").sound("sawtooth").gain(2);') => renderSongSynth(
      scoreOf(`${body}\nexport default song({ bpm: 120, bars: 1, loop: false${options} }, { a });`),
      { sampleRate: RATE },
    ).left;
    const open = render('');
    const squeezed = render(', master: { compressor: { threshold: -30, ratio: 10 } }');
    const capped = render(', master: { ceiling: -12 }');
    const at = Math.round(RATE * 0.5);
    expect(peak(squeezed, at, at * 2)).toBeLessThan(peak(open, at, at * 2) * 0.7);
    expect(peak(capped, at, at * 2)).toBeLessThanOrEqual(10 ** (-12 / 20) + 0.02);

    const ringing = 'const a = sound("crash ~ ~ ~ ~ ~ ~ ~");';
    const cut = 'const a = stack(sound("crash ~ ~ ~ ~ ~ ~ ~").cut(1), sound("~ rim ~ ~ ~ ~ ~ ~").gain(0.01).cut(1));';
    const late = [Math.round(RATE * 0.9), Math.round(RATE * 1.2)];
    expect(peak(render('', cut), ...late)).toBeLessThan(peak(render('', ringing), ...late) * 0.2);

    const plain = render('', 'const a = sound("snare*2");');
    const sharp = render('', 'const a = sound("snare*2").transient(1);');
    expect(sharp.every(Number.isFinite)).toBe(true);
    expect(peak(sharp, 0, 2000)).toBeGreaterThan(peak(plain, 0, 2000) * 1.1);
  });
  it('a gated reverb holds a tail after each hit and shuts it at the gate time', () => {
    const render = (body) => renderSongSynth(
      scoreOf(`${body}\nexport default song({ bpm: 120, bars: 1, loop: false }, { a });`),
      { sampleRate: RATE },
    ).left;
    const dry = render('const a = sound("snare ~");');
    const gated = render('const a = sound("snare ~").gatedverb(0.8).gatetime(0.2);');
    const ms = (t) => Math.round(RATE * t / 1000);
    // Inside the gate the tail stays well above the dry snare's decay ...
    expect(peak(gated, ms(140), ms(180))).toBeGreaterThan(peak(dry, ms(140), ms(180)) * 3);
    // ... and once it closes the tail is gone, leaving no long wash in the shared room.
    expect(peak(gated, ms(320), ms(500))).toBeLessThan(peak(gated, ms(140), ms(180)) * 0.05);
    expect(gated.every(Number.isFinite)).toBe(true);
  });
});
