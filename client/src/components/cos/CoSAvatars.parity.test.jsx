import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAvatarScenario } from '../../test/sceneParity/avatarScenario.jsx';
import cyber from '../../test/sceneParity/avatars/cyber.json';
import esoteric from '../../test/sceneParity/avatars/esoteric.json';
import mini from '../../test/sceneParity/avatars/mini.json';
import muse from '../../test/sceneParity/avatars/muse.json';
import nexus from '../../test/sceneParity/avatars/nexus.json';
import sigil from '../../test/sceneParity/avatars/sigil.json';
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
vi.mock('../../lib/three/controls.jsx', async () => {
  const { useEffect, useState } = await import('react');
  const { useThree } = await import('../../lib/three/sceneContext.jsx');
  const { Vector3 } = await import('three');
  const { stubControlsModule } = await import('../../test/sceneParity/harness.js');
  return stubControlsModule({ useEffect, useState, useThree, Vector3 });
});
// The GLB avatars load an invented model through the real GLTF hooks.
vi.mock('../../lib/three/assetLoader.js', async () => {
  const { syntheticGltf } = await import('../../test/sceneParity/avatarScenario.jsx');
  return { useLoadedAsset: (_Loader, url) => syntheticGltf(url), preloadAsset() {}, clearAsset() {} };
});
vi.mock('./CoSCanvasGuard', () => ({ default: ({ children }) => children }));
vi.mock('../../hooks/usePrefersReducedMotion', () => ({ default: () => false }));

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true })));
});
afterEach(() => { vi.unstubAllGlobals(); });

// Same scene graph, motion and per-state styling as the react-three-fiber renderer these replaced (goldens recorded from it).
it.each([
  ['cyber', CyberCoSAvatar, cyber],
  ['esoteric', EsotericCoSAvatar, esoteric],
  ['mini-character', MiniCharacterCoSAvatar, mini],
  ['muse', MuseCoSAvatar, muse],
  ['nexus', NexusCoSAvatar, nexus],
  ['sigil', SigilCoSAvatar, sigil],
])('builds and animates the recorded %s avatar across agent states', async (_name, Avatar, golden) => {
  expect(await runAvatarScenario({ Avatar, canvases: canvas.canvases })).toEqual(golden);
});
