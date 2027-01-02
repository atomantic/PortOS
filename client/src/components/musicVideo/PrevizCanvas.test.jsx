import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InstancedBufferAttribute, InstancedMesh, Quaternion, Vector3 } from 'three';
import { buildProceduralHumanoidGlb } from '../../../../server/lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { parseGlb, serializeGlb } from '../../../../server/lib/humanoidAvatars/glbContainer.js';
import { cameraFromView, keepView } from '../film/stage/stageBlocking.js';
import PrevizCanvas from './PrevizCanvas.jsx';

const canvas = vi.hoisted(() => ({ canvases: null }));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas({ width: 1600, height: 900 });
  canvas.canvases = canvases;
  return { ThreeCanvas: TestCanvas };
});

const close = () => act(async () => cleanup());
afterEach(close);

// Invented layout data.
const actor = (subjectId, position, extra = {}) => ({
  subjectId, name: `Example ${subjectId}`, color: '#3366cc', pose: 'stand', position, facingDegrees: 0, visible: true, ...extra,
});
const FRAME = {
  greybox: { parts: [{ id: 'floor', type: 'box', size: [20, 0.1, 14], position: [0, -0.05, 0], rotationDegrees: [0, 0, 0] }] },
  camera: { position: [0, 4, 12], target: [0, 1, 0], focalLengthMm: 35, aspect: '16:9' },
  clockMinutes: 22 * 60,
  actors: [actor('lead', [0, 0, 0]), actor('rider', [4, 0, -1], { pose: 'ride' }), actor('offstage', [1, 0, -2], { visible: false })],
};

it('draws the visible actors from the shot camera, darker by night than by day', async () => {
  const labelPortal = { current: document.createElement('div') };
  let view;
  await act(async () => { view = render(<PrevizCanvas frame={FRAME} labelPortal={labelPortal} />); });
  const handle = canvas.canvases.at(-1);
  handle.frame(1);
  const { scene, camera } = handle.state();
  expect(camera.position.toArray()).toEqual(FRAME.camera.position);
  const forward = camera.getWorldDirection(camera.position.clone());
  const toTarget = camera.position.clone().set(...FRAME.camera.target).sub(camera.position).normalize();
  expect(forward.distanceTo(toTarget)).toBeLessThan(1e-6);
  expect(labelPortal.current.textContent).toContain('Example lead');
  expect(labelPortal.current.textContent).toContain('Example rider');
  expect(labelPortal.current.textContent).not.toContain('Example offstage');
  const marks = scene.children.map((child) => child.position.toArray());
  expect(marks).toContainEqual([0, 0, 0]);
  expect(marks).toContainEqual([4, 0, -1]);
  expect(marks).not.toContainEqual([1, 0, -2]);
  const meshes = [];
  scene.traverse((node) => { if (node.isMesh) meshes.push(node); });
  expect(meshes.length).toBeGreaterThan(1);

  const light = () => ({
    sky: scene.background.getHexString(),
    intensity: scene.children.filter((child) => child.isLight).reduce((sum, child) => sum + child.intensity, 0),
  });
  const night = light();
  await act(async () => { view.rerender(<PrevizCanvas frame={{ ...FRAME, clockMinutes: null }} labelPortal={labelPortal} />); });
  handle.frame(2);
  const day = light();
  expect(day.sky).not.toBe(night.sky);
  expect(day.intensity).toBeGreaterThan(night.intensity);
  await act(async () => { view.unmount(); });
});

it('gives the drawn camera the picture shape it is handed and leaves it square without one', async () => {
  const labelPortal = { current: document.createElement('div') };
  let view;
  await act(async () => { view = render(<PrevizCanvas frame={FRAME} labelPortal={labelPortal} orbit drawnAspect="9:16" />); });
  const handle = canvas.canvases.at(-1);
  handle.frame(1);
  const cone = () => {
    let found;
    handle.state().scene.traverse((node) => { if (node.geometry?.type === 'ConeGeometry') found = node; });
    return found;
  };
  expect(cone().scale.x / cone().scale.y).toBeCloseTo(9 / 16);
  await act(async () => { view.rerender(<PrevizCanvas frame={FRAME} labelPortal={labelPortal} orbit />); });
  expect(cone().scale.toArray()).toEqual([1, 1, 1]);
  await act(async () => { view.unmount(); });
});

