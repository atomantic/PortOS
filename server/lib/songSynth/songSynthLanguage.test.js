import { describe, expect, it } from 'vitest';
import { compileSongSynth, noteNumber, signalAt } from './songSynthLanguage.js';

const compile = (body, options = '{ bpm: 120, bars: 2 }') => compileSongSynth(`${body}\nexport default song(${options}, { a });`);
const notesOf = (score, track = 0, layer = 0) => score.tracks[track].layers[layer].notes;
const starts = (score) => notesOf(score).map((note) => note.t);

describe('song language notation', () => {
  it('splits a bar into equal steps, with rests, groups and held steps', () => {
    const score = compile('const a = note("c3 ~ [e3 g3] a3@2 _");');
    // 120 BPM in 4/4: a bar is 2 s; six weighted units (1+1+1+3) per bar.
    const bar = notesOf(score).filter((note) => note.t < 2);
    expect(bar.map((note) => [note.n, +note.t.toFixed(4), +note.d.toFixed(4)])).toEqual([
      [48, 0, 0.3333], [52, 0.6667, 0.1667], [55, 0.8333, 0.1667], [57, 1, 1],
    ]);
  });

  it('alternates <a b> per bar and inside a repeat', () => {
    expect(notesOf(compile('const a = note("<c3 d3>");')).map((note) => note.n)).toEqual([48, 50]);
    expect(notesOf(compile('const a = note("<c3 d3>*2");')).map((note) => note.n)).toEqual([48, 50, 48, 50]);
  });

  it('repeats, replicates, stacks and spreads hits evenly', () => {
    expect(starts(compile('const a = sound("kick*4");', '{ bpm: 120, bars: 1 }'))).toEqual([0, 0.5, 1, 1.5]);
    expect(starts(compile('const a = sound("kick!2 snare");', '{ bpm: 120, bars: 1 }')).length).toBe(3);
    expect(notesOf(compile('const a = note("[c3,e3,g3]");', '{ bpm: 120, bars: 1 }')).map((note) => note.n)).toEqual([48, 52, 55]);
    expect(starts(compile('const a = sound("hat(3,8)");', '{ bpm: 120, bars: 1 }'))).toEqual([0, 0.75, 1.5]);
  });

  it('reads note names, accidentals and bare MIDI numbers', () => {
    expect([noteNumber('c4'), noteNumber('f#2'), noteNumber('bb3'), noteNumber('a'), noteNumber('60')]).toEqual([60, 42, 58, 57, 60]);
    expect(() => noteNumber('h3')).toThrow(/not a note/);
  });
});

