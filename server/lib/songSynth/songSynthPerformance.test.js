import { expect, it } from 'vitest';
import { compileSongSynth } from './songSynthLanguage.js';
import { createSongSynthEngine, renderSongSynth, automationValue, interpolatedPeak } from './songSynthEngine.js';
import { validateStudioScore, writeStudio } from './songSynthStudio.js';
import { SONG_SYNTH_REFERENCE } from './songSynthReference.js';

const source = 'export default song({bpm:120,bars:2},{keys:note("c4 e4").sound("sine").gain(0.6)});';
const check = (patch, settings = {}) => validateStudioScore(compileSongSynth(source), writeStudio(source, {
  patches: [{ track: 'keys', layer: 0, ...patch }], ...settings,
}));
function render(patch, settings) {
  const checked = check(patch, settings);
  expect(checked.error).toBeUndefined();
  const { left, right } = renderSongSynth(checked.score, { sampleRate: 12000, seconds: 1.5 });
  expect(left.every(Number.isFinite) && right.every(Number.isFinite)).toBe(true);
  return Buffer.from(left.buffer);
}

it('meters both sides of the post-fader signal, including a muted hard-right lane', () => {
  const { score } = check({ voice: { pan: 1, sustain: 1, attack: 0 } });
  for (const level of [1, 0.5, 0]) {
    const engine = createSongSynthEngine(score, 12000, { levels: { keys: level } });
    const left = new Float32Array(1200);
    const right = new Float32Array(1200);
    engine.process(left, right, left.length);
    expect(Math.max(...left)).toBeLessThan(1e-6);
    expect(engine.trackPeaks[0]).toBeCloseTo(0.3 * 0.6 * level, 2);
    expect(Math.max(...right)).toBeCloseTo(engine.trackPeaks[0], 2);
  }
});

it('accepts the prompt example and keeps studio layers and indexed edits through arrangement', () => {
  const line = SONG_SYNTH_REFERENCE.split('\n').find((row) => row.startsWith('// @synth-studio'));
  const { score } = validateStudioScore(compileSongSynth(source), source + '\n' + line);
  expect(score.tracks[1].layers[0].notes[0]).toMatchObject({ t: 0, n: 60, p: { blend: 0.2 } });
  const result = check({ notes: { 0: { at: 0, pitch: 60, remove: true }, 4: { at: 0.15, pitch: 51, n: 53 } },
    add: [{ t: 0.15, n: 51, d: 0.25 }], group: 0, groove: { human: 0.01 }, table: [-1, 0, 1] },
  { groups: [{ width: 1 }], sections: [{ name: 'Start', from: 0, to: 1 }] });
  const layer = result.score.tracks[0].layers[0];
  expect(result.score.tracks[0].group).toBe(0);
  expect(layer.table).toEqual([-1, 0, 1]);
  expect(layer.notes[0]).toMatchObject({ n: 53, studioIndex: 4, anchor: { at: 0.15, pitch: 51 } });
  expect(layer.notes).toHaveLength(2);
});

it.each([
  { voice: { scoop: -2, scooptime: 0.16 } },
  { voice: { osc2: 'triangle', interval: 7, blend: 0.4, sync: 1, ring: 0.2 } },
  { voice: { ftype: 'band', lpf: 750, filter2: 'notch', cutoff2: 660, parallel: 0.5, drift: 0.4 } },
  { voice: { fm: 2.5, fmfeedback: 0.75 } },
  { voice: { velocity: 0.55, velcut: 4, velattack: 1, resonate: 0.3 } },
  { routes: [{ source: 'envelope', target: 'pitch', amount: 0.2 }] },
  { notes: { 0: { at: 0, pitch: 60, expression: { bend: { points: [[0, -2], [0.25, 0]] } } } } },
  { effects: { eqgain: -6, eqfreq: 330, threshold: -32, ratio: 4, midgain: -1, hall: 0.5 } },
  { automation: { gain: { points: [[0, 0.6], [0.4, 0.1]], shape: 'exp' } } },
  { groove: { human: 0.04, accent: 0.3, crescendo: -0.5 } },
])('changes the rendered waveform deterministically for %j', (patch) => {
  const changed = render(patch);
  expect(changed.equals(render({}))).toBe(false);
  expect(changed.equals(render(patch))).toBe(true);
});

