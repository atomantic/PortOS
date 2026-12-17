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

import TodayPanel from './TodayPanel';

const today = (overrides) => ({
  isRunning: true, isPaused: false,
  stats: { completed: 0, succeeded: 0, failed: 0, running: 0, successRate: 0 },
  time: { combined: '0m' }, accomplishments: [], ...overrides,
});

describe('TodayPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('re-reads the status tile on cos:status and forwards the abort signal', async () => {
    api.getCosTodayActivity.mockResolvedValueOnce(today()).mockResolvedValue(today({ isPaused: true }));
    render(<TodayPanel />);
    expect(await screen.findByText('Active')).toBeInTheDocument();
    expect(api.getCosTodayActivity).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), silent: true });

    act(() => socketStub.receive('cos:status', { status: 'paused' }));
    await waitFor(() => expect(screen.getByText('Paused')).toBeInTheDocument());
  });
});
