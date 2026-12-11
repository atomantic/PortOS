import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({ getCosWorkflow: vi.fn() }));
const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: (event, handler) => { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event).add(handler); },
    off: (event, handler) => handlers.get(event)?.delete(handler),
    emit: vi.fn(),
    receive: (event, payload) => handlers.get(event)?.forEach(handler => handler(payload)),
  };
});
vi.mock('../../../services/apiAgents.js', () => ({ getCosWorkflow: api.getCosWorkflow }));
vi.mock('../../../services/socket', () => ({ default: socket }));
vi.mock('../AutomationOptimizerChanges', () => ({ default: () => null }));
vi.mock('../../../services/apiApps.js', () => ({ updateAppTaskTypeOverride: vi.fn(), bulkUpdateAppTaskTypeOverride: vi.fn() }));

const WorkflowTab = (await import('./WorkflowTab')).default;

const NOW = new Date('2026-08-22T00:00:00Z');
const graph = label => ({
  timezone: 'UTC',
  timeline: { startAt: NOW.toISOString(), endAt: new Date(NOW.getTime() + 168 * 3600_000).toISOString(), occurrences: [], windows: [] },
  nodes: [{ id: `task:${label}`, kind: 'task', label, enabled: true, schedule: { type: 'cron', cronExpression: '0 10 * * 0' }, totalAppCount: 0 }],
  edges: [],
});

const renderTab = (entry = '/cos/workflow') => render(
  <MemoryRouter initialEntries={[entry]}><WorkflowTab apps={[]} providers={[]} /></MemoryRouter>
);

beforeEach(() => {
  vi.clearAllMocks();
  api.getCosWorkflow.mockResolvedValue(graph('first-task'));
});

describe('WorkflowTab realtime reads', () => {
  it.each(['cos:schedule:changed', 'cos:scheduler:changed', 'apps:changed'])('re-reads the timeline on %s', async event => {
    renderTab();
    expect((await screen.findAllByText('first-task')).length).toBeGreaterThan(0);
    expect(api.getCosWorkflow).toHaveBeenCalledTimes(1);

    api.getCosWorkflow.mockResolvedValue(graph('second-task'));
    await act(async () => { socket.receive(event, {}); });

    expect((await screen.findAllByText('second-task')).length).toBeGreaterThan(0);
    expect(api.getCosWorkflow).toHaveBeenCalledTimes(2);
    expect(api.getCosWorkflow).toHaveBeenLastCalledWith(168, { silent: true });
  });

  it('keeps the last good timeline and names the failure when a re-read fails', async () => {
    renderTab('/cos/workflow?hours=24');
    expect((await screen.findAllByText('first-task')).length).toBeGreaterThan(0);

    api.getCosWorkflow.mockRejectedValueOnce(new Error('Synthetic schedule failure'));
    await act(async () => { socket.receive('cos:schedule:changed', {}); });

    expect(await screen.findByText('Synthetic schedule failure')).toBeInTheDocument();
    expect(screen.getAllByText('first-task').length).toBeGreaterThan(0);
    expect(api.getCosWorkflow).toHaveBeenLastCalledWith(24, { silent: true });
  });

  it('keeps painting the previous timeline while a window switch loads, and when that read fails', async () => {
    renderTab();
    expect((await screen.findAllByText('first-task')).length).toBeGreaterThan(0);

    api.getCosWorkflow.mockRejectedValueOnce(new Error('Synthetic window failure'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '24 hours' })); });

    expect(await screen.findByText('Synthetic window failure')).toBeInTheDocument();
    expect(screen.getAllByText('first-task').length).toBeGreaterThan(0);
    expect(screen.queryByText('Building schedule timeline…')).not.toBeInTheDocument();
    expect(api.getCosWorkflow).toHaveBeenLastCalledWith(24, { silent: true });
  });
});