it('automates at fractional bars and respects region and group boundaries', () => {
  const shape = { points: [[0, 1, 0.2], [0.5, 0]], shape: 'bezier', from: 1, to: 5, repeat: 1 };
  expect(automationValue(shape, 0, 9)).toBe(9);
  expect(automationValue(shape, 2.25, 9)).toBeCloseTo(0.65);
  expect(automationValue(shape, 3.75, 9)).toBe(0);
  expect(render({ group: 0 }, { groups: [{ volume: 0 }] }).every((v) => v === 0)).toBe(true);
  expect(render({ automation: { volume: { points: [[0, 0]] } } }).every((v) => v === 0)).toBe(true);
});

it('requires a local sample and plays sliced, reversed and granular audio', () => {
  const sample = { id: 'f'.repeat(64), start: 0.1, end: 0.9 };
  const { score } = check({ sample });
  const layer = score.tracks[0].layers[0];
  expect(() => renderSongSynth(score)).toThrow(/Relink/);
  layer.pcm = Float32Array.from({ length: 48000 }, (_, i) => i / 48000);
  const play = () => renderSongSynth(score, { sampleRate: 12000, seconds: 0.3 }).left;
  const first = play();
  layer.sample.reverse = true;
  expect(play()[500]).toBeGreaterThan(first[500] * 3);
  layer.sample.grain = 0.06;
  layer.sample.stretch = 2;
  expect(play().every(Number.isFinite)).toBe(true);
});

it.each([
  { sample: { id: '../clip.wav' } }, { sample: { id: 'f'.repeat(64), start: 0.9, end: 0.5 } },
  { routes: [{ source: 'mic', target: 'pitch', amount: 1 }] }, { table: [2, 0] },
  { automation: { blend: { points: [[0, 0.5], [0, 1]] } } }, { group: 1 },
  { automation: { volume: { shape: 'exp', points: [[0, 0]] } } },
  { notes: { 0: { at: 0, pitch: 60, expression: { pressure: { points: [[0, 3]] } } } } },
])('rejects unsafe or invalid studio edits %j', (patch) => {
  expect(check(patch).ok).toBe(false);
});

it('moves held notes across the stereo field, returns to the base pan and leaves the score unchanged', () => {
  const { score } = check({ voice: { pan: 0 }, automation: { pan: { from: 0.1, to: 0.3, points: [[0, 1]] } } });
  const original = JSON.stringify(score);
  const { left, right } = renderSongSynth(score, { sampleRate: 12000, seconds: 1 });
  expect(Math.max(...right.slice(0, 2000))).toBeLessThan(1e-6);
  expect(Math.max(...right.slice(3000, 6000))).toBeGreaterThan(0.05);
  expect(Math.max(...left.slice(3000, 6000))).toBeLessThan(1e-6);
  expect(Math.max(...right.slice(8000))).toBeLessThan(1e-6);
  expect(JSON.stringify(score)).toBe(original);
});

it('transposes a reprise and changes dynamics without changing the theme', () => {
  const { score } = check({}, { sections: [{ name: 'Theme', from: 0, to: 1 },
    { name: 'Answer', from: 0, to: 1, transpose: 12, dynamics: 0.5 }] });
  const notes = score.tracks[0].layers[0].notes;
  expect(notes.map((n) => n.n)).toEqual([60, 64, 72, 76]);
  expect(notes[2].p.velocity).toBe(0.5);
});

it('moves vowel resonances independently of the note and the starting vowel', () => {
  const voice = { vowel: 'u', voweltime: 0.25 };
  const fixed = render({ voice });
  const sweep = render({ voice: { ...voice, vowelto: 'e' } });
  expect(sweep.equals(fixed)).toBe(false);
  expect(sweep.equals(render({ voice: { ...voice, vowelto: 'e', throat: -4 } }))).toBe(false);
});

