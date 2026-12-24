// The Goals tree's 3D scene and its pointer events; GoalsTreeView.test.jsx covers the DOM around it with the canvas stubbed.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useParams } from '../../lib/router/index.js';
import GoalsTreeView from './GoalsTreeView';
import { layoutGoalNodes } from './goalTreeLayout';

const canvas = vi.hoisted(() => ({ canvases: null }));
vi.mock('../../lib/three/canvas.jsx', async () => {
  const { createTestCanvas } = await import('../../test/sceneHostCanvas.jsx');
  const { TestCanvas, canvases } = createTestCanvas();
  canvas.canvases = canvases;
  return { ThreeCanvas: TestCanvas };
});
vi.mock('../../lib/three/controls.jsx', () => ({ OrbitControls: () => null }));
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

// Invented placeholder goals.
const DATA = {
  flat: [
    { id: 'g1', title: 'Example apex', category: 'mastery', horizon: 'lifetime', goalType: 'apex' },
    { id: 'g2', title: 'Example practice', category: 'mastery', horizon: '5-year', parentId: 'g1' },
    { id: 'g3', title: 'Example craft', category: 'creative', horizon: '3-year', parentId: 'g1', status: 'completed' },
  ],
};

it('draws the goals and hovers, selects and clears them through pointer events', async () => {
  let path;
  function LocationProbe() {
    path = useLocation().pathname;
    return null;
  }
  function RoutedTree() {
    return <GoalsTreeView data={DATA} onRefresh={() => {}} selectedGoalId={useParams().goalId} />;
  }
  const view = render(
    <MemoryRouter initialEntries={['/goals/tree']}>
      <Routes>
        <Route path="/goals/tree" element={<RoutedTree />} />
        <Route path="/goals/tree/:goalId" element={<RoutedTree />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
  await act(async () => {});
  const handle = canvas.canvases.at(-1);
  handle.frame(1);
  const count = () => {
    let meshes = 0;
    handle.state().scene.traverse((node) => { if (node.isMesh) meshes += 1; });
    return meshes;
  };
  const labelled = count();
  const nodes = new Map(layoutGoalNodes(DATA.flat).nodes.map((node) => [node.id, node]));
  const at = (id) => {
    const { x, y, z } = nodes.get(id);
    return handle.project([x, y, z]);
  };
  const tooltip = () => view.container.querySelector('.top-14')?.textContent ?? '';

  handle.pointer('pointermove', at('g2'));
  expect(tooltip()).toContain('Example practice');
  expect(tooltip()).not.toContain('Completed');
  handle.pointer('pointermove', at('g3'));
  expect(tooltip()).toContain('Completed');
  handle.pointer('pointermove', { x: 5, y: 5 });
  expect(tooltip()).toBe('');

  handle.tap(at('g3'));
  await act(async () => {});
  expect(path).toBe('/goals/tree/g3');
  // A drag that ends on empty space keeps the selection; a tap there clears it.
  handle.pointer('pointerdown', { x: 5, y: 5 });
  handle.pointer('pointermove', { x: 60, y: 5 });
  handle.pointer('click', { x: 60, y: 5 });
  await act(async () => {});
  expect(path).toBe('/goals/tree/g3');
  handle.tap({ x: 5, y: 5 });
  await act(async () => {});
  expect(path).toBe('/goals/tree');

  fireEvent.click(screen.getByRole('button', { name: 'Labels' }));
  handle.frame(2);
  expect(count()).toBeLessThan(labelled);
  view.unmount();
});