it('keeps static world InstancedMesh buffers uploaded once across time-only and clock ticks, invalidating on world edits', async () => {
  const labelPortal = { current: document.createElement('div') };
  const world = {
    version: 1,
    seed: 7,
    setting: 'outdoor',
    sets: [{ id: 'set-1', ingredientId: 'place-1', position: [20, 10], rotationDegrees: 0 }],
    paths: [
      { id: 'road-1', kind: 'road', sides: 'buildings', width: 9, points: [[0, 0], [0, 80]] },
      { id: 'foot-1', kind: 'footpath', sides: 'fence', width: 2.5, points: [[15, 0], [15, 60]] },
    ],
  };
  const worldFrame = (overrides = {}) => ({
    world,
    clockMinutes: 12 * 60,
    timeSec: 0,
    camera: { position: [0, 6, 18], target: [0, 1, 0], focalLengthMm: 35, aspect: '16:9' },
    actors: [actor('lead', [0, 0, 0])],
    ...overrides,
  });

  const setMatrixSpy = vi.spyOn(InstancedMesh.prototype, 'setMatrixAt');
  const needsUpdateSpy = vi.spyOn(InstancedBufferAttribute.prototype, 'needsUpdate', 'set');
  let view;
  try {
    await act(async () => { view = render(<PrevizCanvas frame={worldFrame()} labelPortal={labelPortal} />); });
    const { scene } = canvas.canvases.at(-1).state();
    const instanced = [];
    scene.traverse((node) => { if (node.isInstancedMesh) instanced.push(node); });
    expect(instanced.length).toBeGreaterThan(2);
    const mountUploads = needsUpdateSpy.mock.calls.length;
    const mountMatrices = setMatrixSpy.mock.calls.length;
    expect(mountUploads).toBe(instanced.length);
    expect(mountMatrices).toBeGreaterThan(0);

    // Time-only playback ticks (moving actor & camera, omitted worldPlaces) must not re-upload static geometry.
    for (let tick = 1; tick <= 5; tick += 1) {
      await act(async () => {
        view.rerender(<PrevizCanvas frame={worldFrame({ timeSec: tick / 60, actors: [actor('lead', [tick * 0.2, 0, 0])] })} labelPortal={labelPortal} />);
      });
    }
    expect(needsUpdateSpy).toHaveBeenCalledTimes(mountUploads);
    expect(setMatrixSpy).toHaveBeenCalledTimes(mountMatrices);

    // Changing clockMinutes updates sky and lamp emissive without re-uploading static instance matrices.
    const daySky = scene.background.getHexString();
    await act(async () => {
      view.rerender(<PrevizCanvas frame={worldFrame({ clockMinutes: 22 * 60, timeSec: 0.2 })} labelPortal={labelPortal} />);
    });
    expect(scene.background.getHexString()).not.toBe(daySky);
    expect(instanced.some((mesh) => mesh.material.emissiveIntensity === 1)).toBe(true);
    expect(needsUpdateSpy).toHaveBeenCalledTimes(mountUploads);
    expect(setMatrixSpy).toHaveBeenCalledTimes(mountMatrices);

    // Replacing world reference invalidates memoization and uploads the new layout.
    const editedWorld = {
      ...world,
      paths: [...world.paths, { id: 'track-1', kind: 'track', sides: 'open', width: 4, points: [[-20, 0], [-20, 50]] }],
    };
    await act(async () => {
      view.rerender(<PrevizCanvas frame={worldFrame({ world: editedWorld, clockMinutes: 22 * 60 })} labelPortal={labelPortal} />);
    });
    expect(needsUpdateSpy.mock.calls.length).toBeGreaterThan(mountUploads);
  } finally {
    if (view) await act(async () => { view.unmount(); });
    setMatrixSpy.mockRestore();
    needsUpdateSpy.mockRestore();
  }
});

