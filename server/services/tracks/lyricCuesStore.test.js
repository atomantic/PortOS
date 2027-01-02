import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../trackAudioIntel/index.js', () => ({ getTrackIntel: vi.fn(), saveTrackIntelData: vi.fn() }));

const { getTrackIntel, saveTrackIntelData } = await import('../trackAudioIntel/index.js');
const { getLyricCues, saveLyricEdit } = await import('./lyricCuesStore.js');

beforeEach(() => vi.clearAllMocks());

describe('lyric cues store', () => {
  it('reads null until cues were saved', async () => {
    getTrackIntel.mockResolvedValue(null);
    expect(await getLyricCues('t1')).toBeNull();
    getTrackIntel.mockResolvedValue({ lyricCues: null });
    expect(await getLyricCues('t1', 'r1')).toBeNull();
    getTrackIntel.mockResolvedValue({ lyricCues: { cues: [], alignmentSource: 'whisper' } });
    expect(await getLyricCues('t1')).toEqual({ cues: [], alignmentSource: 'whisper' });
  });

  it('saves normalized cues stamped with the take filename, keeping the source on a manual edit', async () => {
    getTrackIntel.mockResolvedValue(null);
    let merged;
    saveTrackIntelData.mockImplementation(async (_t, _r, data) => {
      merged = data({ audioFilename: 'take.wav', lyricCues: { alignmentSource: 'mms-fa' } });
      return merged;
    });
    const saved = await saveLyricEdit('t1', 'r1', { cues: [{ text: ' Hello ', startSec: 1, endSec: 2 }, { text: '   ' }] });
    expect(saveTrackIntelData).toHaveBeenCalledWith('t1', 'r1', expect.any(Function));
    expect(saved.cues).toHaveLength(1);
    expect(saved).toMatchObject({ audioFilename: 'take.wav', alignmentSource: 'mms-fa' });
    expect(saved.cues[0]).toMatchObject({ text: 'Hello', startSec: 1, endSec: 2 });
    expect(saved.cues[0].id).toMatch(/^lc-/);
    expect(Date.parse(saved.updatedAt)).not.toBeNaN();
  });
});
