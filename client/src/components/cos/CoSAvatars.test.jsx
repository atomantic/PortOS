import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CyberCoSAvatar from './CyberCoSAvatar';
import EsotericCoSAvatar from './EsotericCoSAvatar';
import MiniCharacterCoSAvatar from './MiniCharacterCoSAvatar';
import MuseCoSAvatar from './MuseCoSAvatar';
import NexusCoSAvatar from './NexusCoSAvatar';
import SigilCoSAvatar from './SigilCoSAvatar';

const canvas = vi.hoisted(() => ({ canvases: null }));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas();
  canvas.canvases = canvases;
  return { ThreeCanvas: TestCanvas };
});
vi.mock('../../lib/three/controls.jsx', () => ({ OrbitControls: () => null }));
// The GLB avatars load an invented model through the real GLTF hooks.
vi.mock('../../lib/three/assetLoader.js', async () => {
  const { syntheticGltf } = await import('../../test/syntheticModels.js');
  return { useLoadedAsset: (_Loader, url) => syntheticGltf(url), preloadAsset() {}, clearAsset() {} };
});
vi.mock('./CoSCanvasGuard', () => ({ default: ({ children }) => children }));
vi.mock('../../hooks/usePrefersReducedMotion', () => ({ default: () => false }));

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true })));
});
afterEach(() => { vi.unstubAllGlobals(); });

const nodesIn = (scene) => {
  const nodes = [];
  scene.traverse((node) => nodes.push(node));
  return nodes;
};
const materialsOf = (node) => [node.material].flat().filter(Boolean);
const colorsIn = (scene) => nodesIn(scene).flatMap((node) => [
  ...(node.isLight ? [node.color.getHexString()] : []),
  ...materialsOf(node).map((material) => `${material.color?.getHexString()}/${material.emissive?.getHexString()}`),
]);

it.each([
  ['cyber', CyberCoSAvatar],
  ['esoteric', EsotericCoSAvatar],
  ['mini-character', MiniCharacterCoSAvatar],
  ['muse', MuseCoSAvatar],
  ['nexus', NexusCoSAvatar],
  ['sigil', SigilCoSAvatar],
])('draws the %s avatar, restyles it with the agent state and disposes it', async (_name, Avatar) => {
  let view;
  await act(async () => { view = render(<Avatar state="coding" speaking={false} />); });
  const handle = canvas.canvases.at(-1);
  handle.frame(1);
  const { scene } = handle.state();
  expect(nodesIn(scene).filter((node) => node.isMesh).length).toBeGreaterThan(0);
  for (const node of nodesIn(scene)) {
    const transform = [...node.position.toArray(), ...node.quaternion.toArray(), ...node.scale.toArray()];
    expect(transform.every(Number.isFinite), `${node.type} ${node.name}`).toBe(true);
  }
  const coding = colorsIn(scene);

  await act(async () => { view.rerender(<Avatar state="sleeping" speaking={false} />); });
  handle.frame(1);
  expect(colorsIn(scene)).not.toEqual(coding);

  // A GLB avatar's model meshes share the loader cache's resources, which must outlive it.
  const resources = new Set();
  const cached = new Set();
  for (const node of nodesIn(scene)) {
    const bucket = node.name === 'Body' || node.name === 'Head' ? cached : resources;
    for (const resource of [node.geometry, ...materialsOf(node)]) if (resource) bucket.add(resource);
  }
  const disposed = new Set();
  for (const resource of [...resources, ...cached]) resource.addEventListener('dispose', () => disposed.add(resource));
  expect(resources.size).toBeGreaterThan(0);
  view.unmount();
  expect([...resources].filter((resource) => !disposed.has(resource))).toEqual([]);
  expect([...cached].filter((resource) => disposed.has(resource))).toEqual([]);
});
