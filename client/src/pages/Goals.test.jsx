import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import socket from '../services/socket';
import { getGoalsTree, updateGoal } from '../services/apiGoals.js';
import Goals, { TABS } from './Goals';
import { expectPageNavTabs } from '../test/pageNavTabAssertions.js';

vi.mock('../services/apiGoals.js', async (importOriginal) => ({
  ...await importOriginal(),
  getGoalsTree: vi.fn(),
  updateGoal: vi.fn(),
}));
vi.mock('../services/socket', () => {
  const handlers = new Map();
  return { default: {
    connected: true,
    on: (event, fn) => handlers.set(event, fn),
    off: (event) => handlers.delete(event),
    dispatch: (event) => handlers.get(event)?.(),
  } };
});
vi.mock('../services/apiMeatspace.js', () => ({ getActivities: async () => [] }));
vi.mock('../services/apiCalendar.js', () => ({ getCalendarAccounts: async () => [] }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: async () => ({ timezone: 'UTC' }) }));
vi.mock('../hooks/useInstanceFeatures.js', () => ({
  useInstanceFeatures: () => ({ features: [], groups: [] }),
}));
vi.mock('../services/apiDefaultModel.js', () => ({ getActiveProvider: async () => null }));
vi.mock('../components/MortalLoomBanner', () => ({ default: () => null }));
vi.mock('../lib/three/canvas.jsx', () => ({ ThreeCanvas: () => null }));

const parent = {
  id: 'g-1', title: 'Build a model boat', category: 'mastery', horizon: '5-year',
  status: 'active', updatedAt: '2026-01-01T00:00:00.000Z',
};
const child = { ...parent, id: 'g-2', title: 'Paint the hull', parentId: parent.id };
const makeTree = (goal = parent) => ({ roots: [{ ...goal, children: [child] }], flat: [goal, child] });
const dispatchChange = () => act(async () => { socket.dispatch('goals:changed'); });

// Goals derives its tab bar from the nav manifest's `tabGroup: 'goals'` (#6365)
// — this pins that TABS stays in sync (id, label, declaration order) and that
// every manifest tab has a presentation entry (icon) in Goals.jsx, which would
// otherwise only surface as a thrown import-time error. The page-local
// "List"/"Tree" labels differ from the manifest's "Goals"/"Goals Tree" via
// the manifest's `tabLabel`.
describe('Goals TABS ↔ nav manifest', () => {
  it('renders the goals tabGroup in page order with a presentation entry each', () => {
    expectPageNavTabs(TABS, [
      'list:List', 'tree:Tree', 'longevity:Longevity',
    ]);
  });
});

