import { expect, it, vi } from 'vitest';
import { runGlbScenario } from '../../test/sceneParity/viewerScenario.jsx';
import glb from '../../test/sceneParity/glb.json';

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
// An invented model and a stand-in panorama through the real GLTF and environment hooks.
vi.mock('../../lib/three/assetLoader.js', async () => {
  const { DataTexture } = await import('three');
  const { syntheticGlb } = await import('../../test/sceneParity/syntheticModels.js');
  const panorama = new DataTexture();
  return { useLoadedAsset: (Loader, url) => (Loader.name === 'HDRLoader' ? panorama : syntheticGlb(url)), preloadAsset() {}, clearAsset() {} };
});
vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal();
  const prefiltered = () => ({ fromEquirectangular: () => ({ texture: new actual.Texture(), dispose() {} }), dispose() {} });
  return { ...actual, PMREMGenerator: vi.fn(function PMREMGenerator() { return prefiltered(); }) };
});

// Same lights, environment, fitted camera and isolate/highlight/pose views as the react-three-fiber renderer this replaced (golden recorded from it).
it('frames, relights, isolates, highlights and poses the recorded model', async () => {
  expect(await runGlbScenario({ canvases: canvas.canvases })).toEqual(glb);
});
