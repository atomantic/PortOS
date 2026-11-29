// Scene-parity script for the Goals tree view: fitted camera, nodes, edges and labels before and after selection, plus hover, select, missed-click clear and the label toggle.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from '../../lib/router/index.js';
import GoalsTreeView from '../../components/goals/GoalsTreeView';
import { layoutGoalNodes } from '../../components/goals/goalTreeLayout';
import { canvasProps } from './harness.js';

// Invented placeholder goals.
const DATA = {
  flat: [
    { id: 'g1', title: 'Example apex', category: 'mastery', horizon: 'lifetime', goalType: 'apex' },
    { id: 'g2', title: 'Example practice', category: 'mastery', horizon: '5-year', parentId: 'g1', urgency: 0.5, tags: ['shared'] },
    { id: 'g3', title: 'Example craft', category: 'creative', horizon: '3-year', parentId: 'g1', tags: ['shared'] },
  ],
};

/**
 * Renders the routed view (the test file mocks its canvas and controls) and
 * returns the record. The label rasterizer needs a 2D context and font
 * loading, which the caller stubs.
 */
export async function runGoalsScenario({ canvases }) {
  const location = { current: null };
  function LocationProbe() {
    location.current = useLocation().pathname;
    return null;
  }
  function RoutedTree() {
    const { goalId } = useParams();
    return <GoalsTreeView data={DATA} onRefresh={() => {}} selectedGoalId={goalId} />;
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
  const canvas = canvases.at(-1);
  canvas.frame(1);
  const idle = canvas.record();
  const nodes = new Map(layoutGoalNodes(DATA.flat).nodes.map((node) => [node.id, node]));
  const at = (id) => {
    const node = nodes.get(id);
    return canvas.project([node.x, node.y, node.z]);
  };
  const tooltip = () => view.container.querySelector('.top-14')?.textContent ?? null;

  const steps = [];
  canvas.pointer('pointermove', at('g2'));
  steps.push(['hover g2', tooltip()]);
  canvas.pointer('pointermove', { x: 5, y: 5 });
  steps.push(['hover empty', tooltip()]);
  canvas.tap(at('g3'));
  await act(async () => {});
  steps.push(['select g3', location.current]);
  canvas.frame(2);
  const selected = canvas.record();
  canvas.pointer('pointerdown', { x: 5, y: 5 });
  canvas.pointer('pointermove', { x: 60, y: 5 });
  canvas.pointer('click', { x: 60, y: 5 });
  await act(async () => {});
  steps.push(['dragged miss', location.current]);
  canvas.tap({ x: 5, y: 5 });
  await act(async () => {});
  steps.push(['tap miss', location.current]);
  fireEvent.click(screen.getByRole('button', { name: 'Labels' }));
  canvas.frame(3);
  const unlabelled = canvas.record();
  view.unmount();
  return { canvas: canvasProps(canvas), idle, selected, unlabelled, steps };
}
