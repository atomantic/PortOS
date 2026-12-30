import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

vi.mock('../services/socket', () => {
  const listeners = new Map();
  return { default: {
    on: vi.fn((event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    }),
    off: vi.fn((event, fn) => listeners.get(event)?.delete(fn)),
    emit: vi.fn(),
    receive: (event, payload) => { for (const fn of listeners.get(event) ?? []) fn(payload); },
  } };
});
vi.mock('../services/apiLoops.js', () => ({
  getLoops: vi.fn(),
  getLoopProviders: vi.fn(),
  stopLoop: vi.fn(),
  resumeLoop: vi.fn(),
  triggerLoop: vi.fn(),
  deleteLoop: vi.fn(),
}));
vi.mock('../services/apiAgents.js', () => ({
  getAgents: vi.fn(),
  killAgent: vi.fn(),
}));
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
import socket from '../services/socket';
import { getLoops, getLoopProviders } from '../services/apiLoops.js';
import { getAgents } from '../services/apiAgents.js';
import Loops from './Loops';
import AgentsPage from './AgentsPage';

const loop = { id: 'example-loop', name: 'Example loop', intervalMs: 60000, currentIteration: 0 };
const agent = { pid: 123, agentName: 'Example agent', runtimeFormatted: '1s', cpu: 0, memory: 0 };
const flush = async (fn = () => {}) => act(async () => { fn(); await vi.advanceTimersByTimeAsync(0); });
async function visibility(state) {
  await flush(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  getLoops.mockResolvedValue([loop]);
  getLoopProviders.mockResolvedValue({ providers: [] });
  getAgents.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('renders loop iteration pushes, preserves last-good data and reconciles only on reconnect/reshow', async () => {
  const view = render(<Loops />);
  await flush();
  expect(screen.getByText('#0 iterations')).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(65000); });
  expect(getLoops).toHaveBeenCalledTimes(1);
  getLoops.mockResolvedValue([{ ...loop, currentIteration: 1 }]);
  await flush(() => socket.receive('loop:iteration:complete', { id: loop.id }));
  expect(screen.getByText('#1 iterations')).toBeInTheDocument();
  getLoops.mockRejectedValueOnce(new Error('offline'));
  await flush(() => socket.receive('connect'));
  expect(getLoops).toHaveBeenCalledTimes(3);
  expect(screen.getByText('#1 iterations')).toBeInTheDocument();
  await visibility('hidden');
  await flush(() => socket.receive('loop:iteration:start', { id: loop.id }));
  expect(getLoops).toHaveBeenCalledTimes(3);
  await visibility('visible');
  expect(getLoops).toHaveBeenCalledTimes(4);
  await visibility('visible');
  expect(getLoops).toHaveBeenCalledTimes(4);
  view.unmount();
  expect(socket.emit).toHaveBeenCalledWith('loops:unsubscribe');
  await flush(() => { socket.receive('connect'); socket.receive('loop:updated', {}); });
  await visibility('hidden'); await visibility('visible');
  expect(getLoops).toHaveBeenCalledTimes(4);
});

it('renders agent snapshots without API polls and drops an older HTTP response', async () => {
  let finish;
  getAgents.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(<AgentsPage />);
  await flush();
  await flush(() => socket.receive('agent-processes:changed', { agents: [agent] }));
  expect(screen.getAllByText('example agent').length).toBeGreaterThan(0);
  await flush(() => finish([]));
  expect(screen.getAllByText('example agent').length).toBeGreaterThan(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(65000); });
  expect(getAgents).toHaveBeenCalledTimes(1);
  getAgents.mockRejectedValueOnce(new Error('offline'));
  await flush(() => socket.receive('connect'));
  expect(getAgents).toHaveBeenCalledTimes(2);
  expect(screen.getAllByText('example agent').length).toBeGreaterThan(0);
  await visibility('hidden'); await visibility('visible');
  expect(getAgents).toHaveBeenCalledTimes(3);
  await visibility('visible');
  expect(getAgents).toHaveBeenCalledTimes(3);
  view.unmount();
  expect(socket.emit).toHaveBeenCalledWith('agent-processes:unsubscribe');
  await flush(() => socket.receive('connect'));
  await visibility('hidden'); await visibility('visible');
  expect(getAgents).toHaveBeenCalledTimes(3);
});

it('shows a retryable error instead of an empty process list when the first read fails', async () => {
  getAgents.mockRejectedValueOnce(new Error('agents offline'));
  render(<AgentsPage />);
  await flush();

  expect(screen.getByRole('alert')).toHaveTextContent('Could not load AI agents — agents offline');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  expect(screen.queryByText('Processes')).not.toBeInTheDocument();
  expect(screen.queryByText('No AI agents currently running')).not.toBeInTheDocument();

  getAgents.mockResolvedValueOnce([]);
  await flush(() => screen.getByRole('button', { name: 'Retry' }).click());
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByText('Processes')).toBeInTheDocument();
  expect(screen.getByText('0')).toBeInTheDocument();
  expect(screen.getAllByText('No AI agents currently running')).toHaveLength(2);
});

it('keeps loaded agent rows visible and offers retry after a refresh fails', async () => {
  getAgents.mockResolvedValueOnce([agent]);
  render(<AgentsPage />);
  await flush();
  expect(screen.getAllByText('example agent').length).toBeGreaterThan(0);
  expect(screen.getAllByRole('button', { name: 'Kill Example agent process 123' })).toHaveLength(2);

  getAgents.mockRejectedValueOnce(new Error('refresh offline'));
  await flush(() => socket.receive('connect'));
  expect(screen.getByRole('alert')).toHaveTextContent('refresh offline');
  expect(screen.getAllByText('example agent').length).toBeGreaterThan(0);
  expect(screen.getAllByRole('button', { name: 'Kill Example agent process 123' })).toHaveLength(2);
  expect(screen.queryByText('No AI agents currently running')).not.toBeInTheDocument();
});
