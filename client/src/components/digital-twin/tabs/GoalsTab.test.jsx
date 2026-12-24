import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';

vi.mock('../../../services/apiGoals.js', () => ({
  getGoals: vi.fn(),
  getLongevity: vi.fn(),
  deriveLongevity: vi.fn(),
  setBirthDate: vi.fn(),
}));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../../../services/socket', () => ({
  default: {
    on: (event, handler) => socketHandlers.set(event, handler),
    off: (event) => socketHandlers.delete(event),
    emit: vi.fn(),
  },
}));

import { getGoals, getLongevity, deriveLongevity, setBirthDate } from '../../../services/apiGoals.js';
import { formatDateNumeric } from '../../../lib/formatters';
import GoalsTab from './GoalsTab.jsx';
import { pressControl } from '../../../test/pressControl.js';

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <span data-testid="location">{pathname + search}</span>;
}

const renderTab = () => render(
  <MemoryRouter initialEntries={['/digital-twin/goals']}>
    <Routes>
      <Route path="/digital-twin/goals" element={<GoalsTab />} />
      <Route path="/goals/list" element={<span>goals list</span>} />
      <Route path="/goals/list/:goalId" element={<span>goal detail</span>} />
    </Routes>
    <LocationProbe />
  </MemoryRouter>,
);

const currentLocation = () => screen.getByTestId('location').textContent;

describe('GoalsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getGoals.mockResolvedValue({ birthDate: '1990-01-01', goals: [] });
    getLongevity.mockResolvedValue(null);
  });

  it('re-enables longevity derivation after the request fails', async () => {
    deriveLongevity.mockRejectedValueOnce(new Error('derive unavailable'));

    renderTab();
    const derive = await screen.findByRole('button', { name: 'Re-derive' });

    await act(async () => { fireEvent.click(derive); });

    expect(derive).toBeEnabled();
    expect(derive).toHaveTextContent('Re-derive');
  });

  it('distinguishes a failed goals read from a successful empty response', async () => {
    getGoals.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ goals: [] });
    renderTab();

    expect(await screen.findByText('Could not load goals.')).toBeInTheDocument();
    expect(screen.queryByText(/No goals yet/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No goals yet/)).toBeInTheDocument();
  });

  it('does not say that there are no goals when none is active', async () => {
    getGoals.mockResolvedValueOnce({ goals: [{ id: 'g1', title: 'Example', category: 'health', status: 'abandoned' }] });
    renderTab();
    expect(await screen.findByRole('link', { name: 'All goals' })).toHaveAttribute('href', '/goals/list');
    expect(screen.queryByText(/No goals yet/)).not.toBeInTheDocument();
  });

  it('the longevity card still loads and saves a birth date', async () => {
    getGoals.mockResolvedValueOnce({ goals: [] }).mockResolvedValue({ birthDate: '1990-01-01', goals: [] });
    setBirthDate.mockResolvedValueOnce({});
    renderTab();

    const input = await screen.findByLabelText('Birth date');
    fireEvent.change(input, { target: { value: '1990-01-01' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });

    expect(setBirthDate).toHaveBeenCalledWith('1990-01-01');
    expect(await screen.findByRole('button', { name: 'Re-derive' })).toBeInTheDocument();
  });

  it('rows link to the goal detail on the Goals page and offer no editing', async () => {
    getGoals.mockResolvedValue({
      birthDate: '1990-01-01',
      goals: [{ id: 'g1', title: 'Ship it', category: 'health', horizon: '5-year', status: 'active', urgency: 0.8, milestones: [{ id: 'm1', completedAt: '2026-01-01' }, { id: 'm2' }] }],
    });
    renderTab();

    const row = await screen.findByRole('link', { name: /Ship it/ });
    expect(row).toHaveTextContent('5 Years');
    expect(row).toHaveTextContent('Urgent');
    expect(row).toHaveTextContent('1/2');
    expect(screen.queryByRole('button', { name: /Complete|Delete/ })).not.toBeInTheDocument();

    fireEvent.click(row);
    expect(currentLocation()).toBe('/goals/list/g1');
  });

  it('shows the day a completed goal was completed', async () => {
    const goal = { title: 'Ship it', category: 'health', horizon: '5-year', status: 'completed', milestones: [] };
    getGoals.mockResolvedValue({ birthDate: null, goals: [{ ...goal, id: 'g1', completedDate: '2026-03-04' }, { ...goal, id: 'g2', title: 'Earlier' }] });
    renderTab();
    expect(await screen.findByRole('link', { name: /Ship it/ })).toHaveTextContent(`${formatDateNumeric('2026-03-04')} · 5 Years`);
    expect(screen.getByRole('link', { name: /Earlier/ })).toHaveTextContent(/^Earlier5 Years$/);
  });

  it('reports an unreadable synced birth date instead of asking for one', async () => {
    getGoals.mockResolvedValue({ birthDate: null, birthDateUnreadable: true, goals: [] });
    renderTab();

    expect(await screen.findByText(/could not be read/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Birth date')).not.toBeInTheDocument();
  });

  it('refreshes on goals:changed, keeping a typed draft until the stored date changes', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Update Birth Date' }));
    const input = screen.getByLabelText('Birth date');
    fireEvent.change(input, { target: { value: '1985-02-02' } });

    await act(async () => { socketHandlers.get('goals:changed')(); });
    expect(input).toHaveValue('1985-02-02');

    getGoals.mockResolvedValue({ birthDate: '1975-05-05', goals: [] });
    await act(async () => { socketHandlers.get('goals:changed')(); });
    expect(input).toHaveValue('1975-05-05');
  });

  it('the add link opens the Goals page ready to create', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('link', { name: /Add Goal/ }));
    expect(currentLocation()).toBe('/goals/list?new=1');
  });
});

describe('GoalsTab keyboard focus', () => {
  it('goes to Update Birth Date after a save and stays on Save when it fails', async () => {
    getGoals.mockResolvedValue({ birthDate: '1990-01-01', goals: [] });
    getLongevity.mockResolvedValue(null);
    const user = userEvent.setup();
    renderTab();
    await pressControl(user, await screen.findByRole('button', { name: 'Update Birth Date' }));
    setBirthDate.mockRejectedValueOnce(new Error('offline'));
    await pressControl(user, screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
    setBirthDate.mockResolvedValueOnce({});
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Update Birth Date' })).toHaveFocus();
  });
});