describe('Goals tree read', () => {
  const renderGoals = (path = '/goals/list') => render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="/goals/:tab/:goalId?" element={<Goals />} /></Routes>
    </MemoryRouter>,
  );

  beforeEach(() => {
    getGoalsTree.mockReset();
    updateGoal.mockReset();
  });

  it('shows a failed read with Retry instead of an empty goal list', async () => {
    getGoalsTree.mockRejectedValueOnce(new Error('tree unavailable'));
    renderGoals();
    expect(await screen.findByText('Could not load goals')).toBeInTheDocument();
    expect(screen.getByText('tree unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Search goals' })).toBeNull();

    getGoalsTree.mockResolvedValueOnce(makeTree());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^Paint the hull/ })).toBeInTheDocument();
    expect(screen.queryByText('Could not load goals')).toBeNull();
  });

  it('refreshes from the socket and keeps list expansion, scroll and the open detail', async () => {
    getGoalsTree.mockResolvedValueOnce(makeTree());
    renderGoals('/goals/list/g-1');
    const detail = await screen.findByRole('region', { name: 'Goal details' });
    const collapse = screen.getByRole('button', { name: 'Collapse Build a model boat' });
    const listScroll = collapse.closest('.overflow-y-auto');
    await userEvent.setup().click(collapse);
    listScroll.scrollTop = 90;
    detail.scrollTop = 120;

    getGoalsTree.mockResolvedValueOnce(makeTree({ ...parent, title: 'Build a sailing model' }));
    await dispatchChange();

    expect(getGoalsTree).toHaveBeenCalledTimes(2);
    expect(within(detail).getByRole('heading', { name: 'Build a sailing model' })).toBeInTheDocument();
    const expand = screen.getByRole('button', { name: 'Expand Build a sailing model', expanded: false });
    expect(expand.closest('.overflow-y-auto')).toBe(listScroll);
    expect(listScroll.scrollTop).toBe(90);
    expect(detail.scrollTop).toBe(120);
  });

  it('refreshes the tree without resetting the goal browser or open detail', async () => {
    getGoalsTree.mockResolvedValueOnce(makeTree());
    renderGoals('/goals/tree/g-1');
    const detail = await screen.findByRole('region', { name: 'Goal details' });
    const browse = screen.getByText('Browse goals').parentElement;
    const listScroll = within(browse).getByRole('list', { hidden: true });
    browse.open = true;
    listScroll.scrollTop = 75;
    detail.scrollTop = 120;

    getGoalsTree.mockResolvedValueOnce(makeTree({ ...parent, title: 'Build a sailing model' }));
    await dispatchChange();

    expect(within(detail).getByRole('heading', { name: 'Build a sailing model' })).toBeInTheDocument();
    expect(browse).toHaveAttribute('open');
    expect(within(browse).getByText('Build a sailing model')).toBeInTheDocument();
    expect(listScroll.scrollTop).toBe(75);
    expect(detail.scrollTop).toBe(120);
  });

  it('keeps the last successful tree when an event refresh fails', async () => {
    getGoalsTree.mockResolvedValueOnce(makeTree());
    renderGoals('/goals/list/g-1');
    const detail = await screen.findByRole('region', { name: 'Goal details' });

    getGoalsTree.mockRejectedValueOnce(new Error('tree unavailable'));
    await dispatchChange();

    expect(screen.getByRole('alert')).toHaveTextContent('tree unavailable');
    expect(within(detail).getByRole('heading', { name: parent.title })).toBeInTheDocument();

    getGoalsTree.mockResolvedValueOnce(makeTree({ ...parent, title: 'Build a sailing model' }));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await within(detail).findByRole('heading', { name: 'Build a sailing model' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('applies the title response immediately and lets the socket reconcile the tree', async () => {
    const saved = { ...parent, title: 'Build a sailing model', updatedAt: '2026-01-02T00:00:00.000Z' };
    getGoalsTree.mockResolvedValueOnce(makeTree());
    updateGoal.mockResolvedValueOnce(saved);
    renderGoals('/goals/list/g-1');
    const detail = await screen.findByRole('region', { name: 'Goal details' });
    const user = userEvent.setup();
    await user.click(within(detail).getByRole('button', { name: 'Edit' }));
    const title = within(detail).getByRole('textbox', { name: 'Title' });
    await user.clear(title);
    await user.type(title, saved.title);
    await user.click(within(detail).getByRole('button', { name: 'Save' }));

    expect(await within(detail).findByRole('heading', { name: saved.title })).toBeInTheDocument();
    expect(updateGoal).toHaveBeenCalledExactlyOnceWith(parent.id, expect.objectContaining({ title: saved.title }));
    expect(getGoalsTree).toHaveBeenCalledTimes(1);

    const remote = { ...saved, title: 'Build a racing model', updatedAt: '2026-01-03T00:00:00.000Z' };
    getGoalsTree.mockResolvedValueOnce(makeTree(remote));
    await dispatchChange();

    expect(within(detail).getByRole('heading', { name: remote.title })).toBeInTheDocument();
    expect(getGoalsTree).toHaveBeenCalledTimes(2);
  });
});

it.each([
  [['active', undefined, 'completed', 'abandoned'], '2 active of 4 goals'],
  [['active'], '1 active goal'],
])('counts the active goals beside the title for %j', async (statuses, text) => {
  const flat = statuses.map((status, i) => ({ ...parent, id: `g-${i}`, status }));
  getGoalsTree.mockReset().mockResolvedValueOnce({ roots: flat, flat });
  render(<MemoryRouter initialEntries={['/goals/list']}><Routes><Route path="/goals/:tab/:goalId?" element={<Goals />} /></Routes></MemoryRouter>);
  expect(await screen.findByText(text)).toBeInTheDocument();
});
