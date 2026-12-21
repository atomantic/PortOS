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

describe('useFilmFinishing splitShot (#24977)', () => {
  const setup = async (shot) => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 2 });
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, shots: { door: shot } } }] };
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn() }));
    return result;
  };
  const saved = () => vi.mocked(saveWritersRoomFinishing).mock.calls[0][2].shots;

  it('moves the fade and later glitches to the new half and copies whole-shot settings', async () => {
    const result = await setup({
      transitionOut: 'fade', clipVolume: 0.5, prompt: 'Rain', clipStartSec: 1, screenTravel: 'left',
      glitches: [{ atSec: 1, style: 'glitch' }, { atSec: 3.5, style: 'glitch' }],
    });
    act(() => { result.current.splitShot('door', 'door-2', 2, { video: true }); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved().door).toEqual({ clipVolume: 0.5, prompt: 'Rain', clipStartSec: 1, screenTravel: 'left', glitches: [{ atSec: 1, style: 'glitch' }] });
    expect(saved()['door-2']).toEqual({ transitionOut: 'fade', clipVolume: 0.5, prompt: 'Rain', clipStartSec: 3, screenTravel: 'left', glitches: [{ atSec: 1.5, style: 'glitch' }] });
  });

  it('leaves the clip start alone for a still take', async () => {
    const result = await setup({ transitionOut: 'fade' });
    act(() => { result.current.splitShot('door', 'door-2', 2); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved()).toEqual({ 'door-2': { transitionOut: 'fade' } });
  });
});
