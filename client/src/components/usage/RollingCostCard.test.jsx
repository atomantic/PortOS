import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import RollingCostCard, { niceTicks } from './RollingCostCard';

const api = vi.hoisted(() => ({ getUsageRollingCost: vi.fn() }));
vi.mock('../../services/apiSystem.js', () => ({ getUsageRollingCost: api.getUsageRollingCost }));

const payload = {
  range: '3m',
  windowDays: 30,
  instanceCount: 3,
  series: [{ key: 'claude', label: 'Claude Code' }, { key: 'codex', label: 'Codex' }],
  points: [
    { date: '2026-10-20', cost: 10, values: [6, 4] },
    { date: '2026-10-21', cost: 25.5, values: [20, 5.5] },
    { date: '2026-10-22', cost: 40.25, values: [30, 10.25] },
  ],
};

beforeEach(() => {
  localStorage.clear();
  api.getUsageRollingCost.mockReset().mockResolvedValue(payload);
});

const plot = () => screen.getByRole('group', { name: /pin/ });
const tapAt = (clientX) => {
  plot().getBoundingClientRect = () => ({ left: 0, width: 300, top: 0, height: 160 });
  fireEvent.click(plot(), { clientX });
};

describe('RollingCostCard', () => {
  it('uses only its own range diagnostics, not the monthly selection', async () => {
    api.getUsageRollingCost.mockResolvedValue({ ...payload, coverage: { pricingIncomplete: true, classificationUnreported: ['Rolling peer'] } });
    render(<MemoryRouter><RollingCostCard coverage={{ pricingIncomplete: true, classificationUnreported: ['Monthly peer'] }} /></MemoryRouter>);
    expect(await screen.findByText('Partial chart: unpriced ledger usage from Rolling peer.')).toBeInTheDocument();
    expect(screen.queryByText(/Monthly peer/)).not.toBeInTheDocument();
  });

  it('stacks plans with a legend and pins tapped days until tapped again', async () => {
    render(<RollingCostCard />);
    await screen.findByText('$40.25');
    expect(screen.getByText('3 instances')).toBeTruthy();
    expect(screen.getByText('Claude Code')).toBeTruthy();
    expect(screen.getByText('$10.25')).toBeTruthy();

    tapAt(150);
    expect(screen.getByText('Oct 21 · $25.5')).toBeTruthy();
    // The legend follows the newest pin.
    expect(screen.getByText('$5.50')).toBeTruthy();
    tapAt(0);
    expect(screen.getByText('Oct 20 · $10')).toBeTruthy();
    expect(screen.getByText('Oct 21 · $25.5')).toBeTruthy();

    tapAt(152);
    expect(screen.queryByText('Oct 21 · $25.5')).toBeNull();
    expect(screen.getByText('Oct 20 · $10')).toBeTruthy();
  });

  it('announces keyboard movement and pin changes', async () => {
    render(<RollingCostCard />);
    await screen.findByText('$40.25');
    const group = screen.getByRole('group', { name: /pin/ });
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(status).toHaveTextContent('Oct 21, $25.50, not pinned');
    fireEvent.keyDown(group, { key: 'Enter' });
    expect(status).toHaveTextContent('Pinned Oct 21, $25.50');
    expect(screen.getByText('Oct 21 · $25.5')).toBeTruthy();
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(status).toHaveTextContent('Oct 22, $40.25, not pinned');
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(status).toHaveTextContent(/^Oct 21, \$25.50, pinned$/);
    fireEvent.keyDown(group, { key: ' ' });
    expect(status).toHaveTextContent('Unpinned Oct 21');
    expect(screen.queryByText('Oct 21 · $25.5')).toBeNull();
  });

  it('remembers the chosen range', async () => {
    const { unmount } = render(<RollingCostCard />);
    await screen.findByText('$40.25');
    expect(api.getUsageRollingCost).toHaveBeenLastCalledWith({ range: '3m' }, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: '1Y' }));
    await waitFor(() => expect(api.getUsageRollingCost).toHaveBeenLastCalledWith({ range: '1y' }, { silent: true }));
    unmount();

    render(<RollingCostCard />);
    await screen.findByText('$40.25');
    expect(api.getUsageRollingCost).toHaveBeenLastCalledWith({ range: '1y' }, { silent: true });
  });
});

describe('niceTicks', () => {
  it('rounds the axis top up to a friendly step from zero', () => {
    expect(niceTicks(9428.45)).toEqual([0, 2500, 5000, 7500, 10000]);
    expect(niceTicks(0)).toEqual([0, 1]);
  });
});
