import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  startMidiTranscription: vi.fn(async () => ({ jobId: 'job-1', model: 'medium' })),
  getActiveMidiTranscriptionJobId: vi.fn(() => null),
  resolveTrackAudio: vi.fn(async (trackId) => ({ trackId, audioFilename: 'song-take.mp3', path: '/music/song-take.mp3' })),
  setTrackMidiTranscription: vi.fn(async () => ({})),
  getTrackIntel: vi.fn(async () => null),
  unlink: vi.fn(async () => {}),
}));
vi.mock('../audioMidiTranscription.js', () => ({
  startMidiTranscription: mocks.startMidiTranscription,
  getActiveMidiTranscriptionJobId: mocks.getActiveMidiTranscriptionJobId,
}));
vi.mock('./index.js', () => ({
  resolveTrackAudio: mocks.resolveTrackAudio,
  setTrackMidiTranscription: mocks.setTrackMidiTranscription,
  getTrackIntel: mocks.getTrackIntel,
}));
vi.mock('node:fs/promises', async (importOriginal) => ({ ...await importOriginal(), unlink: mocks.unlink }));

const { beatGridBpm, getTrackMidi, normalizeBeatGrid, startTrackMidiTranscription } = await import('./midi.js');

beforeEach(() => vi.clearAllMocks());

describe('track MIDI transcription', () => {
  it('transcribes the resolved take into the music library, one job per track', async () => {
    await expect(startTrackMidiTranscription('track-1', { model: 'small', renderId: 'render-2' })).resolves.toEqual({ jobId: 'job-1', model: 'medium' });
    expect(mocks.resolveTrackAudio).toHaveBeenCalledWith('track-1', 'render-2');
    expect(mocks.startMidiTranscription).toHaveBeenCalledWith(expect.objectContaining({
      audioPath: '/music/song-take.mp3', outputName: 'song-take-midi', model: 'small', ownerKey: 'track:track-1',
    }));
  });

  it('saves the pointer with the normalized beat grid and its tempo', async () => {
    await startTrackMidiTranscription('track-1');
    const { onComplete } = mocks.startMidiTranscription.mock.calls[0][0];
    const beats = [0.5, 1, 1.5, 2, 2.5];
    const extra = await onComplete({ filename: 'song-take-midi.mid', model: 'medium', beatGrid: { beats, downbeats: [[0.5, 1], [2.5, 1]] } });
    const saved = mocks.setTrackMidiTranscription.mock.calls[0];
    expect(saved[0]).toMatchObject({ trackId: 'track-1', audioFilename: 'song-take.mp3' });
    expect(saved[1]).toMatchObject({ filename: 'song-take-midi.mid', model: 'medium', beatGrid: { beats, downbeats: [0.5, 2.5] }, bpm: 120 });
    expect(extra.midiTranscription).toBe(saved[1]);
  });

  it('removes the landed file when the pointer cannot be saved', async () => {
    mocks.setTrackMidiTranscription.mockRejectedValueOnce(new Error('decode failed'));
    await startTrackMidiTranscription('track-1');
    const { onComplete } = mocks.startMidiTranscription.mock.calls[0][0];
    await expect(onComplete({ filename: 'x.mid', model: 'medium', beatGrid: null })).rejects.toThrow('decode failed');
    expect(mocks.unlink).toHaveBeenCalledWith(expect.stringMatching(/x\.mid$/));
  });

  it('reads the saved transcription and the running job', async () => {
    mocks.getTrackIntel.mockResolvedValueOnce({ midiTranscription: { filename: 'a.mid' } });
    mocks.getActiveMidiTranscriptionJobId.mockReturnValueOnce('job-9');
    await expect(getTrackMidi('track-1', 'r')).resolves.toEqual({ midiTranscription: { filename: 'a.mid' }, jobId: 'job-9' });
    await expect(getTrackMidi('track-1')).resolves.toEqual({ midiTranscription: null, jobId: null });
  });

  it('normalizes the grid shapes MuScriptor may return', () => {
    expect(normalizeBeatGrid([1, 0.5, 0.5, -1, 'x'])).toEqual({ beats: [0.5, 1] });
    expect(normalizeBeatGrid({ bpm: 96 })).toEqual({ bpm: 96 });
    expect(normalizeBeatGrid({ bpm: 999 })).toBeNull();
    expect(normalizeBeatGrid(null)).toBeNull();
    expect(beatGridBpm({ bpm: 96.04 })).toBe(96);
    expect(beatGridBpm({ beats: [0, 1] })).toBeNull();
  });
});
