import { expect, it, vi } from 'vitest';
import { runPrevizScenario } from '../../test/sceneParity/catalogScenario.jsx';
import previz from '../../test/sceneParity/previz.json';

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

// Same proxies, practicals, lights and camera as the react-three-fiber renderer this replaced (golden recorded from it).
it('draws the recorded previz frame over its set by night and by day, then over the world', async () => {
  expect(await runPrevizScenario({ canvases: canvas.canvases })).toEqual(previz);
});
