/**
 * The Timeline tab's expanded per-app rows resolve provider DISPLAY NAMES (#4783).
 *
 * `WorkflowTab` rendered `PerAppOverrideList` without a `providers` list, so the
 * same pin read as `claude-ollama-tui` here and "Claude (ollama)" on the Schedule
 * tab. The list is owned by ChiefOfStaff and already threaded to ScheduleTab, so
 * the fix is to hand it to this tab too.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = {
  getCosWorkflow: vi.fn(),
  updateAppTaskTypeOverride: vi.fn(),
  bulkUpdateAppTaskTypeOverride: vi.fn(),
};
vi.mock('../../../services/apiAgents.js', () => ({ getCosWorkflow: api.getCosWorkflow }));
// The optimizer change log has its own suite and fetch.
vi.mock('../AutomationOptimizerChanges', () => ({ default: () => null }));
vi.mock('../../../services/apiApps.js', () => ({
  updateAppTaskTypeOverride: api.updateAppTaskTypeOverride,
  bulkUpdateAppTaskTypeOverride: api.bulkUpdateAppTaskTypeOverride,
}));

const WorkflowTab = (await import('./WorkflowTab')).default;

const APPS = [{ id: 'app-1', name: 'Acme', icon: 'package' }];
const PROVIDERS = [
  { id: 'opencode-llama-tui', name: 'OpenCode (llama)', models: ['qwen-a'] },
  { id: 'claude-ollama-tui', name: 'Claude (ollama)', models: ['qwen-b'] },
];

const NOW = new Date('2026-08-22T00:00:00Z');
const GRAPH = {
  timezone: 'UTC',
  timeline: {
    startAt: NOW.toISOString(),
    endAt: new Date(NOW.getTime() + 24 * 3600 * 1000).toISOString(),
    occurrences: [{ id: 'occurrence-1', nodeId: 'task:ux', at: NOW.toISOString() }],
    windows: [],
  },
  nodes: [{
    id: 'task:ux',
    kind: 'task',
    label: 'ux',
    enabled: true,
    schedule: { type: 'daily' },
    totalAppCount: 1,
    enabledAppCount: 1,
    // The task's own Schedule pin, which an app inherits when it pins nothing.
    providerId: 'opencode-llama-tui',
    model: 'qwen-a',
    appOverrides: { 'app-1': { enabled: true, providerId: 'claude-ollama-tui', model: 'qwen-b' } },
  }],
  edges: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getCosWorkflow.mockResolvedValue(GRAPH);
});
afterEach(cleanup);

const renderTab = async (providers) => {
  await act(async () => {
    render(<MemoryRouter><WorkflowTab apps={APPS} providers={providers} /></MemoryRouter>);
  });
  const expand = await screen.findByRole('button', { name: /show per-app options for ux/i });
  fireEvent.click(expand);
  fireEvent.click(screen.getByRole('button', { name: /^Acme/ }));
};

describe('WorkflowTab per-app override rows', () => {
  it('keeps perpetual on-demand tasks on the clocked track', async () => {
    api.getCosWorkflow.mockResolvedValue({
      ...GRAPH,
      timeline: { ...GRAPH.timeline, occurrences: [] },
      nodes: [
        { ...GRAPH.nodes[0], id: 'task:flexible', label: 'Flexible', schedule: { type: 'on-demand', perpetual: false }, totalAppCount: 0 },
        { ...GRAPH.nodes[0], id: 'task:drain', label: 'Drain', schedule: { type: 'on-demand', perpetual: true, recheckCron: '0 9 * * *' }, totalAppCount: 0 },
      ],
    });

    await act(async () => {
      render(<MemoryRouter><WorkflowTab apps={[]} providers={[]} /></MemoryRouter>);
    });

    await screen.findByText('Active tracks');
    expect(screen.getByText('Drain')).toBeInTheDocument();
    expect(screen.getByText('Flexible')).toBeInTheDocument();
    expect(screen.getByText('These active on-demand tasks do not promise a clock time.')).toBeInTheDocument();
  });

  it('renders the app pin with the provider display name, not the raw id', async () => {
    await renderTab(PROVIDERS);
    const pin = screen.getByLabelText('Provider for Acme');
    expect(pin).toHaveValue('claude-ollama-tui');
    expect(screen.getByRole('option', { name: 'Claude (ollama)' })).toBeInTheDocument();
    // …and the inherited task pin reads by name too.
    expect(screen.getByRole('option', { name: 'Default (OpenCode (llama) / qwen-a)' })).toBeInTheDocument();
  });

  it('writes the pin from the Timeline tab through the shared override mutation', async () => {
    api.updateAppTaskTypeOverride.mockResolvedValue({ success: true });
    await renderTab(PROVIDERS);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Provider for Acme'), { target: { value: '' } });
    });
    expect(api.updateAppTaskTypeOverride).toHaveBeenCalledWith(
      'app-1', 'ux', { providerId: null, model: null }, { silent: true }
    );
  });

  it('forwards node.displayName into per-app override ARIA labels and bulk toggle title', async () => {
    api.getCosWorkflow.mockResolvedValue({
      ...GRAPH,
      nodes: [{ ...GRAPH.nodes[0], displayName: 'UX Review' }],
    });
    await renderTab(PROVIDERS);
    expect(screen.getByRole('switch', { name: 'UX Review enabled for Acme: on' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'UX Review settings for Acme' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn off for all' })).toHaveAttribute(
      'title',
      'Stop running UX Review for every active app',
    );
  });
});
