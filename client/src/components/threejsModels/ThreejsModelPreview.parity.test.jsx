import { expect, it, vi } from 'vitest';
import { runModelPreviewScenario } from '../../test/sceneParity/viewerScenario.jsx';
import modelPreview from '../../test/sceneParity/modelPreview.json';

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
// The environment's PMREM pass needs a real renderer; a stand-in texture marks where it lands.
vi.mock('../../lib/threejsEnvironment', async (importOriginal) => {
  const actual = await importOriginal();
  const { Texture } = await import('three');
  return { ...actual, createSculptEnvironmentTarget: () => ({ texture: new Texture(), dispose() {} }) };
});

// Same parts, materials, lights, fitted camera, selection, explode and inspection modes as the react-three-fiber renderer this replaced (golden recorded from it).
it('builds, selects, explodes and inspects the recorded model', async () => {
  expect(await runModelPreviewScenario({ canvases: canvas.canvases })).toEqual(modelPreview);
});
