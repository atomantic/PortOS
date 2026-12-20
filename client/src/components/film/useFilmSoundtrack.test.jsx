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
