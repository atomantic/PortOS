import { describe, expect, it } from 'vitest';
import { compileSongSynth, SONG_SYNTH_LIMITS } from './songSynthLanguage.js';
import { validateSongSynthScore } from './songSynthScore.js';
import { arrangeScore } from './songSynthArrangement.js';
import { midiToSynthScore, synthDrumFor, synthPresetFor, synthScoreToMidi, synthScoreToMidiModel } from './songSynthMidi.js';
import { encodeMidiFile, parseMidiFile } from '../midiFile.js';
import { MUSIC_CODE_MAX } from '../musicCodeLimits.js';

const compile = (source) => {
  const checked = validateSongSynthScore(JSON.parse(JSON.stringify(compileSongSynth(source))));
  expect(checked.ok, checked.error).toBe(true);
  return checked.score;
};

// 100 BPM: a beat is 0.6s, a 16th 0.15s, a 4/4 bar 2.4s.
const BEAT = 0.6;
const fixture = () => parseMidiFile(encodeMidiFile({
  tempos: [{ timeSec: 0, bpm: 100 }],
  timeSignatures: [{ timeSec: 0, numerator: 4, denominator: 4 }],
  tracks: [
    { index: 0, name: 'Electric Piano', program: 4 },
    { index: 1, name: 'Kit', drums: true },
    { index: 2, name: 'Low', program: 33 },
  ],
  notes: [
    // A C major triad for a half note, then a quarter E5 and a slightly late 16th.
    ...[60, 64, 67].map((midi) => ({ track: 0, midi, startSec: 0, durationSec: 2 * BEAT, velocity: 0.8 })),
    { track: 0, midi: 76, startSec: 2 * BEAT, durationSec: BEAT, velocity: 0.8 },
    { track: 0, midi: 74, startSec: 3.25 * BEAT + 0.01, durationSec: BEAT / 4, velocity: 0.8 },
    // Kick on 1 and 3, snare on 2 and 4, a closed hat every eighth, in bar 2.
    ...[0, 2].map((beat) => ({ track: 1, midi: 36, startSec: (4 + beat) * BEAT, durationSec: 0.1, velocity: 1 })),
    ...[1, 3].map((beat) => ({ track: 1, midi: 38, startSec: (4 + beat) * BEAT, durationSec: 0.1, velocity: 1 })),
    ...Array.from({ length: 8 }, (_, i) => ({ track: 1, midi: 42, startSec: (4 + i / 2) * BEAT, durationSec: 0.05, velocity: 0.5 })),
    { track: 2, midi: 36, startSec: 4 * BEAT, durationSec: 4 * BEAT, velocity: 0.7 },
  ],
}));

describe('midiToSynthScore', () => {
  it('writes a module that compiles and validates, with drums, presets and quantized timing', () => {
    const result = midiToSynthScore(fixture(), { title: 'Imported "song"' });
    expect(result).toMatchObject({ bpm: 100, beats: 4, bars: 2, dropped: { notes: 0, parts: 0 } });
    expect(result.parts.map((p) => [p.name, p.preset])).toEqual([['Drums', 'drums'], ['Electric Piano', 'keys'], ['Low', 'bass']]);
    const score = compile(result.source);
    expect(score).toMatchObject({ title: 'Imported "song"', bpm: 100, bars: 2, beats: 4 });

    const lane = (name) => score.tracks.find((t) => t.name === name).layers.flatMap((l) => l.notes);
    const keys = lane('Electric Piano');
    expect(keys.filter((n) => n.t === 0).map((n) => [n.n, n.d])).toEqual([[60, 1.2], [64, 1.2], [67, 1.2]]);
    expect(keys.find((n) => n.n === 76)).toMatchObject({ t: 1.2, d: 0.6 });
    // 3.25 beats + 10ms snaps to the 16th at 3.25 beats.
    expect(keys.find((n) => n.n === 74).t).toBeCloseTo(3.25 * BEAT, 6);
    expect(keys.every((n) => n.s === 'sine')).toBe(true);

    const drums = lane('Drums');
    expect(drums.filter((n) => n.s === 'kick').map((n) => n.t)).toEqual([2.4, 3.6]);
    expect(drums.filter((n) => n.s === 'snare').map((n) => n.t)).toEqual([3, 4.2]);
    expect(drums.filter((n) => n.s === 'hat')).toHaveLength(8);
    expect(lane('Low')).toEqual([expect.objectContaining({ t: 2.4, n: 36, s: 'sawtooth' })]);
  });

  it('reads a transcription in real time at a supplied tempo and honors maxBars', () => {
    const parsed = fixture();
    const result = midiToSynthScore(parsed, { bpm: 50, maxBars: 1 });
    expect(result.bpm).toBe(50);
    // At 50 BPM the whole fixture fits the first 4/4 bar (4.8s); nothing is dropped.
    expect(result).toMatchObject({ bars: 1, dropped: { notes: 0 } });
    const capped = midiToSynthScore(parsed, { maxBars: 1 });
    expect(capped.bars).toBe(1);
    expect(capped.dropped.notes).toBe(13);
    expect(capped.parts.map((p) => p.name)).toEqual(['Electric Piano']);
  });

  it('stays inside the Synth limits for a dense, long file', () => {
    const tracks = Array.from({ length: 40 }, (_, index) => ({ index, name: `Part ${index}`, program: index }));
    const notes = [];
    for (const { index } of tracks) {
      for (let step = 0; step < 128 * 16; step += 1) {
        notes.push({ track: index, midi: 40 + ((step * 7 + index) % 40), startSec: step * 0.125, durationSec: 0.125, velocity: 0.7 });
        notes.push({ track: index, midi: 41 + ((step * 5 + index) % 40), startSec: step * 0.125, durationSec: 0.25, velocity: 0.7 });
      }
    }
    const result = midiToSynthScore(parseMidiFile(encodeMidiFile({ tempos: [{ timeSec: 0, bpm: 120 }], tracks, notes })));
    expect(result.source.length).toBeLessThanOrEqual(MUSIC_CODE_MAX);
    expect(result.dropped.parts).toBeGreaterThan(0);
    const score = compile(result.source);
    expect(score.tracks.length).toBeLessThanOrEqual(SONG_SYNTH_LIMITS.tracks);
    expect(score.tracks.reduce((sum, t) => sum + t.layers.length, 0)).toBeLessThanOrEqual(SONG_SYNTH_LIMITS.layers);
    expect(score.bars).toBe(128);
  });

  it('rejects files without notes and unknown grids', () => {
    expect(() => midiToSynthScore({ notes: [] })).toThrow(/no notes/);
    expect(() => midiToSynthScore(fixture(), { quantizeSubdivision: 5 })).toThrow(/Quantize/);
  });

  it('maps General MIDI drums and programs', () => {
    expect([35, 36, 38, 39, 42, 46, 49, 51, 56, 70, 82, 37].map(synthDrumFor))
      .toEqual(['kick', 'kick', 'snare', 'clap', 'hat', 'openhat', 'crash', 'ride', 'cowbell', 'shaker', 'shaker', 'rim']);
    expect([[0], [4], [12], [33], [48], [81], [89], [24], [null, 'bass'], [null, 'pitched']].map(([p, role]) => synthPresetFor(p, role)))
      .toEqual(['piano', 'keys', 'marimba', 'bass', 'pad', 'lead', 'pad', 'pluck', 'bass', 'piano']);
  });
});

