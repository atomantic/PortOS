import { act, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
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
