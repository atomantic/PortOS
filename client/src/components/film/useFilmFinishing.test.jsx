import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmFinishing from './useFilmFinishing.js';
import { saveWritersRoomFinishing } from '../../services/apiFilm';
import { assignCameraSetup, removeCameraSetup } from '../../../../server/lib/film/camera/filmCameraEdits.js';
import { filmScript, splitFilmShot } from '../../../../server/lib/film/filmScript.js';
import { clipSpeedRate } from '../../../../server/lib/musicVideo/musicVideoLayers.js';
import { framingAt } from '../../../../server/lib/film/filmFrame.js';
import { planCoverage } from '../../../../server/lib/video/coveragePlan.js';
import { filmCoverageApply } from '../../../../server/lib/video/coveragePlanApply.js';
import { filmCoverageInput } from '../../../../server/lib/video/coveragePlanInputs.js';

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

  it('keeps a change to another shot that arrives during the drag (#25765)', async () => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 3 });
    const workAt = (finishing) => ({ id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing }] });
    const before = workAt({ revision: 1, shots: { hall: { clipVolume: 0.5 } } });
    const after = workAt({ revision: 2, shots: { hall: { clipVolume: 0.2 }, door: { prompt: 'Rain' } } });
    const { result, rerender } = renderHook(({ work }) => useFilmFinishing({ work, onChange: vi.fn() }), { initialProps: { work: before } });
    act(() => { result.current.previewShot('door', { clipVolume: 0.8 }); });
    rerender({ work: after });
    const expected = { hall: { clipVolume: 0.2 }, door: { clipVolume: 0.8, prompt: 'Rain' } };
    expect(result.current.shots).toEqual(expected);
    act(() => { result.current.settleShot(); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveWritersRoomFinishing).mock.calls[0][2]).toMatchObject({ shots: expected, baseRevision: 2 });
  });
});

describe('useFilmFinishing splitShot (#24977)', () => {
  const setup = async (shot, others) => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 2 });
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, shots: { door: shot, ...others } } }] };
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn() }));
    return result;
  };
  const saved = () => vi.mocked(saveWritersRoomFinishing).mock.calls[0][2].shots;

  it('keeps the visible window on both halves of a split shot', async () => {
    const framing = { fit: 'crop', x: 83, y: 50 };
    const result = await setup({ framing });
    act(() => { result.current.splitShot('door', 'door-2', 2); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved()).toEqual({ door: { framing }, 'door-2': { framing } });
  });

  it('goes on with a moving crop in the second half, and merges the halves into the same move (#28325)', async () => {
    const framing = { fit: 'crop', x: 50, y: 50, to: { x: 20, y: 50, zoom: 2 } };
    const result = await setup({ framing });
    act(() => { result.current.splitShot('door', 'door-2', 1, { lengthSec: 4 }); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    const halves = saved();
    for (const sec of [0, 0.5, 1]) expect(framingAt(halves.door.framing, sec).zoom).toBeCloseTo(framingAt(framing, sec / 4).zoom, 5);
    for (const sec of [0, 1, 3]) expect(framingAt(halves['door-2'].framing, sec / 3).x).toBeCloseTo(framingAt(framing, (1 + sec) / 4).x, 4);
    const split = await setup(halves.door, { 'door-2': halves['door-2'] });
    act(() => { split.current.mergeShot({ keptId: 'door', removedId: 'door-2', side: 'next', firstSec: 1, secondSec: 3 }); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved().door).toEqual({ framing });
  });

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

  it('copies the references to both halves and moves the end frame to the half that ends on it', async () => {
    const references = { frameReferences: [{ filename: 'sheet.png', name: 'Keeper', role: 'character' }], clipReferences: [{ filename: 'lamp.png', name: 'Lamp', role: 'prop' }] };
    const end = { endFrame: 'end.png', endFramePrompt: 'The lamp is dark.' };
    const result = await setup({ ...references, ...end });
    act(() => { result.current.splitShot('door', 'door-2', 2); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved()).toEqual({ door: references, 'door-2': { ...references, ...end } });
  });

  it('moves the effect across the cut out of the shot to the second half', async () => {
    const cutEffect = { style: 'dissolve', enabled: true, overlapSec: 0.5 };
    const result = await setup({ transitionIn: 'glitch', cutEffect });
    act(() => { result.current.splitShot('door', 'door-2', 2); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved()).toEqual({ door: { transitionIn: 'glitch' }, 'door-2': { cutEffect } });
  });

  it('leaves the clip start alone for a still take', async () => {
    const result = await setup({ transitionOut: 'fade' });
    act(() => { result.current.splitShot('door', 'door-2', 2); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    expect(saved()).toEqual({ 'door-2': { transitionOut: 'fade' } });
  });
});

describe('useFilmFinishing mergeShot transition placement', () => {
  it.each(['previous', 'next'])('persists the outside transition windows when merging %s', async side => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 2 });
    const top = { y: -30, height: 40 }, right = { x: 25, width: 50 };
    const first = { transitionIn: 'shutter', transitionInPlacement: top, transitionOut: 'vhs-tear', transitionOutPlacement: top };
    const second = { transitionIn: 'vhs-tear', transitionInPlacement: right, transitionOut: 'shutter', transitionOutPlacement: right };
    const keptId = side === 'next' ? 'first' : 'second';
    const removedId = side === 'next' ? 'second' : 'first';
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, shots: { first, second } } }] };
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn() }));
    act(() => { result.current.mergeShot({ keptId, removedId, side, firstSec: 2, secondSec: 2 }); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
    const saved = vi.mocked(saveWritersRoomFinishing).mock.calls[0][2].shots;
    expect(saved[keptId]).toEqual({ transitionIn: 'shutter', transitionInPlacement: top, transitionOut: 'shutter', transitionOutPlacement: right });
    expect(saved[removedId]).toEqual(side === 'next' ? second : first);
  });
});

