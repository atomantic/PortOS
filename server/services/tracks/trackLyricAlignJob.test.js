import { afterAll, describe, expect, it, vi } from 'vitest';

const { musicDir } = await vi.hoisted(async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'track-lyric-align-'));
  await writeFile(join(dir, 'take.wav'), 'audio-bytes');
  await writeFile(join(dir, 'vocals.wav'), 'stem-bytes');
  return { musicDir: dir };
});
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, music: musicDir } };
});
vi.mock('./requireTrack.js', () => ({ requireTrack: vi.fn() }));
vi.mock('../trackAudioIntel/index.js', () => ({ getTrackIntel: vi.fn() }));
vi.mock('../stemSeparation/index.js', () => ({ listSeparatedStems: vi.fn() }));
vi.mock('./lyricCuesStore.js', () => ({ saveAlignedLyricCues: vi.fn() }));

const { rm } = await import('node:fs/promises');
const { requireTrack } = await import('./requireTrack.js');
const { getTrackIntel } = await import('../trackAudioIntel/index.js');
const { listSeparatedStems } = await import('../stemSeparation/index.js');
const { saveAlignedLyricCues } = await import('./lyricCuesStore.js');
const { listActiveRenders } = await import('../renderActivity.js');
const { startTrackLyricAlign, cancelTrackLyricAlign } = await import('./trackLyricAlignJob.js');

afterAll(() => rm(musicDir, { recursive: true, force: true }));

const track = { id: 'track-1', title: 'Example', lyrics: '[Verse]\nhello morning', audioFilename: 'take.wav', renders: [] };
const aligned = { cues: [{ id: 'lc-1', text: 'hello morning', startSec: 1, endSec: 2 }], alignmentSource: 'whisper', usedVocalStem: false, sectionLabels: [] };

function setup(intel = null, stems = {}) {
  listSeparatedStems.mockResolvedValue(stems);
  requireTrack.mockResolvedValue(track);
  getTrackIntel.mockResolvedValue(intel);
  saveAlignedLyricCues.mockImplementation(async (_id, _render, { cues, alignmentSource }) => ({ cues, alignmentSource }));
}

describe('startTrackLyricAlign', () => {
  it('aligns the lyric sheet to the take, saves the cues and counts as live work until it settles', async () => {
    setup();
    let finish;
    const align = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { jobId } = await startTrackLyricAlign('track-1', { align });
    expect(listActiveRenders()).toEqual([expect.objectContaining({ kind: 'track-lyric-align' })]);
    expect((await startTrackLyricAlign('track-1', { align }))).toEqual({ jobId, reused: true });
    await vi.waitFor(() => expect(align).toHaveBeenCalledOnce());
    expect(align.mock.calls[0][0]).toMatchObject({ audioPath: expect.stringMatching(/take\.wav$/), vocalStemPath: null });
    expect(align.mock.calls[0][0].cues.map((cue) => cue.text)).toEqual(['hello morning']);
    finish(aligned);
    await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
    expect(saveAlignedLyricCues).toHaveBeenCalledWith('track-1', 'take.wav', { cues: aligned.cues, alignmentSource: 'whisper', lyrics: track.lyrics });
  });

  it('gives the aligner each hand-set start, and nothing from lines that were machine-timed or reworded', async () => {
    setup({ lyricCues: { cues: [
      { id: 'a', text: 'hello morning', startSec: 1.4, endSec: 2, startSet: true },
      { id: 'b', text: 'second line', startSec: 3, endSec: 4 },
      { id: 'c', text: 'the old words', startSec: 5, endSec: 6, startSet: true },
    ] } });
    requireTrack.mockResolvedValue({ ...track, lyrics: '[Verse]\nhello morning\nsecond line\nthe new words' });
    const align = vi.fn(async () => aligned);
    await startTrackLyricAlign('track-1', { align });
    await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
    const [first, second, third] = align.mock.calls[0][0].cues;
    expect(first).toEqual({ id: 'a', text: 'hello morning', startSec: 1.4, endSec: null, startSet: true });
    expect(second).toEqual({ id: 'b', text: 'second line', startSec: null, endSec: null });
    expect(third).toEqual({ id: expect.not.stringMatching(/^c$/), text: 'the new words', startSec: null, endSec: null });
  });

  it('hands a cached vocal stem to the aligner and refuses a missing one when separation is demanded', async () => {
    setup(null, { '4-stem': { vocals: 'vocals.wav', drums: 'x.wav' } });
    const align = vi.fn(async () => ({ ...aligned, alignmentSource: 'mms-fa', usedVocalStem: true }));
    await startTrackLyricAlign('track-1', { align, separateVocals: true });
    await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
    expect(align.mock.calls[0][0].vocalStemPath).toMatch(/vocals\.wav$/);

    setup();
    await expect(startTrackLyricAlign('track-1', { align, separateVocals: true })).rejects.toMatchObject({ code: 'TRACK_VOCAL_STEM_MISSING' });
  });

  it('refuses a track with no lyrics or no audio before a job exists', async () => {
    setup();
    requireTrack.mockResolvedValue({ ...track, lyrics: '' });
    await expect(startTrackLyricAlign('track-1')).rejects.toMatchObject({ code: 'NO_LYRICS' });
    requireTrack.mockResolvedValue({ ...track, audioFilename: 'gone.wav' });
    await expect(startTrackLyricAlign('track-1')).rejects.toMatchObject({ code: 'TRACK_AUDIO_MISSING' });
    expect(listActiveRenders()).toEqual([]);
  });

  it.each([
    ['TRACK_AUDIO_CHANGED', false], ['TRACK_LYRICS_CHANGED', false], ['OTHER', true],
  ])('logs %s as an error: %s', async (code, isError) => {
    setup();
    saveAlignedLyricCues.mockRejectedValue(Object.assign(new Error('not saved'), { code }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await startTrackLyricAlign('track-1', { align: async () => aligned });
      await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
      expect(error.mock.calls.length > 0).toBe(isError);
    } finally {
      error.mockRestore();
    }
  });

  it('cancels a running job without saving', async () => {
    setup();
    saveAlignedLyricCues.mockClear();
    const align = vi.fn(({ isCancelled }) => new Promise((_resolve, reject) => {
      const timer = setInterval(() => { if (isCancelled()) { clearInterval(timer); reject(Object.assign(new Error('cancelled'), { canceled: true })); } }, 5);
    }));
    const { jobId } = await startTrackLyricAlign('track-1', { align });
    expect(cancelTrackLyricAlign(jobId)).toBe(true);
    await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
    expect(saveAlignedLyricCues).not.toHaveBeenCalled();
  });
});
