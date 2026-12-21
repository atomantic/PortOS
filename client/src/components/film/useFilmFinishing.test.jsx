import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmFinishing from './useFilmFinishing.js';
import { saveWritersRoomFinishing } from '../../services/apiFilm';
import { assignCameraSetup } from '../../../../server/lib/film/camera/filmCameraEdits.js';

vi.mock('../../services/apiFilm', () => ({ saveWritersRoomFinishing: vi.fn() }));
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
      transitionOut: 'fade', clipVolume: 0.5, prompt: 'Rain', motionMode: true, motionPrompt: 'The rain eases.', clipStartSec: 1, screenTravel: 'left',
      glitches: [{ atSec: 1, style: 'glitch' }, { atSec: 3.5, style: 'glitch' }],
    });
    act(() => { result.current.splitShot('door', 'door-2', 2, { video: true }); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved().door).toEqual({ clipVolume: 0.5, prompt: 'Rain', motionMode: true, motionPrompt: 'The rain eases.', clipStartSec: 1, screenTravel: 'left', glitches: [{ atSec: 1, style: 'glitch' }] });
    // #25114: the motion text and its mode belong to the whole shot, so both halves keep them.
    expect(saved()['door-2']).toEqual({ transitionOut: 'fade', clipVolume: 0.5, prompt: 'Rain', motionMode: true, motionPrompt: 'The rain eases.', clipStartSec: 3, screenTravel: 'left', glitches: [{ atSec: 1.5, style: 'glitch' }] });
  });

  it('leaves the clip start alone for a still take', async () => {
    const result = await setup({ transitionOut: 'fade' });
    act(() => { result.current.splitShot('door', 'door-2', 2); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved()).toEqual({ 'door-2': { transitionOut: 'fade' } });
  });
});

describe('useFilmFinishing camera setups (#25113)', () => {
  const cameras = { setups: [{ id: 'cam-pov', name: 'POV' }, { id: 'cam-observer', name: 'Observer' }], defaultId: 'cam-pov' };
  const look = { preset: 'custom', grain: 0.3 };
  const frame = { aspect: '2.39:1', height: 1080 };

  it('saves a setup switch with the grade, frame and the shot\'s other settings unchanged, and carries the camera through a split', async () => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 2 });
    const shots = { door: { clipVolume: 0.5, prompt: 'Rain', camera: { setupId: 'cam-pov' } } };
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, filmLook: look, frame, shots, cameras } }] };
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn() }));
    act(() => { result.current.editCameras((state) => assignCameraSetup(state, ['door'], 'cam-observer', 'show the street')); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    const body = vi.mocked(saveWritersRoomFinishing).mock.calls[0][2];
    expect(body).toMatchObject({ filmLook: look, frame, cameras, baseRevision: 1 });
    expect(body.shots.door).toEqual({ clipVolume: 0.5, prompt: 'Rain', camera: { setupId: 'cam-observer', reason: 'show the street' } });

    vi.mocked(saveWritersRoomFinishing).mockClear();
    const split = renderHook(() => useFilmFinishing({ work, onChange: vi.fn() })).result;
    act(() => { split.current.splitShot('door', 'door-2', 2); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveWritersRoomFinishing).mock.calls[0][2].shots['door-2'].camera).toEqual({ setupId: 'cam-pov' });
  });
});
