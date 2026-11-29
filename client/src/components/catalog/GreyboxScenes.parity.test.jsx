import { expect, it, vi } from 'vitest';
import { runGreyboxScenario, runWorldScenario } from '../../test/sceneParity/catalogScenario.jsx';
import greybox from '../../test/sceneParity/greybox.json';
import world from '../../test/sceneParity/world.json';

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

// Same scene graphs, labels, picking and anchor drag as the react-three-fiber renderer these replaced (goldens recorded from it).
it('builds, selects and drags the recorded greybox layout', async () => {
  expect(await runGreyboxScenario({ canvases: canvas.canvases })).toEqual(greybox);
});

it('lights and fills the recorded world by night and indoors at noon', async () => {
  expect(await runWorldScenario({ canvases: canvas.canvases })).toEqual(world);
});