describe('synthScoreToMidi', () => {
  const SONG = `import { note, song, sound } from "portos-synth";
const kick = sound("kick ~ snare ~");
const bass = note("c2 ~ g2 ~").sound("bass");
const lead = stack(note("e4 g4"), sound("~ hat"));
export default song({ title: "Export", bpm: 90, bars: 2 }, { kick, bass, lead });`;

  it('exports drums on channel 10 and pitched lanes with their timing and tempo', () => {
    const score = compile(SONG.replace('import { note, song, sound }', 'import { note, song, sound, stack }'));
    const parsed = parseMidiFile(synthScoreToMidi(score));
    expect(parsed.tempos).toEqual([{ timeSec: 0, bpm: 90 }]);
    expect(parsed.timeSignatures[0]).toMatchObject({ numerator: 4, denominator: 4 });
    const named = Object.fromEntries(parsed.tracks.map((t) => [t.name, t]));
    expect(named.kick).toMatchObject({ drums: true });
    expect(named.bass).toMatchObject({ drums: false, program: 33 });
    expect(named['lead drums']).toMatchObject({ drums: true });
    const notesOf = (name) => parsed.notes.filter((n) => n.track === named[name].index);
    expect(notesOf('kick').map((n) => [n.midi, Number(n.startSec.toFixed(3))])).toEqual([[36, 0], [38, 1.333], [36, 2.667], [38, 4]]);
    expect(notesOf('bass').map((n) => n.midi)).toEqual([36, 43, 36, 43]);
    expect(notesOf('lead').map((n) => n.midi)).toEqual([64, 67, 64, 67]);
  });

  it('writes an arranged score tempo ramp and meter changes', () => {
    const base = compile(SONG.replace('import { note, song, sound }', 'import { note, song, sound, stack }'));
    const arranged = arrangeScore(base, [
      { name: 'A', from: 0, to: 2, bpm: 90, endBpm: 120 },
      { name: 'B', from: 0, to: 1, beats: 3 },
    ]);
    const model = synthScoreToMidiModel(arranged);
    expect(model.tempos.map((t) => t.bpm)).toEqual([90, 120, 90]);
    expect(model.timeSignatures.map((m) => m.numerator)).toEqual([4, 3]);
    const parsed = parseMidiFile(synthScoreToMidi(arranged));
    expect(parsed.tempos.map((t) => t.bpm)).toEqual([90, 120, 90]);
    const lastKick = parsed.notes.filter((n) => n.midi === 36).at(-1);
    expect(lastKick.startSec).toBeCloseTo(arranged.barTimes[2], 3);
  });

  it('round-trips an imported MIDI file back to the same pitches', () => {
    const imported = compile(midiToSynthScore(fixture()).source);
    const back = parseMidiFile(synthScoreToMidi(imported));
    const pitched = back.notes.filter((n) => !back.tracks.find((t) => t.index === n.track).drums);
    expect(pitched.map((n) => n.midi).sort((a, b) => a - b)).toEqual([36, 60, 64, 67, 74, 76]);
  });
});