it('delays only the wet signal and controls the decay independently of room size', () => {
  const play = (send, delay, fade) => {
    const code = 'export default song({bpm:120,bars:1},{p:note("a4").legato(0.02).room(' + send + ').roompredelay(' + delay + ').roomfade(' + fade + ')});';
    const { score } = validateStudioScore(compileSongSynth(code), code);
    return renderSongSynth(score, { sampleRate: 12000, seconds: 1 }).left;
  };
  const dry = play(0, 0, 1);
  const onset = (wet) => wet.findIndex((v, i) => Math.abs(v - dry[i]) > 1e-6);
  const instant = play(1, 0, 3);
  expect(onset(instant)).toBeGreaterThan(0);
  expect(onset(play(1, 0.1, 3)) - onset(instant)).toBe(1200);
  const tail = (wet) => wet.slice(-2400).reduce((sum, v) => sum + v * v, 0);
  expect(tail(instant)).toBeGreaterThan(100 * tail(play(1, 0, 0.25)));
});

it('catches peaks between samples on a phase-offset quarter-rate tone', () => {
  const peak = (truePeak) => {
    const { score } = check({ voice: { gain: 4, sustain: 1 }, table: [1, 1, -1, -1],
      notes: { 0: { at: 0, pitch: 60, n: 69 + 12 * Math.log2(12000 / 440) } } },
    { master: { truePeak, ceiling: -3, gain: 2 } });
    const { left } = renderSongSynth(score, { sampleRate: 48000, seconds: 0.1 });
    return left.reduce((max, v, i) => Math.max(max, Math.abs(v), interpolatedPeak(left, i - 11)), 0);
  };
  const ceiling = 10 ** (-3 / 20);
  expect(peak(false)).toBeGreaterThan(ceiling * 1.2);
  expect(peak(true)).toBeLessThanOrEqual(ceiling);
  expect(peak(true)).toBeGreaterThan(ceiling * 0.85);
});

function synthAudio(parts) {
  const code = 'export default song({bpm:120,bars:1},{' + parts + '});';
  const checked = validateStudioScore(compileSongSynth(code), code);
  expect(checked.error).toBeUndefined();
  const audio = renderSongSynth(checked.score, { sampleRate: 16000, seconds: 1 });
  expect(audio.left.every(Number.isFinite) && audio.right.every(Number.isFinite)).toBe(true);
  return audio;
}

const energy = (samples) => samples.reduce((sum, value) => sum + value * value, 0);

it('vocodes from a silent pre-fader lane in either track order and rejects missing or self routing', () => {
  const carrier = 'keys:note("c3").sound("sawtooth").vocode("speech")';
  const speech = 'speech:note("a3 e3").sound("sawtooth").vowel("i a").onset("s t").volume(0)';
  const wet = synthAudio(carrier + ',' + speech).left;
  expect(energy(wet)).toBeGreaterThan(0.1);
  expect(synthAudio(speech + ',' + carrier).left).toEqual(wet);
  expect(energy(synthAudio(carrier + ',' + speech + '.gain(0)').left)).toBe(0);
  expect(synthAudio(carrier + ',' + speech.replace('i a', 'o e')).left).not.toEqual(wet);
  expect(check({ vocodeBy: 'missing' }).ok).toBe(false);
  expect(check({ vocodeBy: 'keys' }).ok).toBe(false);
  expect(check({ vocodeBy: null }).ok).toBe(true);
});

it('places the onset and coda at opposite ends of the note and repeats deterministically', () => {
  const voice = 'v:note("a3 a3").sound("sawtooth").vowel("o")';
  const plain = synthAudio(voice).left;
  const syllable = voice + '.onset("sh").coda("n")';
  const spoken = synthAudio(syllable).left;
  expect(spoken).toEqual(synthAudio(syllable).left);
  expect(spoken.slice(0, 900)).not.toEqual(plain.slice(0, 900));
  expect(spoken.slice(7000, 9000)).toEqual(plain.slice(7000, 9000));
  expect(spoken.slice(-900)).not.toEqual(plain.slice(-900));
});

it('excites distinct decaying materials and sustains a reed', () => {
  const modes = ['metal', 'wood', 'glass', 'skin'].map((material) =>
    synthAudio('v:note("d4").sound("modal").material("' + material + '").ringtime(0.4)').left);
  for (const samples of modes) {
    expect(energy(samples.slice(0, 2000))).toBeGreaterThan(1);
    expect(energy(samples.slice(-2000))).toBeLessThan(0.00001);
  }
  expect(new Set(modes.map((samples) => energy(samples))).size).toBe(4);
  const reed = synthAudio('v:note("d4").sound("reed").bore(0.3).breath(0.2)').left;
  expect(energy(reed.slice(-2000))).toBeGreaterThan(0.1);
});