describe('song language parts', () => {
  it('quantizes pitches, applies groove templates and chooses nearby inversions', () => {
    expect(notesOf(compile('const a = note("c#4 f#4").scale("c", "major");')).slice(0, 2).map((n) => n.n)).toEqual([60, 65]);
    expect(starts(compile('const a = sound("hat*8").groove("shuffle");'))[1]).toBeCloseTo(1 / 3);
    expect(starts(compile('const a = sound("hat*16").groove("mpc");'))[1]).toBeCloseTo(0.145);
    expect(starts(compile('const a = sound("clap").groove("late");'))[0]).toBeCloseTo(0.022);
    expect(notesOf(compile('const a = chord("<C C#>").voicelead();')).map((n) => n.n)).toEqual([52, 55, 60, 53, 56, 61]);
    expect(() => compile('const a = note("c3").mod("env", "amp", 1);')).toThrow(/Unsupported modulation/);
  });

  it('voices chords near an anchor, plays their roots, and arpeggiates', () => {
    const voiced = compile('const a = chord("<Am7 Fmaj7>").voicing("c4");');
    expect(notesOf(voiced).every((note) => note.n > 48 && note.n <= 60)).toBe(true);
    expect(notesOf(compile('const a = chord("<Am7 C/E>").rootNotes(2);')).map((note) => note.n)).toEqual([45, 40]);
    const arp = compile('const a = chord("Am").arp("0 1 2 3");', '{ bpm: 120, bars: 1 }');
    expect(notesOf(arp).map((note) => note.n)).toEqual([57, 60, 64, 69]);
  });

  it('limits a part to its bars, takes a rhythm, and shifts pitch per bar', () => {
    expect(starts(compile('const a = sound("kick*2").during("1-2");'))).toEqual([2, 3]);
    expect(starts(compile('const a = note("c3").struct("x ~ x x");', '{ bpm: 120, bars: 1 }'))).toEqual([0, 1, 1.5]);
    expect(notesOf(compile('const a = note("c3").add("<0 7>");')).map((note) => note.n)).toEqual([48, 55]);
  });

  it('reads per-note settings from numbers, notation and signals, inside their ranges', () => {
    const score = compile('const a = note("c3*4").gain("1 0.5").lpf(sine.exp(200, 3200)).pan(7);', '{ bpm: 120, bars: 1 }');
    const values = notesOf(score).map((note) => note.p);
    expect(values.map((p) => p.gain)).toEqual([1, 1, 0.5, 0.5]);
    expect(values[0].lpf).toBeCloseTo(200);
    expect(values[2].lpf).toBeCloseTo(3200);
    expect(values[0].pan).toBe(1);
  });

  it('keeps whole-part effects as moving signals and names the ducking track', () => {
    const score = compile('const a = note("c3").buslpf(saw.exp(300, 6000).slow(8)).delay(0.3).delaysync(1 / 4).duck(0.6, 0.2, "drums");');
    const { bus } = score.tracks[0].layers[0];
    expect(bus.buslpf).toMatchObject({ shape: 'saw', period: 8, low: 300, high: 6000, exp: true });
    expect(bus).toMatchObject({ delay: 0.3, delaytime: 0.5, duck: 0.6, duckrelease: 0.2, duckBy: 'drums' });
    expect(bus.delaysync).toBeUndefined();
    expect(signalAt(bus.buslpf, 4)).toBeCloseTo(Math.sqrt(300 * 6000));
  });

  it('gives each stacked part its own notes and groups tracks by intensity', () => {
    const score = compileSongSynth(`
      const drums = stack(sound("kick*4"), sound("~ clap ~ clap"));
      const lead = note("c4");
      export default song({ bpm: 100, bars: 1 }, { drums, 0.5: { lead } });`);
    expect(score.tracks.map((track) => [track.name, track.intensity, track.layers.length])).toEqual([['drums', undefined, 2], ['lead', 0.5, 1]]);
  });

  it('reports the bars a whole track plays in, and nothing when its parts differ', () => {
    const score = compileSongSynth(`
      const whole = sound("kick*4");
      const windowed = stack(sound("hat*8"), sound("~ clap")).during("0-1 2-4");
      const mixed = stack(sound("hat*8").during("0-1"), sound("~ clap"));
      export default song({ bpm: 100, bars: 4 }, { whole, windowed, mixed });`);
    expect(score.tracks.map((track) => track.windows)).toEqual([[[0, 4]], [[0, 1], [2, 4]], undefined]);
  });

  it('compiles the same source to the same score', () => {
    const source = 'const a = sound("hat*16?").humanize(0.5).prob(0.7);';
    expect(compile(source)).toEqual(compile(source));
  });
});

