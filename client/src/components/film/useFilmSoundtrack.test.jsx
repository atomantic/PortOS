import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmSoundtrack from './useFilmSoundtrack.js';

vi.mock('../../services/apiWritersRoom', () => ({
  saveWritersRoomSoundtrack: vi.fn(),
  renderFilmVoiceLines: vi.fn(async () => ({ soundtrack: { revision: 2, tracks: [] }, lineCount: 3, overruns: [{ sceneId: 's1' }] })),
}));
vi.mock('../../services/apiTracks', () => ({ uploadMusicLibraryFile: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }));

const workFor = (activeDraftVersionId) => ({
  id: 'example', activeDraftVersionId,
  drafts: [{ id: 'a', contentHash: 'h', soundtrack: { revision: 1 } }, { id: 'b', contentHash: 'h2', soundtrack: { revision: 1 } }],
});

describe('useFilmSoundtrack voiceReport', () => {
  it('drops the previous draft\'s report when the active draft changes', async () => {
    const { result, rerender } = renderHook(({ work }) => useFilmSoundtrack({ work, onChange: vi.fn() }), { initialProps: { work: workFor('a') } });
    await act(async () => { await result.current.renderVoices(); });
    await waitFor(() => expect(result.current.voiceReport?.overruns).toHaveLength(1));
    rerender({ work: workFor('b') });
    expect(result.current.voiceReport).toBeNull();
  });
});

describe('useFilmSoundtrack conflicts and library epoch', () => {
  it.each(['FILM_VOICE_LINES_STALE', 'SOUNDTRACK_CONFLICT'])('resyncs the slot when a render fails with %s', async (code) => {
    const { renderFilmVoiceLines } = await import('../../services/apiWritersRoom');
    renderFilmVoiceLines.mockRejectedValueOnce(Object.assign(new Error('stale'), { code }));
    const onConflict = vi.fn();
    const { result } = renderHook(() => useFilmSoundtrack({ work: workFor('a'), onChange: vi.fn(), onConflict }));
    await act(async () => { await result.current.renderVoices(); });
    expect(onConflict).toHaveBeenCalledTimes(1);
  });

  it('bumps the library epoch after a successful voice render', async () => {
    const { result } = renderHook(() => useFilmSoundtrack({ work: workFor('a'), onChange: vi.fn() }));
    const before = result.current.libraryEpoch;
    await act(async () => { await result.current.renderVoices(); });
    expect(result.current.libraryEpoch).toBe(before + 1);
  });

  it('bumps the library epoch after an upload', async () => {
    const { uploadMusicLibraryFile } = await import('../../services/apiTracks');
    const { saveWritersRoomSoundtrack } = await import('../../services/apiWritersRoom');
    saveWritersRoomSoundtrack.mockResolvedValue({ soundtrack: { revision: 2, tracks: [] } });
    uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'new.wav' });
    const { result } = renderHook(() => useFilmSoundtrack({ work: workFor('a'), onChange: vi.fn() }));
    const before = result.current.libraryEpoch;
    await act(async () => { await result.current.upload('score', { name: 'new.wav' }); });
    expect(result.current.libraryEpoch).toBe(before + 1);
  });
});
