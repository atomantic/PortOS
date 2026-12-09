import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import golden from '../../test/sceneParity/goals.json';
import { runGoalsScenario } from '../../test/sceneParity/goalsScenario.jsx';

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
vi.mock('../../hooks/useDefaultModel', () => ({
  default: () => ({ mode: 'auto', providerId: '', model: '', effort: '', activeProvider: null, loading: false }),
  defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }),
}));
vi.mock('../ui/Toast', () => ({ default: Object.assign(() => {}, { error() {}, success() {} }) }));
vi.mock('../../services/apiGoals.js', () => ({ createGoal: vi.fn(), organizeGoals: vi.fn() }));
vi.mock('./GoalDetailPanel', async (importOriginal) => ({ ...await importOriginal(), default: () => null }));

// Labels rasterize through a 2D context and the bundled font, neither of which the DOM shim provides.
let contextSpy;
beforeEach(() => {
  const ctx = { measureText: (line) => ({ width: line.length * 32 }), strokeText() {}, fillText() {} };
  contextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
  Object.defineProperty(document, 'fonts', { configurable: true, value: { load: () => Promise.resolve([]) } });
});
afterEach(() => {
  contextSpy.mockRestore();
  delete document.fonts;
});

// Same fitted camera, scene graph and pointer delivery as the react-three-fiber renderer this replaced (golden recorded from it).
it('builds the recorded goals scene and selects, hovers and clears through the same pointer events', async () => {
  expect(await runGoalsScenario({ canvases: canvas.canvases })).toEqual(golden);
});
