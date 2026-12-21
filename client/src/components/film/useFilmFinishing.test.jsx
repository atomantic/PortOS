import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmFinishing from './useFilmFinishing.js';
import { saveWritersRoomFinishing } from '../../services/apiWritersRoom';

vi.mock('../../services/apiWritersRoom', () => ({ saveWritersRoomFinishing: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }));

describe('useFilmFinishing clip sound drag (#24926)', () => {
  it('previews a shot patch while dragging and saves once on settle', async () => {
    vi.mocked(saveWritersRoomFinishing).mockResolvedValue({ revision: 2 });
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, shots: {} } }] };
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn() }));
    act(() => { result.current.previewShot('door', { clipVolume: 0.4 }); });
    act(() => { result.current.previewShot('door', { clipVolume: 0.8 }); });
    expect(result.current.shots.door.clipVolume).toBe(0.8);
    expect(saveWritersRoomFinishing).not.toHaveBeenCalled();
    act(() => { result.current.settleShot(); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveWritersRoomFinishing).mock.calls[0][2].shots.door.clipVolume).toBe(0.8);
  });
});
