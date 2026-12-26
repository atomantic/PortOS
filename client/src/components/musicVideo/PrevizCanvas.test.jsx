import { act, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { buildProceduralHumanoidGlb } from '../../../../server/lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { parseGlb, serializeGlb } from '../../../../server/lib/humanoidAvatars/metahumanImport.js';
import PrevizCanvas from './PrevizCanvas.jsx';

const canvas = vi.hoisted(() => ({ canvases: null }));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas();
  canvas.canvases = canvases;
  return { ThreeCanvas: TestCanvas };
});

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
