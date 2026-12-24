import { act, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import GreyboxSceneViewer from './GreyboxSceneViewer.jsx';
import WorldViewer from './WorldViewer.jsx';

const canvas = vi.hoisted(() => ({ canvases: null }));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas();
  canvas.canvases = canvases;
  return { ThreeCanvas: TestCanvas };
});
vi.mock('../../lib/three/controls.jsx', () => ({ OrbitControls: () => null, MapControls: () => null }));

// Invented layout data.
const SCENE = {
  source: 'spec',
  zones: [],
  parts: [{ id: 'pillar', type: 'cylinder', radius: 0.5, height: 3, position: [5, 1.5, -2], rotationDegrees: [0, 0, 0] }],
  landmarks: [{ id: 'door', label: 'Example door', position: [-3, 0, 4] }],
  anchors: [{ id: 'figure', label: 'Example figure', kind: 'figure', position: [0, 0, 0], facingDegrees: 45, heightMeters: 1.7 }],
  shots: [{ id: 'wide', position: [0, 6, 16], target: [0, 1, 0], figures: [{ anchorId: 'figure' }] }],
};

it('selects parts, landmarks and anchors on press and drags an anchor across the floor', async () => {
  const proto = HTMLCanvasElement.prototype;
  proto.setPointerCapture ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
  const onSelect = vi.fn();
  const onMoveAnchor = vi.fn();
  let view;
  await act(async () => {
    view = render(<GreyboxSceneViewer Model={() => null} scene={SCENE} shotView={SCENE.shots[0]} activeShot={SCENE.shots[0]} onSelect={onSelect} onMoveAnchor={onMoveAnchor} />);
  });
  const handle = canvas.canvases.at(-1);
  // No controls are mounted to apply the shot, so aim the camera as they would.
  handle.state().camera.lookAt(...SCENE.shots[0].target);
  handle.frame(1);
  expect(view.container.textContent).toContain('Example figure');
  const press = (point) => {
    handle.pointer('pointerdown', point);
    handle.pointer('pointerup', point);
  };
  press(handle.project([5, 1.5, -1.5]));
  press(handle.project([-3, 0.1, 4]));
  const body = handle.project([0, 0.85, 0]);
  handle.pointer('pointerdown', body);
  expect(onSelect.mock.calls.map(([id]) => id)).toEqual(['parts:pillar', 'landmarks:door', 'anchors:figure']);
  handle.pointer('pointermove', { x: body.x + 40, y: body.y + 10 });
  handle.pointer('pointerup', { x: body.x + 40, y: body.y + 10 });
  handle.pointer('pointermove', { x: body.x + 80, y: body.y });
  expect(onMoveAnchor).toHaveBeenCalledTimes(1);
  const [id, [x, y, z]] = onMoveAnchor.mock.calls[0];
  expect([id, y]).toEqual(['figure', 0]);
  expect(x).toBeGreaterThan(0);
  expect(Number.isFinite(z)).toBe(true);
  await act(async () => { view.unmount(); });
});

it('places each set in the world and changes the sky between night and indoor noon', async () => {
  const world = {
    seed: 3,
    setting: 'outdoor',
    sets: [{ id: 'set-a', ingredientId: 'place-a', position: [100, 0], rotationDegrees: 30 }],
    paths: [{ id: 'main', kind: 'road', sides: 'buildings', width: 9, points: [[0, 0], [200, 0]] }],
  };
  const places = { 'place-a': { ingredient: { name: 'Example place', payload: { greybox: SCENE } }, media: [] } };
  let view;
  await act(async () => { view = render(<WorldViewer world={world} places={places} clockMinutes={21 * 60} />); });
  const handle = canvas.canvases.at(-1);
  handle.frame(1);
  const { scene } = handle.state();
  expect(view.container.textContent).toContain('Example place');
  expect(scene.children.map((child) => child.position.toArray())).toContainEqual([100, 0, 0]);
  expect(scene.children.some((child) => child.isInstancedMesh)).toBe(true);
  const night = scene.background.getHexString();
  await act(async () => { view.rerender(<WorldViewer world={{ ...world, setting: 'indoor' }} places={places} clockMinutes={12 * 60} />); });
  handle.frame(2);
  expect(scene.background.getHexString()).not.toBe(night);
  await act(async () => { view.unmount(); });
});