it('skips Limb quaternion recomputation when coordinates are unchanged and updates when they move', async () => {
  const labelPortal = { current: document.createElement('div') };
  const frameWithHand = (target, timeSec) => ({
    ...FRAME,
    timeSec,
    actors: [actor('lead', [0, 0, 0], { hands: { left: { target: [...target], weight: 1 } } })],
  });

  const quatSpy = vi.spyOn(Quaternion.prototype, 'setFromUnitVectors');
  let view;
  try {
    await act(async () => { view = render(<PrevizCanvas frame={frameWithHand([0.3, 1.18, 0.23], 0)} labelPortal={labelPortal} />); });
    const mountCalls = quatSpy.mock.calls.length;
    expect(mountCalls).toBe(2); // upper arm + forearm

    // Fresh target array with identical coordinates must skip quaternion recomputation.
    await act(async () => { view.rerender(<PrevizCanvas frame={frameWithHand([0.3, 1.18, 0.23], 0.1)} labelPortal={labelPortal} />); });
    expect(quatSpy).toHaveBeenCalledTimes(mountCalls);

    // Moving the hand target updates limb transforms.
    await act(async () => { view.rerender(<PrevizCanvas frame={frameWithHand([0.45, 1.35, 0.4], 0.2)} labelPortal={labelPortal} />); });
    expect(quatSpy.mock.calls.length).toBeGreaterThan(mountCalls);
  } finally {
    if (view) await act(async () => { view.unmount(); });
    quatSpy.mockRestore();
  }
});

it('updates set-mode static greybox parts and practical lights when dark state or greybox reference changes', async () => {
  const labelPortal = { current: document.createElement('div') };
  const greybox = {
    zones: [{ id: 'stage', color: '#445566' }],
    parts: [
      { id: 'floor', type: 'box', size: [20, 0.1, 14], position: [0, -0.05, 0], rotationDegrees: [0, 0, 0], zone: 'stage' },
      { id: 'lamp-1', type: 'cylinder', radius: 0.2, height: 2, position: [2, 1, 0], rotationDegrees: [0, 0, 0], light: 'lamp' },
    ],
  };
  const setFrame = (overrides = {}) => ({ ...FRAME, greybox, clockMinutes: null, ...overrides });
  let view;
  try {
    await act(async () => { view = render(<PrevizCanvas frame={setFrame()} labelPortal={labelPortal} />); });
    const { scene } = canvas.canvases.at(-1).state();
    const countPointLights = () => {
      let count = 0;
      scene.traverse((node) => { if (node.isPointLight) count += 1; });
      return count;
    };
    expect(countPointLights()).toBe(0);

    // Switching to night turns on the practical lamp light.
    await act(async () => { view.rerender(<PrevizCanvas frame={setFrame({ clockMinutes: 22 * 60 })} labelPortal={labelPortal} />); });
    expect(countPointLights()).toBe(1);

    // Adding a second practical lamp in a new greybox reference updates immediately.
    const nextGreybox = {
      ...greybox,
      parts: [...greybox.parts, { id: 'lamp-2', type: 'cylinder', radius: 0.2, height: 2, position: [-2, 1, 0], rotationDegrees: [0, 0, 0], light: 'lamp' }],
    };
    await act(async () => { view.rerender(<PrevizCanvas frame={setFrame({ greybox: nextGreybox, clockMinutes: 22 * 60 })} labelPortal={labelPortal} />); });
    expect(countPointLights()).toBe(2);
  } finally {
    if (view) await act(async () => { view.unmount(); });
  }
});