it('reconstructs neutral bands, folds bass independently and drives layer and group signals', () => {
  const neutral = render({});
  expect(render({ effects: { lowwidth: 1, midwidth: 1, highdrive: 0 } })).toEqual(neutral);
  const side = (note) => {
    const { left, right } = synthAudio('v:note("' + note + '").sound("sine").pan(0).lowwidth(0).lowcross(400)');
    return energy(left.map((v, i) => v - right[i]));
  };
  expect(side('c2')).toBeLessThan(side('c7') / 10);
  const effects = { middrive: 0.8 };
  const driven = render({ effects });
  expect(driven).not.toEqual(neutral);
  for (const key of ['bias', 'sag', 'wander']) expect(render({ effects: { ...effects, [key]: 0.5 } })).not.toEqual(driven);
  expect(render({ group: 0 }, { groups: [effects] })).not.toEqual(neutral);
});

it('previews an overlay without restarting voices or changing the saved mix', () => {
  const { score } = check({});
  const engine = createSongSynthEngine(score, 12000);
  const left = new Float32Array(1200);
  const advance = () => engine.process(left, new Float32Array(left.length), left.length);
  advance();
  expect(energy(left)).toBeGreaterThan(0.1);
  engine.setRemix('keys', 0, { volume: 0, delay: 0.3, middrive: 0.5 });
  advance();
  // The master still holds 96 frames from before the fader move.
  expect(energy(left.slice(0, 96))).toBeGreaterThan(0);
  expect(energy(left.slice(96))).toBe(0);
  engine.setRemix('keys', 0, null);
  advance();
  expect(energy(left)).toBeGreaterThan(0.1);
  expect(engine.position()).toBeCloseTo(0.3);
  expect(score.tracks[0].layers[0].bus).toEqual({});
});

it('shapes the master after reverb and schedules moves against the performed tempo', () => {
  const parts = { effects: { room: 0.6 }, voice: { pan: 0 } };
  const original = render(parts);
  expect(render(parts, { master: { lowtrim: 0, midtrim: 0, hightrim: 0, lowwidth: 1 } })).toEqual(original);
  const { score } = check(parts, {
    sections: [{ name: 'Fast', from: 0, to: 2, bpm: 240 }],
    master: { lowwidth: 0, midwidth: 0, highwidth: 0, automation: { volume: { from: 1, points: [[0, 0]] } } },
  });
  const { left, right } = renderSongSynth(score, { sampleRate: 12000 });
  expect(energy(left.slice(9000, 12000))).toBeGreaterThan(0.01);
  expect(left).toEqual(right);
  expect(energy(left.slice(12300))).toBe(0);
  expect(check({}, { master: { automation: { volume: { points: [[0, 3]] } } } }).ok).toBe(false);
  expect(check({}, { master: { automation: { duck: { points: [[0, 1]] } } } }).ok).toBe(false);
});

it('bounds master band trims and applies the same gain at the part, group or master', () => {
  const parts = 'v:note("c2").sound("sine")';
  const code = 'export default song({bpm:120,bars:1,master:{lowtrim:-60,lowcross:600}},{' + parts + '});';
  const { score } = validateStudioScore(compileSongSynth(code), code);
  expect(score.master.lowtrim).toBe(-18);
  const trimmed = renderSongSynth(score, { sampleRate: 16000, seconds: 1 }).left;
  expect(energy(trimmed)).toBeLessThan(energy(synthAudio(parts).left) * 0.05);
  const tone = { lowtrim: -3, midtrim: 2, hightrim: -4 };
  expect(render({ effects: tone })).toEqual(render({}, { master: tone }));
  expect(render({ group: 0 }, { groups: [tone] })).toEqual(render({}, { master: tone }));
});

it('configures dry layers on first touch and matches the same offline effects', () => {
  const effects = { buslpf: 430, bushpf: 60, phaser: 0.4, chorus: 0.45, eqgain: -3, hall: 0.5, wow: 0.2, evolve: 0.3, transient: 0.4 };
  const take = (live, baked) => {
    const engine = createSongSynthEngine(check({ effects: baked }).score, 12000);
    if (live) engine.setRemix('keys', 0, live);
    const left = new Float32Array(12000);
    engine.process(left, new Float32Array(left.length), left.length);
    expect(left.every(Number.isFinite)).toBe(true);
    return Buffer.from(left.buffer);
  };
  const live = take(effects);
  expect(live).toEqual(take(null, effects));
  expect(live.equals(take())).toBe(false);
});