describe('songs written for Walzer', () => {
  it('loosens timing and level with nudge, accent and postgain, the same way on every compile', () => {
    const tight = compile('const a = sound("hat*4");', '{ bpm: 120, bars: 1 }');
    const source = 'const feel = (p, t, v, o) => p.nudge(rand.seed(o).range(0, t)).accent(rand.seed(o + 0.53).range(1 - v, 1));\nconst a = feel(sound("hat*4"), 0.02, 0.4, 3).postgain(0.5);';
    const loose = compile(source, '{ bpm: 120, bars: 1 }');
    const moved = starts(loose).map((time, index) => time - starts(tight)[index]);
    expect(moved.every((shift) => shift >= 0 && shift <= 0.02 + 1e-9)).toBe(true);
    expect(new Set(moved.map((shift) => shift.toFixed(5))).size).toBeGreaterThan(1);
    expect(notesOf(loose).every((note) => note.p.velocity >= 0.3 - 1e-9 && note.p.velocity <= 0.5 + 1e-9)).toBe(true);
    expect(compile(source)).toEqual(compile(source));
  });

  it('plays named instruments and drum names as built-in sounds with their preset settings', () => {
    const score = compile('const a = stack(note("c4").sound("grand").decay(3), sound("kick808 ht:2 rimclick -"), note("c3").sound("tubularBells").speed(2));', '{ bpm: 120, bars: 1 }');
    const [piano, drums, bells] = score.tracks[0].layers.map((layer) => layer.notes);
    expect(piano[0]).toMatchObject({ s: 'sine', p: { fm: 2.2, decay: 3, sustain: 0 } });
    expect(drums.map((note) => [note.s, note.p?.tune])).toEqual([['kick', -4], ['tom', 5], ['rim', undefined]]);
    expect(bells[0]).toMatchObject({ s: 'sine', n: 60 });
  });

  it('maps effect names it shares with other engines onto its own effects', () => {
    const score = compile('const a = note("c3").shape(0.3).transient(0.5).cut(2).bus(3).vib("5:0.2").phaser(0.5, 0.7).delay(0.3, 0.25, 0.5).gate(0.5).roomdim(900).roompredelay(0.02);', '{ bpm: 120, bars: 1 }');
    const { bus, notes } = score.tracks[0].layers[0];
    expect(bus).toMatchObject({ saturate: 0.3, transient: 0.5, cut: 2, phaser: 0.7, phaserrate: 0.5, delay: 0.3, delaytime: 0.25, delayfeedback: 0.5 });
    expect(notes[0].p).toMatchObject({ vibrate: 5, vibrato: 0.2 });
    expect(notes[0].d).toBeCloseTo(1);
  });

  it('applies each to every track, reads the master stage, part intensity and the reverb shape parts ask for', () => {
    const score = compileSongSynth(`
      const hall = (x) => x.roomsize(4).roomlp(2000).room(0.4);
      const kick = sound("kick*4");
      const lead = note("c4").intensity(0.6);
      export default song({ bpm: 100, bars: 1, each: hall, master: { gain: 0.9, ceiling: -1, compressor: { threshold: -12, ratio: 4 } } }, { kick, lead });`);
    expect(score.tracks.map((track) => [track.name, track.intensity, track.layers[0].bus.room])).toEqual([['kick', undefined, 0.4], ['lead', 0.6, 0.4]]);
    expect(score.master).toEqual({ gain: 0.9, ceiling: -1, compressor: { threshold: -12, ratio: 4, attack: 0.01, release: 0.15, knee: 6, makeup: 0 } });
    expect(score.room).toEqual({ size: 0.5, damp: 0.75 });
    expect(() => compile('const a = note("c3");', '{ bpm: 120, bars: 1, each: 3 }')).toThrow(/each is a function/);
  });
});

describe('song language errors', () => {
  it('names the line of a failing call and of bad notation', () => {
    expect(() => compileSongSynth('const a = note("c3");\nconst b = a.revreb(1);\nexport default song({ bpm: 120, bars: 1 }, { a });'))
      .toThrow(/^Line 2: .*revreb is not a function/);
    expect(() => compile('const a = note("c3 [e3");')).toThrow(/^Line 1: Notation "c3 \[e3": missing "\]"/);
  });

  it('refuses unknown sounds, other imports, and a module without a song', () => {
    expect(() => compile('const a = sound("banjo");')).toThrow(/"banjo" is not a sound/);
    expect(() => compileSongSynth('import fs from "fs";\nexport default 1;')).toThrow(/other imports and exports are not supported|can only import/);
    expect(() => compileSongSynth('import { note } from "left-pad";\nexport default 1;')).toThrow(/can only import from "portos-synth"/);
    expect(() => compileSongSynth('const a = 1;')).toThrow(/must end with: export default song/);
    expect(() => compile('const a = note("c3");', '{ bpm: 5, bars: 1 }')).toThrow(/bpm is a number from 30 to 300/);
  });
});
