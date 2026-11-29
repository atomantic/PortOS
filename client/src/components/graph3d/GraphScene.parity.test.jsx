import { expect, it, vi } from 'vitest';
import golden from '../../test/sceneParity/graph.json';
import { runGraphScenario } from '../../test/sceneParity/graphScenario.jsx';
import { createTestCanvas } from '../../test/sceneHostCanvas.jsx';

vi.mock('../../lib/three/controls.jsx', async () => {
  const { useEffect, useState } = await import('react');
  const { useThree } = await import('../../lib/three/sceneContext.jsx');
  const { Vector3 } = await import('three');
  const { stubControlsModule } = await import('../../test/sceneParity/harness.js');
  return stubControlsModule({ useEffect, useState, useThree, Vector3 });
});

// Same scene graph and pointer delivery as the react-three-fiber renderer this replaced (golden recorded from it).
it('builds the recorded graph scene and delivers hover, select, focus and missed clicks in its order', () => {
  const { TestCanvas, canvases } = createTestCanvas();
  expect(runGraphScenario({ Canvas: TestCanvas, canvases })).toEqual(golden);
});