it('supports named wet groups and rejects malformed mappings and punches', () => {
  const target = { track: 'keys', layer: 0, key: 'buslpf', low: 8000, high: 300 };
  const macros = [{ name: 'Close', targets: [target] }];
  const groups = [{ name: 'Keys', automation: { hall: { points: [[0, 0.4]] }, room: { points: [[0, 0.2]] } } }];
  expect(render({ group: 0 }, { groups, macros })).toEqual(render({ group: 0 }, { groups: [{ hall: 0.4, room: 0.2 }] }));
  expect(check({}, { macros }).score.macros).toEqual(macros);
  for (const invalid of [{ track: 'missing' }, { low: -1 }, { layer: 1 }, { key: 'cut' }]) {
    expect(check({}, { macros: [{ name: 'Bad', targets: [{ ...target, ...invalid }] }] }).ok).toBe(false);
  }
  expect(check({ punches: [{ key: 'volume', from: 1, to: 2, points: [[0, 1], [2, 0]] }] }).ok).toBe(false);
  expect(check({}, { groups: [{ automation: { vocoder: { points: [[0, 0]] } } }] }).ok).toBe(false);
});

it('distinguishes beat from bar echo timing across a meter change', () => {
  const settings = { sections: [{ name: 'Intro', from: 0, to: 1, bpm: 240 }, { name: 'Turn', from: 1, to: 2, bpm: 240, beats: 3 }] };
  const echo = (unit, amount) => render({ effects: { delay: 0.6 }, echo: { unit, amount } }, settings);
  const beats = echo('beat', 0.5);
  const bars = echo('bar', 0.125);
  expect(beats).toEqual(render({ effects: { delay: 0.6, delaytime: 0.125 } }, settings));
  expect(beats.subarray(0, 11800 * 4)).toEqual(bars.subarray(0, 11800 * 4));
  expect(beats.equals(bars)).toBe(false);
  expect(check({ echo: { unit: 'bar', amount: 0 } }).ok).toBe(false);
});

it('leaves a dry signal untouched before the first filter punch', () => {
  const dry = render({});
  const cut = render({ punches: [{ key: 'buslpf', from: 0.5, to: 0.7, points: [[0, 120]] }] });
  expect(cut.subarray(0, 12000 * 4)).toEqual(dry.subarray(0, 12000 * 4));
  expect(cut.equals(dry)).toBe(false);
});

it('preserves stereo reverb sends and shapes tails with mod, lowcut and shimmer on room and hall', () => {
  const play = (opts) => {
    const code = `export default song({bpm:120,bars:1,${opts}},{p:note("c2").legato(0.1).pan(0).room(0.7).hall(0.5)});`;
    const checked = validateStudioScore(compileSongSynth(code), code);
    expect(checked.ok).toBe(true);
    return renderSongSynth(checked.score, { sampleRate: 12000, seconds: 1 });
  };
  const base = play('room:{size:0.7,damp:0.3},hall:{size:0.9,damp:0.25}');
  expect(energy(base.left)).toBeGreaterThan(energy(base.right));
  const cut = play('room:{size:0.7,damp:0.3,lowcut:900},hall:{size:0.9,damp:0.25,lowcut:900}');
  expect(energy(cut.right)).toBeLessThan(energy(base.right) * 0.6);
  const lush = play('room:{size:0.7,damp:0.3,mod:0.6,shimmer:0.4},hall:{size:0.9,damp:0.25,mod:0.5,shimmer:0.45}');
  expect(lush.left.every(Number.isFinite) && lush.right.every(Number.isFinite)).toBe(true);
  expect(Buffer.from(lush.left.buffer).equals(Buffer.from(base.left.buffer))).toBe(false);
});

