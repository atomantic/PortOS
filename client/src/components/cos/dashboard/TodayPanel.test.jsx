import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ getCosTodayActivity: vi.fn() }));
const socketStub = vi.hoisted(() => {
  const listeners = new Map();
  return {
    connected: true,
    on: vi.fn((event, listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
    }),
    off: vi.fn((event, listener) => listeners.get(event)?.delete(listener)),
    emit: vi.fn(),
    receive: (event, payload) => listeners.get(event)?.forEach(listener => listener(payload)),
  };
});
vi.mock('../../../services/apiAgents.js', () => api);
vi.mock('../../../services/socket', () => ({ default: socketStub }));

import { MemoryRouter } from '../../../lib/router/index.js';
import TodayPanel from './TodayPanel';

const today = (overrides) => ({
  isRunning: true, isPaused: false,
  stats: { completed: 0, succeeded: 0, failed: 0, running: 0, successRate: 0 },
  time: { combined: '0m' }, accomplishments: [], ...overrides,
});

describe('TodayPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('formats counts and durations and links to all runs', async () => {
    api.getCosTodayActivity.mockResolvedValue(today({
      stats: { completed: 3000, succeeded: 2000, failed: 1000, running: 1234, successRate: 67 },
      accomplishments: [
        { taskType: 'short', description: 'Short run', duration: 15000 },
        { taskType: 'long', description: 'Long run', duration: 7500000 },
        { taskType: 'unknown', description: 'Unknown duration' },
      ],
    }));
    render(<MemoryRouter><TodayPanel /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'All runs' })).toHaveAttribute('href', '/cos/runs');
    expect(await screen.findByText('3,000 done · 1,234 running')).toBeInTheDocument();
    expect(screen.getByText('2,000 success / 1,000 failed')).toBeInTheDocument();
    expect(screen.getByText('Short run').closest('li')).toHaveTextContent('15s');
    expect(screen.getByText('Long run').closest('li')).toHaveTextContent('2h 5m');
    expect(screen.getByText('Unknown duration').closest('li')).toHaveTextContent('—');
  });

  it('re-reads the status tile on cos:status and forwards the abort signal', async () => {
    api.getCosTodayActivity.mockResolvedValueOnce(today()).mockResolvedValue(today({ isPaused: true }));
    render(<MemoryRouter><TodayPanel /></MemoryRouter>);
    expect(await screen.findByText('Active')).toBeInTheDocument();
    expect(api.getCosTodayActivity).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), silent: true });

    act(() => socketStub.receive('cos:status', { status: 'paused' }));
    await waitFor(() => expect(screen.getByText('Paused')).toBeInTheDocument());
  });
});