it('keeps a title design that lands while the words are being typed', async () => {
  vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 3 });
  const workWith = (revision, textEffect) => ({ id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision, shots: { door: { textEffect } } } }] });
  const words = { text: 'Harbor', font: 'serif', position: 'center', entrance: 'fade', entranceSec: 0.8, size: 70 };
  const design = { active: 'v1', versions: [{ id: 'v1', code: 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }' }] };
  const { result, rerender } = renderHook(({ work }) => useFilmFinishing({ work, onChange: vi.fn() }), { initialProps: { work: workWith(1, words) } });
  act(() => { result.current.previewShot('door', { textFields: { text: 'Harbor D' } }); });
  act(() => { result.current.previewShot('door', { textFields: { subtitle: 'A summer' } }); });
  rerender({ work: workWith(2, { ...words, design }) });
  act(() => { result.current.settleShot(); });
  await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1));
  expect(vi.mocked(saveWritersRoomFinishing).mock.calls[0][2].shots.door.textEffect).toMatchObject({ text: 'Harbor D', subtitle: 'A summer', design });
});

describe('useFilmFinishing split of a retimed shot (#25487)', () => {
  const body = 'INT. HALL - DAY\n\n[[SHOT door 4s]]\n[[TAKE door.mp4]]';
  // The source second the cut shows at film time `t`: `[clipStartSec, clipStartSec + length × rate]`, backwards when reversed.
  const sourceAt = (script, shots, t) => {
    const shot = filmScript(script).scenes.find((item) => t >= item.startSec && t < item.endSec);
    const finish = shots[shot.sceneId] ?? {};
    const rate = clipSpeedRate(finish);
    const elapsed = (t - shot.startSec) * rate;
    const start = finish.clipStartSec ?? 0;
    return finish.reverse ? start + (shot.endSec - shot.startSec) * rate - elapsed : start + elapsed;
  };
  const times = Array.from({ length: 4 * 24 }, (_, frame) => frame / 24);
  const render = (shot) => {
    // The save never settles, so the hook keeps showing everything the split committed.
    vi.mocked(saveWritersRoomFinishing).mockReset().mockReturnValue(new Promise(() => {}));
    const shots = shot ? { door: shot } : {};
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, shots } }] };
    return { shots, result: renderHook(() => useFilmFinishing({ work, onChange: vi.fn() })).result };
  };
  const expectSamePicture = (before, script, after) => {
    for (const t of times) expect(sourceAt(script, after, t), `at ${t}s`).toBeCloseTo(sourceAt(body, before, t), 2);
  };
  const cases = [
    ['1x with no saved finishing', undefined],
    ['2x', { speedFps: 24, clipStartSec: 1 }],
    ['reversed', { reverse: true, clipStartSec: 1 }],
    ['2x and reversed', { speedFps: 24, reverse: true }],
    ['slowed and reversed', { speedFps: -12, reverse: true, clipStartSec: 0.5 }],
  ];

  it.each(cases)('keeps every frame of a %s shot through Split', async (_name, shot) => {
    const { shots, result } = render(shot);
    const split = splitFilmShot(body, 'door', 1.5);
    act(() => { result.current.splitShot('door', split.newId, split.firstSec, { video: true, lengthSec: 4 }); });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalled());
    expectSamePicture(shots, split.body, result.current.shots);
  });

  it.each(cases)('keeps every frame of a %s shot through Plan coverage apply', async (_name, shot) => {
    const { shots, result } = render(shot);
    const clipStarts = shot?.clipStartSec ? { door: shot.clipStartSec } : {};
    const input = filmCoverageInput(filmScript(body), { startSec: 0, endSec: 4 }, {
      revision: 'r', clipStarts, finishing: { shots }, marks: [{ kind: 'glance', startSec: 1.5 }],
    });
    const applied = filmCoverageApply(body, planCoverage(input), input, { clipStarts });
    expect(applied.splits.length).toBeGreaterThan(0);
    // The same calls the workspace's Apply makes.
    act(() => {
      applied.splits.forEach(({ fromId, toId, firstSec, lengthSec, video }) => result.current.splitShot(fromId, toId, firstSec, { video, lengthSec }));
      Object.entries(applied.clipStarts).forEach(([sceneId, clipStartSec]) => result.current.patchShotWithScript(sceneId, { clipStartSec, speedFps: null, reverse: false }));
    });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalled());
    expectSamePicture(shots, applied.body, result.current.shots);
  });

  it('lists a start for a shot given another take even when the start is unchanged, so its old retime is dropped', () => {
    const two = `${body}\n\n[[SHOT hall 4s]]\n[[TAKE hall.mp4]]`;
    const input = filmCoverageInput(filmScript(two), { startSec: 0, endSec: 8 }, { revision: 'r', finishing: { shots: { door: { speedFps: 24 } } } });
    expect(input.takes.map((take) => take.id)).toEqual(['hall:hall.mp4']);
    const plan = planCoverage(input);
    const onDoor = { ...plan, segments: [{ ...plan.segments[0], takeId: 'hall:hall.mp4', sourceInFrame: 0 }] };
    expect(filmCoverageApply(two, onDoor, input).clipStarts).toEqual({ door: 0 });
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

  it('records a removed setup with the shots that used it, and puts both back in one save (#28323)', async () => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 2 });
    const shots = { door: { camera: { setupId: 'cam-observer' } }, hall: { mirror: true } };
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, shots, cameras } }] };
    const onRecord = vi.fn();
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn(), onRecord }));
    act(() => { result.current.editCameras((state) => removeCameraSetup(state, 'cam-observer')); });
    expect(result.current.shots).toEqual({ hall: { mirror: true } });
    const [[changes]] = onRecord.mock.calls;
    expect(Object.keys(changes.finishing)).toEqual(['door']);
    expect(result.current.canRestore(changes, 'undo')).toBe(true);
    act(() => { result.current.restoreFields(changes.finishing, 'undo', changes.film); });
    expect(result.current).toMatchObject({ shots, cameras });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2));
    expect(result.current.canRestore(changes, 'undo')).toBe(false);
    expect(onRecord).toHaveBeenCalledOnce();
  });

  it('leaves a shot’s camera alone when another page changed the setups after the removal (#28323)', async () => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 3 });
    const workAt = (finishing) => ({ id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing }] });
    const before = { shots: { door: { camera: { setupId: 'cam-observer' }, mirror: true } }, cameras };
    const removed = removeCameraSetup(before, 'cam-observer');
    const elsewhere = { ...removed.cameras, setups: [...removed.cameras.setups, { id: 'cam-roof', name: 'Roof' }] };
    const work = workAt({ revision: 2, shots: { door: { mirror: false } }, cameras: elsewhere });
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn() }));
    const camera = { before: { camera: { setupId: 'cam-observer' } }, after: { camera: undefined } };
    const film = { before: { cameras }, after: { cameras: removed.cameras } };
    expect(result.current.canRestore({ finishing: { door: camera }, film }, 'undo')).toBe(false);
    const both = { before: { ...camera.before, mirror: true }, after: { ...camera.after, mirror: false } };
    act(() => { result.current.restoreFields({ door: both }, 'undo', film); });
    expect(result.current).toMatchObject({ shots: { door: { mirror: true } }, cameras: elsewhere });
    expect(result.current.shots.door).not.toHaveProperty('camera');
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledOnce());
  });

  it('records one step for holding several shots, and none for an edit that changes nothing or belongs to a script edit (#28323)', async () => {
    vi.mocked(saveWritersRoomFinishing).mockReset().mockResolvedValue({ revision: 2 });
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', finishing: { revision: 1, shots: { door: { mirror: true } } } }] };
    const onRecord = vi.fn();
    const { result } = renderHook(() => useFilmFinishing({ work, onChange: vi.fn(), onRecord }));
    act(() => {
      result.current.patchShot('door', { mirror: true });
      result.current.patchShotWithScript('door', { clipStartSec: 2 });
    });
    expect(onRecord).not.toHaveBeenCalled();
    act(() => { result.current.holdShots(['door', 'hall']); });
    const held = { before: { holdLastFrame: undefined }, after: { holdLastFrame: true } };
    expect(onRecord.mock.calls).toEqual([[{ finishing: { door: held, hall: held } }]]);
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2));
  });
});