it('supports language .route(), .echo(), keytrack, vibdelay, lfodelay, detune2, second EQ band and stereo delay', () => {
  const mk = (extra) => synthAudio(`v:note("c3 c6").sound("pulse").pw(0.4).lpf(800).osc2("sawtooth").blend(0.3)${extra}`);
  const plain = mk('');
  for (const mod of [
    '.route("lfo","pw",0.4).modrate(4)',
    '.route("envelope","resonance",0.4)',
    '.route("envelope","drive",0.5)',
    '.keytrack(1)',
    '.detune2(0.15)',
    '.vib(5,0.4).vibdelay(0.5)',
    '.route("lfo","filter",0.5).lfodelay(0.4)',
    '.eq2freq(2400).eq2gain(6).eq2q(1.5)',
  ]) {
    const out = mk(mod);
    expect(Buffer.from(out.left.buffer).equals(Buffer.from(plain.left.buffer))).toBe(false);
  }
  const stereo = synthAudio('v:note("c4 ~").pan(0).delay(0.6,0.1,0.4).delayping(0).delaytone(0.8)');
  const pingpong = synthAudio('v:note("c4 ~").pan(0).delay(0.6,0.1,0.4).delayping(1).delaytone(0.2)');
  expect(energy(stereo.right)).toBeLessThan(1e-6);
  expect(energy(pingpong.right)).toBeGreaterThan(0.001);

  const echoed = 'export default song({bpm:120,bars:1},{v:note("c4").delay(0.5).echo("beat",0.75)});';
  const checked = validateStudioScore(compileSongSynth(echoed), echoed);
  expect(checked.ok).toBe(true);
  expect(checked.score.tracks[0].layers[0].echo).toEqual({ unit: 'beat', amount: 0.75 });
});

it('band-limits custom wavetables of 8+ samples and supports live group remix macros', () => {
  const sawTable = Array.from({ length: 32 }, (_, i) => (i / 16) - 1);
  const high = check({ table: sawTable, notes: { 0: { at: 0, pitch: 60, n: 108 } } });
  expect(high.ok).toBe(true);
  const { left } = renderSongSynth(high.score, { sampleRate: 12000, seconds: 0.25 });
  expect(left.every(Number.isFinite)).toBe(true);
  expect(energy(left)).toBeGreaterThan(0.01);

  const groupMacro = [{ name: 'Bus', targets: [{ group: 0, key: 'buslpf', low: 300, high: 6000 }] }];
  const withGroup = check({ group: 0 }, { groups: [{ name: 'Keys' }], macros: groupMacro });
  expect(withGroup.ok).toBe(true);
  expect(withGroup.score.macros).toEqual(groupMacro);
  expect(check({ group: 0 }, { groups: [{ name: 'Keys' }], macros: [{ name: 'Bad', targets: [{ group: 1, key: 'buslpf', low: 300, high: 6000 }] }] }).ok).toBe(false);

  const engine = createSongSynthEngine(withGroup.score, 12000);
  const bufL = new Float32Array(1200);
  const bufR = new Float32Array(1200);
  engine.process(bufL, bufR, bufL.length);
  expect(energy(bufL)).toBeGreaterThan(0.1);
  engine.setGroupRemix(0, { volume: 0 });
  engine.process(bufL, bufR, bufL.length);
  expect(energy(bufL.slice(96))).toBe(0);
  engine.setGroupRemix(0, null);
  engine.process(bufL, bufR, bufL.length);
  expect(energy(bufL)).toBeGreaterThan(0.1);
});

