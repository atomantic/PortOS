import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmSoundtrack from './useFilmSoundtrack.js';
import { saveWritersRoomSoundtrack } from '../../services/apiWritersRoom';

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

describe('useFilmSoundtrack level drag (#24926)', () => {
  it('previews gain while dragging and saves once on settle', async () => {
    vi.mocked(saveWritersRoomSoundtrack).mockResolvedValue({ revision: 2, tracks: [] });
    const track = { role: 'score', filename: 'a.mp3', label: 'a', offsetSec: 0, gain: 1, muted: false };
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', soundtrack: { revision: 1, tracks: [track] } }] };
    const { result } = renderHook(() => useFilmSoundtrack({ work, onChange: vi.fn() }));
    act(() => { result.current.preview('score', { gain: 0.6 }); });
    act(() => { result.current.preview('score', { gain: 0.3 }); });
    expect(result.current.tracks[0].gain).toBe(0.3);
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
    act(() => { result.current.settle(); });
    act(() => { result.current.settle(); });
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveWritersRoomSoundtrack).mock.calls[0][2].tracks[0].gain).toBe(0.3);
  });
});
