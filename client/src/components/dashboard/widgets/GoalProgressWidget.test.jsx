import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { getGoals } = vi.hoisted(() => ({ getGoals: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../../services/apiGoals.js', () => ({ getGoals }));
import GoalProgressWidget from './GoalProgressWidget';

afterEach(cleanup);

describe('GoalProgressWidget stalled goals', () => {
  it('counts companion-app goals from their creation date and check-ins', async () => {
    const goal = (id, extra) => ({ id, title: `Example ${id}`, status: 'active', createdDate: '2020-01-01', progressHistory: [], ...extra });
    getGoals.mockResolvedValue({ goals: [
      goal('a'),
      goal('b', { checkIns: [{ date: '2020-02-01', progressPct: 10 }] }),
      goal('c', { checkIns: [{ date: new Date().toISOString().slice(0, 10), progressPct: 10 }] }),
    ] });

    render(<MemoryRouter><GoalProgressWidget /></MemoryRouter>);

    expect(await screen.findByText('2 goals stalled (14+ days idle)')).toBeTruthy();
  });
});
