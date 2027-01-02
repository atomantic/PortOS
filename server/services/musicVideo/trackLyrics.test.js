import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../tracks/index.js', () => ({ getTrack: vi.fn() }));
vi.mock('../tracks/lyricCuesStore.js', () => ({ getLyricCues: vi.fn() }));
vi.mock('./projects/projects.js', () => ({ updateProject: vi.fn(async (_id, patch) => ({ id: 'mv-1', ...patch })) }));
vi.mock('./projects/projectBoardEdits.js', () => ({ updateProject: vi.fn() }));
vi.mock('./requireProject.js', () => ({ requireProject: vi.fn(async () => ({ id: 'mv-1', trackId: 't1', lyricCues: [] })) }));

const { getTrack } = await import('../tracks/index.js');
const { getLyricCues } = await import('../tracks/lyricCuesStore.js');
const { updateProject } = await import('./projects/projects.js');
const { importTrackLyrics } = await import('./trackLyrics.js');

const SHEET = '[Verse]\nWalking home\nunder neon';
const aligned = {
  audioFilename: 'take.wav',
  alignmentSource: 'mms-fa',
  cues: [
    { id: 'lc-1', text: 'Walking home', startSec: 1, endSec: 2, words: [{ w: 'Walking', startSec: 1, endSec: 1.5, conf: 'matched' }, { w: 'home', startSec: 1.5, endSec: 2, conf: 'matched' }] },
    { id: 'lc-2', text: 'under neon', startSec: 3, endSec: 4 },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  getTrack.mockResolvedValue({ id: 't1', lyrics: SHEET, audioFilename: 'take.wav' });
});

describe('importTrackLyrics with a pre-aligned track', () => {
  it('inherits the aligned cues without re-aligning', async () => {
    getLyricCues.mockResolvedValue(aligned);
    const result = await importTrackLyrics('mv-1');
    expect(result).toMatchObject({ imported: 2, aligned: true });
    expect(updateProject).toHaveBeenCalledWith('mv-1', expect.objectContaining({
      lyricCues: aligned.cues, lyricTimingMasterFilename: 'take.wav', lyricAlignSource: 'vocal-stem',
    }));
  });

  it('keeps every line time for a word corrected on another take, and leaves the hand-set mark on the track', async () => {
    getTrack.mockResolvedValue({ id: 't1', lyrics: SHEET.replace('neon', 'nylon'), audioFilename: 'take.wav' });
    getLyricCues.mockResolvedValue({ ...aligned, cues: [
      { ...aligned.cues[0], startSet: true },
      { ...aligned.cues[1], words: [{ w: 'under', startSec: 3, endSec: 3.5, conf: 'matched' }, { w: 'neon', startSec: 3.5, endSec: 4, conf: 'matched' }] },
    ] });
    expect(await importTrackLyrics('mv-1')).toMatchObject({ imported: 2, aligned: true });
    // The stale line's words spelled the old text, so only its line times carry over.
    expect(updateProject.mock.calls[0][1].lyricCues).toEqual([
      aligned.cues[0],
      { id: 'lc-2', text: 'under nylon', startSec: 3, endSec: 4 },
    ]);
  });

  it.each([
    ['one removed and one added', 'alpha bravo charlie delta echo foxtrot golf hotel', 'alpha charlie delta echo new foxtrot golf hotel'],
    ['two neighbours swapped', 'alpha bravo charlie delta', 'alpha charlie bravo delta'],
    ['the first and last swapped', 'alpha bravo charlie delta', 'delta bravo charlie alpha'],
  ])('imports the plain sheet when lines moved: %s', async (_label, stored, sheet) => {
    getTrack.mockResolvedValue({ id: 't1', lyrics: sheet.split(' ').join('\n'), audioFilename: 'take.wav' });
    getLyricCues.mockResolvedValue({ ...aligned, cues: stored.split(' ').map((text, i) => ({ id: `lc-${i}`, text, startSec: i * 10, endSec: i * 10 + 5 })) });
    expect((await importTrackLyrics('mv-1')).aligned).toBeUndefined();
    expect(updateProject.mock.calls[0][1].lyricCues.every((cue) => cue.startSec === null)).toBe(true);
  });

  it('keeps the times when one copy of a repeated line was corrected', async () => {
    getTrack.mockResolvedValue({ id: 't1', lyrics: 'stay now\nstay\nbye', audioFilename: 'take.wav' });
    getLyricCues.mockResolvedValue({ ...aligned, cues: ['stay', 'stay', 'bye'].map((text, i) => ({ id: `lc-${i}`, text, startSec: i * 10, endSec: null })) });
    expect(await importTrackLyrics('mv-1')).toMatchObject({ aligned: true });
    expect(updateProject.mock.calls[0][1].lyricCues.map((cue) => [cue.text, cue.startSec])).toEqual([['stay now', 0], ['stay', 10], ['bye', 20]]);
  });

  it.each([
    ['aligned against another take', { ...aligned, audioFilename: 'old.wav' }],
    ['aligned for lyrics that have since changed', { ...aligned, cues: [{ id: 'x', text: 'different', startSec: 1, endSec: 2 }] }],
    ['aligned for lyrics since rewritten line for line', { ...aligned, cues: aligned.cues.map((cue) => ({ ...cue, text: 'something else' })) }],
    ['saved untimed', { ...aligned, cues: aligned.cues.map((cue) => ({ ...cue, startSec: null, endSec: null })) }],
    ['never aligned', null],
  ])('imports the plain sheet when the cues were %s', async (_label, stored) => {
    getLyricCues.mockResolvedValue(stored);
    const result = await importTrackLyrics('mv-1');
    expect(result.aligned).toBeUndefined();
    expect(updateProject.mock.calls[0][1].lyricCues).toEqual([
      { text: 'Walking home', startSec: null, endSec: null },
      { text: 'under neon', startSec: null, endSec: null },
    ]);
    expect(updateProject.mock.calls[0][1]).not.toHaveProperty('lyricTimingMasterFilename');
  });

  it('falls back to the plain sheet when the take audio is gone, and surfaces other failures', async () => {
    getLyricCues.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'TRACK_AUDIO_MISSING' }));
    expect((await importTrackLyrics('mv-1')).imported).toBe(2);
    getLyricCues.mockRejectedValueOnce(new Error('db down'));
    await expect(importTrackLyrics('mv-1')).rejects.toThrow('db down');
  });
});