it('poses a Catalog humanoid on its mark, seeks its gait, and keeps the fallback for an invalid attachment', async () => {
  const { glb } = buildProceduralHumanoidGlb({ style: 'stylized' });
  const { doc, bin } = parseGlb(glb);
  const externalAsset = serializeGlb({ ...doc, images: [{ uri: 'https://example.invalid/texture.png' }] }, bin);
  const fetchMock = vi.fn(async (url) => new Response(url === '/data/models/lead.glb' ? glb : externalAsset));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const labelPortal = { current: document.createElement('div') };
    const castModels = { lead: 'lead.glb', rider: 'unavailable.glb' };
    const target = [0.3, 1.18, 0.23];
    const lead = actor('lead', [2, 0, 1], { facingDegrees: 90, scale: 1.5, hands: { left: { target, weight: 1 } } });
    const frame = { ...FRAME, timeSec: 0, actors: [lead, FRAME.actors[1]] };
    const view = render(<PrevizCanvas frame={frame} castModels={castModels} labelPortal={labelPortal} />);
    const { scene } = canvas.canvases.at(-1).state();
    const avatar = () => scene.getObjectByName('Previz Cast Avatar');
    await waitFor(() => expect(avatar()).toBeDefined());

    const mark = avatar().parent.parent;
    expect(mark.position.toArray()).toEqual(lead.position);
    expect(mark.rotation.y).toBeCloseTo(Math.PI / 2);
    expect(avatar().parent.scale.x).toBe(lead.scale);
    const boneAt = (name) => {
      const bone = avatar().getObjectByProperty('name', `mixamorig${name}`);
      return avatar().worldToLocal(bone.getWorldPosition(new Vector3()));
    };
    expect(boneAt('LeftHand').distanceTo(new Vector3(...target))).toBeLessThan(1e-5);
    expect(labelPortal.current.textContent).toContain('Example rider');
    const rider = scene.children.find((child) => child.position.equals(new Vector3(...FRAME.actors[1].position)));
    let capsule = false;
    rider.traverse((object) => { capsule ||= object.geometry?.type === 'CapsuleGeometry'; });
    expect(capsule).toBe(true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/data/models/lead.glb', '/data/models/unavailable.glb']);

    const seek = (timeSec) => view.rerender(
      <PrevizCanvas frame={{ ...frame, timeSec, actors: [{ ...lead, pose: 'walk' }, frame.actors[1]] }} castModels={castModels} labelPortal={labelPortal} />,
    );
    seek(0.1);
    const foot = boneAt('LeftFoot');
    seek(0.6);
    expect(foot.distanceTo(boneAt('LeftFoot'))).toBeGreaterThan(0.1);
    seek(0.1);
    expect(foot.distanceTo(boneAt('LeftFoot'))).toBeLessThan(1e-6);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('directing in the orbit view', () => {
  const labelPortal = { current: document.createElement('div') };
  // A step right in front of the lead: its outline passes within a meter of every press on them.
  const SET = { parts: [...FRAME.greybox.parts, { id: 'step', type: 'box', size: [3, 0.2, 0.4], position: [0, 0.1, 0.9], rotationDegrees: [0, 0, 0] }] };
  const TORSO = [0, 0.9, 0];

  beforeAll(() => {
    const proto = HTMLElement.prototype;
    proto.setPointerCapture ??= () => {};
    proto.hasPointerCapture ??= () => false;
    proto.releasePointerCapture ??= () => {};
  });

  async function direct(props = {}, { frame = { ...FRAME, greybox: SET }, allow = true } = {}) {
    const spies = { onSelect: vi.fn(), onGrab: vi.fn(() => allow), onMove: vi.fn() };
    const orbitRef = { current: null };
    const scene = (changes = {}) => <PrevizCanvas frame={frame} labelPortal={labelPortal} orbit orbitRef={orbitRef} actorHandle={{ selectedId: 'rider', ...spies }} {...props} {...changes} />;
    let view;
    await act(async () => { view = render(scene()); });
    const handle = canvas.canvases.at(-1);
    // The controls turn and zoom by the share of the surface that the pointer crossed.
    Object.defineProperties(handle.state().surface, { clientWidth: { value: 1600 }, clientHeight: { value: 900 } });
    let time = 0;
    const settle = () => { for (let i = 0; i < 60; i++) handle.frame(time += 1 / 60); };
    settle();
    const [from, to] = [handle.project([0, 0, 0]), handle.project([2, 0, 0])];
    const torso = handle.project(TORSO);
    const path = (share) => ({ x: torso.x + Math.round((to.x - from.x) * share), y: torso.y + Math.round((to.y - from.y) * share) });
    return {
      ...spies, handle, settle, view: () => orbitRef.current.getView(), rerender: (changes) => act(async () => { view.rerender(scene(changes)); }),
      torso, path,
      dragTo: (share, init) => {
        handle.pointer('pointerdown', { ...torso, ...init });
        for (const part of [0.2, 0.6, 1]) handle.pointer('pointermove', { ...path(part * share), ...init });
      },
      /** Where the lead is drawn. */
      lead: () => handle.state().scene.children.filter((child) => child.isGroup && child.children.length).map((child) => child.position.toArray()),
    };
  }

  it('draws a dragged person under the pointer and hands over one move when the drag ends', async () => {
    const stage = await direct();
    const before = stage.view();
    stage.dragTo(1);
    expect(stage.onMove).not.toHaveBeenCalled();
    const [x, y, z] = stage.lead().find((position) => position[0] > 1 && position[0] < 3);
    expect(x).toBeCloseTo(2, 1);
    expect([y, Math.abs(z) < 0.05]).toEqual([0, true]);

    stage.handle.pointer('pointerup', stage.path(1));
    stage.handle.pointer('pointermove', stage.path(2));
    expect(stage.onGrab.mock.calls).toEqual([['lead']]);
    expect(stage.onMove.mock.calls).toEqual([['lead', [x, 0, z]]]);
    expect(stage.onSelect).not.toHaveBeenCalled();
    stage.settle();
    expect(stage.view()).toEqual(before);
  });

  it('selects on a click, also when the pointer shakes, and never moves', async () => {
    const stage = await direct();
    const near = { x: stage.torso.x + 2, y: stage.torso.y + 1 };
    stage.handle.pointer('pointerdown', stage.torso);
    stage.handle.pointer('pointermove', near);
    stage.handle.pointer('pointerup', near);
    expect(stage.onSelect.mock.calls).toEqual([['lead']]);
    expect(stage.onGrab).not.toHaveBeenCalled();
    expect(stage.onMove).not.toHaveBeenCalled();
  });

  it.each([
    ['Escape', () => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); })],
    ['a cancelled pointer', (stage) => stage.handle.pointer('pointercancel')],
    ['a playhead that moves', (stage) => stage.rerender({ frame: { ...FRAME, greybox: SET, timeSec: 1 } })],
    ['orbit turned off', (stage) => stage.rerender({ orbit: false })],
  ])('puts the person back without a move on %s', async (_name, interrupt) => {
    const stage = await direct();
    stage.dragTo(1);
    expect(stage.lead()).not.toContainEqual([0, 0, 0]);
    await interrupt(stage);
    expect(stage.lead()).toContainEqual([0, 0, 0]);
    stage.handle.pointer('pointermove', stage.path(1.5));
    stage.handle.pointer('pointerup', stage.path(1.5));
    expect(stage.lead()).toContainEqual([0, 0, 0]);
    expect(stage.onMove).not.toHaveBeenCalled();
    expect(stage.onSelect).not.toHaveBeenCalled();
  });

  it('leaves a person where they are when the drag is refused', async () => {
    const stage = await direct({}, { allow: false });
    const before = stage.view();
    stage.dragTo(1);
    expect(stage.lead()).toContainEqual([0, 0, 0]);
    stage.handle.pointer('pointerup', stage.path(1));
    stage.settle();
    expect(stage.onGrab).toHaveBeenCalledTimes(1);
    expect(stage.onMove).not.toHaveBeenCalled();
    expect(stage.view()).toEqual(before);
  });

  it('gives a second finger the view: the person goes back and the two fingers zoom', async () => {
    const stage = await direct();
    const touch = { pointerType: 'touch' };
    const distance = () => { const { position, target } = stage.view(); return new Vector3(...position).distanceTo(new Vector3(...target)); };
    const before = distance();
    stage.dragTo(1, touch);
    const [one, two] = [stage.path(1), { x: stage.path(1).x + 100, y: stage.path(1).y + 100 }];
    stage.handle.pointer('pointerdown', { ...two, ...touch, pointerId: 2, isPrimary: false });
    expect(stage.lead()).toContainEqual([0, 0, 0]);
    stage.handle.pointer('pointermove', { x: two.x + 200, y: two.y + 200, ...touch, pointerId: 2, isPrimary: false });
    stage.handle.pointer('pointerup', { x: two.x + 200, y: two.y + 200, ...touch, pointerId: 2, isPrimary: false });
    stage.handle.pointer('pointerup', { ...one, ...touch });
    stage.settle();
    expect(distance()).toBeLessThan(before * 0.8);
    expect(stage.onMove).not.toHaveBeenCalled();
  });

  it('turns the view for a drag on the floor, or on a person without handles', async () => {
    for (const [props, from] of [[{}, [-4, 0, 3]], [{ actorHandle: undefined }, TORSO]]) {
      const stage = await direct(props);
      const before = stage.view();
      const at = stage.handle.project(from);
      stage.handle.pointer('pointerdown', at);
      stage.handle.pointer('pointermove', { x: at.x + 120, y: at.y });
      stage.handle.pointer('pointerup', { x: at.x + 120, y: at.y });
      stage.settle();
      expect(stage.view().position[0]).not.toBeCloseTo(before.position[0], 1);
      expect(stage.view().target).toEqual(before.target);
      expect(stage.lead()).toContainEqual([0, 0, 0]);
      await close();
    }
  });

  it('picks someone far away who is only a few pixels wide, and nobody behind a wall', async () => {
    const far = { ...FRAME, actors: [actor('far', [0, 0, -60])] };
    const open = await direct({}, { frame: far });
    const beside = open.handle.project([0, 0.9, -60]);
    open.handle.tap({ x: beside.x + 11, y: beside.y });
    expect(open.onSelect.mock.calls).toEqual([['far']]);
    await close();

    const wall = { id: 'wall', type: 'box', size: [6, 4, 0.2], position: [0, 2, 2], rotationDegrees: [0, 0, 0] };
    const walled = await direct({}, { frame: { ...FRAME, greybox: { parts: [wall] } } });
    walled.handle.tap(walled.torso);
    expect(walled.onSelect).not.toHaveBeenCalled();
  });

  it('keeps the picture of an orbit view as the shot camera, through the lens of the shot', async () => {
    const stage = await direct({ orbitLensMm: 85 });
    const floor = stage.handle.project([-4, 0, 3]);
    stage.handle.pointer('pointerdown', floor);
    stage.handle.pointer('pointermove', { x: floor.x + 90, y: floor.y - 40 });
    stage.handle.pointer('pointerup', { x: floor.x + 90, y: floor.y - 40 });
    stage.settle();
    const seen = () => {
      const { camera } = stage.handle.state();
      camera.updateMatrixWorld();
      return [[0, 1.7, 0], [4, 0, -1], [-3, 2, 4]].map((point) => new Vector3(...point).project(camera).toArray().slice(0, 2));
    };
    const orbit = seen();
    const shot = { camera: [] };
    const [kept] = keepView(shot, 0, cameraFromView(stage.view(), 85)).camera;
    await stage.rerender({ orbit: false, frame: { ...FRAME, camera: { ...kept, aspect: '9:16' } } });
    stage.settle();
    for (const [i, point] of seen().entries()) for (const axis of [0, 1]) expect(point[axis]).toBeCloseTo(orbit[i][axis], 2);
  });
});