it('keeps FDN shimmer centered at +1 octave without runaway and blocks asymmetric saturation DC', () => {
  const mkHall = (shimmer, fade = 5, damp = 0.15, bars = 2) => {
    const code = `export default song({bpm:120,bars:${bars},hall:{size:0.92,damp:${damp},predelay:0.02,fade:${fade},mod:0,lowcut:120,shimmer:${shimmer}}},{p:note("c4 ~ ~ ~").sound("sine").adsr(0.005,0.35,0.8,0.1).legato(0.9).gain(0.7).hall(1)});`;
    const checked = validateStudioScore(compileSongSynth(code), code);
    expect(checked.ok).toBe(true);
    return renderSongSynth(checked.score, { sampleRate: 24000 });
  };
  const dryHall = mkHall(0);
  const wetHall = mkHall(0.5);
  const start = 19200;
  const len = 8192;
  const bandEnergy = (buf, freq) => {
    let re = 0; let im = 0;
    for (let i = 0; i < len; i += 1) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / len);
      const x = buf[start + i] * w;
      const a = (2 * Math.PI * freq * i) / 24000;
      re += x * Math.cos(a); im -= x * Math.sin(a);
    }
    return Math.hypot(re, im) / len;
  };
  // Compare centered octave-up band (C5 ≈ 523.25 Hz) against shimmer=0.
  const octPeak = (buf) => Math.max(bandEnergy(buf, 520), bandEnergy(buf, 523.25), bandEnergy(buf, 526));
  expect(octPeak(wetHall.left)).toBeGreaterThan(octPeak(dryHall.left) * 10);

  // Max shimmer + max fade + zero damping must stay finite and decay rather than self-oscillate.
  const maxShim = mkHall(0.7, 12, 0, 5);
  expect(maxShim.left.every(Number.isFinite)).toBe(true);
  expect(energy(maxShim.left.slice(-24000))).toBeLessThan(energy(maxShim.left.slice(24000, 48000)) * 2);

  // Asymmetric bias + wander saturation must not leak DC offset into output.
  const dcAudio = synthAudio('v:note("a3").sound("sine").adsr(0.01,0.1,1,0.05).gain(0.7).middrive(0.5).bias(0.3).wander(0.2)');
  const steady = dcAudio.left.slice(3200, 14400);
  const mean = steady.reduce((acc, v) => acc + v, 0) / steady.length;
  expect(Math.abs(mean)).toBeLessThan(0.0002);
});

it('supports pulse on osc2, mix-group sidechain ducking, offline muted-track fast-path and named curve errors', () => {
  const pulse2 = synthAudio('v:note("c3").sound("sawtooth").osc2("pulse").blend(0.5).pw(0.25)');
  const square2 = synthAudio('v:note("c3").sound("sawtooth").osc2("square").blend(0.5).pw(0.25)');
  expect(Buffer.from(pulse2.left.buffer).equals(Buffer.from(square2.left.buffer))).toBe(false);

  // Mix-group sidechain ducking driven by kick (even when kick is muted in an offline stem render).
  const src = 'export default song({bpm:120,bars:1},{kick:sound("kick*4").gain(0.9),pad:note("c3").sound("sawtooth").legato(1).gain(0.5)});';
  const duckedCode = writeStudio(src, {
    groups: [{ name: 'Synths', duck: 0.9, duckrelease: 0.5, duckBy: 'kick' }],
    patches: [{ track: 'pad', layer: 0, group: 0 }],
  });
  const unduckedCode = writeStudio(src, {
    groups: [{ name: 'Synths' }],
    patches: [{ track: 'pad', layer: 0, group: 0 }],
  });
  const ducked = validateStudioScore(compileSongSynth(duckedCode), duckedCode);
  const unducked = validateStudioScore(compileSongSynth(unduckedCode), unduckedCode);
  expect(ducked.ok).toBe(true);
  expect(unducked.ok).toBe(true);
  const soloDucked = renderSongSynth(ducked.score, { sampleRate: 12000, seconds: 1, levels: { kick: 0, pad: 1 } });
  const soloUnducked = renderSongSynth(unducked.score, { sampleRate: 12000, seconds: 1, levels: { kick: 0, pad: 1 } });
  expect(energy(soloDucked.left)).toBeLessThan(energy(soloUnducked.left) * 0.65);

  // Offline fast-path must match live engine output when kick is muted.
  const live = createSongSynthEngine(ducked.score, 12000, { levels: { kick: 0, pad: 1 }, offline: false });
  const liveL = new Float32Array(12000);
  live.process(liveL, new Float32Array(12000), 12000);
  expect(energy(soloDucked.left)).toBeCloseTo(energy(liveL), 3);

  // Reject unknown group duckBy source.
  const badDuck = writeStudio(src, { groups: [{ name: 'Bad', duck: 0.5, duckBy: 'missing' }] });
  expect(validateStudioScore(compileSongSynth(badDuck), badDuck).ok).toBe(false);

  // Descriptive curve validation error names the offending path and expected shape.
  const badExpr = check({ notes: { 0: { at: 0, pitch: 60, expression: { bend: [[0, 0], [1, 0]] } } } });
  expect(badExpr.ok).toBe(false);
  expect(badExpr.error).toContain('expression.bend');
  expect(badExpr.error).toContain('{ points:');
});
