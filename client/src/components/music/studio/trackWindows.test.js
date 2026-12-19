// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { dragTrackWindow, formatTrackWindows, parseTrackWindows, writeTrackWindows } from './trackWindows';

const SONG = `import { note, song, sound } from "portos-synth";
const kick = sound("kick*4").gain(0.9); // four on the floor

// The bass line.
const bass = note("c2*8")
  .during("0-4 8-12").lpf(600);
const lead = stack(note("c4").during('2-3'), note("e4"));
export default song({ bpm: 120, bars: 16 }, { kick, bass, lead, hat: sound("hat*8") });
`;

describe('track windows', () => {
  it('reads and writes the bar-window text', () => {
    expect(parseTrackWindows('0-4, 8-12.5')).toEqual([[0, 4], [8, 12.5]]);
    expect(parseTrackWindows('4-2')).toBeNull();
    expect(parseTrackWindows('verse')).toBeNull();
    expect(formatTrackWindows([[0, 4], [8, 12.5]])).toBe('0-4 8-12.5');
  });

  it('moves a window in whole bars, inside the song and up to its neighbors', () => {
    const windows = [[0, 4], [8, 12]];
    expect(dragTrackWindow(windows, 0, 'move', 2.4, 16)).toEqual([[2, 6], [8, 12]]);
    expect(dragTrackWindow(windows, 0, 'move', 9, 16)).toEqual([[4, 8], [8, 12]]);
    expect(dragTrackWindow(windows, 1, 'move', 20, 16)).toEqual([[0, 4], [12, 16]]);
    expect(dragTrackWindow(windows, 0, 'move', -3, 16)).toBe(windows);
  });

  it('resizes one edge, never shorter than a bar and never over a neighbor', () => {
    const windows = [[0, 4], [8, 12]];
    expect(dragTrackWindow(windows, 0, 'end', 2, 16)).toEqual([[0, 6], [8, 12]]);
    expect(dragTrackWindow(windows, 0, 'end', 30, 16)).toEqual([[0, 8], [8, 12]]);
    expect(dragTrackWindow(windows, 1, 'start', 9, 16)).toEqual([[0, 4], [11, 12]]);
    expect(dragTrackWindow(windows, 1, 'start', -9, 16)).toEqual([[0, 4], [4, 12]]);
  });

  it('rewrites the track\'s own during() and leaves the rest of the code alone', () => {
    const next = writeTrackWindows(SONG, 'bass', [[0, 4], [8, 12]], [[2, 6], [8, 12]], 16);
    expect(next).toBe(SONG.replace('"0-4 8-12"', '"2-6 8-12"'));
  });

  it('adds during() to a whole-song track declared as a statement, before its trailing comment', () => {
    const next = writeTrackWindows(SONG, 'kick', [[0, 16]], [[4, 16]], 16);
    expect(next).toBe(SONG.replace('.gain(0.9);', '.gain(0.9).during("4-16");'));
  });

  it('refuses when the code no longer says what the score reports, or has no certain place', () => {
    expect(writeTrackWindows(SONG, 'bass', [[0, 8]], [[2, 10]], 16)).toBeNull();
    expect(writeTrackWindows(SONG, 'lead', [[0, 16]], [[2, 16]], 16)).toBeNull();
    expect(writeTrackWindows(SONG, 'hat', [[0, 16]], [[2, 16]], 16)).toBeNull();
    expect(writeTrackWindows(SONG, 'missing', [[0, 16]], [[2, 16]], 16)).toBeNull();
  });
});
