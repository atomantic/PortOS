import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiApps.js', () => ({
  getAppAgents: vi.fn(),
  getApps: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));

vi.mock('../../cos/TaskAddForm', () => ({ default: () => <div data-testid="task-add-form" /> }));
vi.mock('../../BrailleSpinner', () => ({ default: () => <div>Loading agent history</div> }));

import { getAppAgents, getApps } from '../../../services/apiApps.js';
import { getProviders } from '../../../services/apiProviders.js';
import TasksTab from './TasksTab';

const AGENT = {
  id: 'agent-1',
  status: 'completed',
  startedAt: '2026-09-10T16:00:00.000Z',
  completedAt: '2026-09-10T16:00:15.000Z',
  metadata: {
    taskType: 'internal',
    taskDescription: 'A long task description that used to force the table past its container and clip Duration and When.',
  },
};

function renderTab() {
  return render(
    <MemoryRouter>
      <TasksTab appId="app-1" />
    </MemoryRouter>,
  );
}

describe('TasksTab layout', () => {
  beforeEach(() => {
    getAppAgents.mockResolvedValue({
      agents: [AGENT],
      summary: { total: 1, running: 0, succeeded: 1 },
    });
    getProviders.mockResolvedValue({ providers: [] });
    getApps.mockResolvedValue([]);
  });

  it('lets the recent-task table use the full desktop width instead of clipping Duration and When', async () => {
    const { container } = renderTab();

    await waitFor(() => {
      expect(screen.getByRole('columnheader', { name: 'Duration' })).toBeInTheDocument();
    });

    expect(screen.getByRole('columnheader', { name: 'When' })).toBeInTheDocument();
    expect(container.querySelector('.max-w-5xl')).toBeNull();

    const table = screen.getByRole('table');
    expect(table).toHaveClass('w-full', 'table-fixed');
    expect(table.parentElement).toHaveClass('overflow-x-auto');
  });
});

describe('TasksTab read failure', () => {
  beforeEach(() => {
    getProviders.mockResolvedValue({ providers: [] });
    getApps.mockResolvedValue([]);
  });

  it('shows an error row with Retry instead of zero stats and the empty copy, then recovers', async () => {
    getAppAgents.mockRejectedValueOnce(new Error('boom'));
    renderTab();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load agent history');
    expect(screen.queryByText('Success Rate')).toBeNull();
    expect(screen.queryByText(/No agent tasks found/)).toBeNull();

    getAppAgents.mockResolvedValue({ agents: [AGENT], summary: { total: 1 } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('table');
    expect(screen.getByText('Success Rate')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders the real-empty copy when the read succeeds with no agents', async () => {
    getAppAgents.mockResolvedValue({ agents: [], summary: {} });
    renderTab();
    expect(await screen.findByText(/No agent tasks found/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('TasksTab outcomes', () => {
  beforeEach(() => {
    getProviders.mockResolvedValue({ providers: [] });
    getApps.mockResolvedValue([]);
  });

  it('labels failed and handed-off runs, shows the server counts, and links each row to its agent', async () => {
    const bad = { ...AGENT, id: 'agent bad', result: { success: false }, metadata: { taskDescription: 'Bad run' } };
    const swap = { ...AGENT, id: 'agent-swap', result: { success: false, resumed: true }, metadata: { taskDescription: 'Swapped run' } };
    getAppAgents.mockResolvedValue({
      agents: [bad, swap, AGENT],
      summary: { total: 3, running: 0, succeeded: 1, failed: 1 },
    });
    renderTab();

    await screen.findByRole('table');
    expect(screen.getByText('Failed', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('Handed off')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Bad run' })).toHaveAttribute('href', '/cos/agents/agent%20bad');
  });

  it('shows a dash for the success rate when nothing has finished', async () => {
    getAppAgents.mockResolvedValue({ agents: [], summary: { total: 0, running: 0, succeeded: 0, failed: 0 } });
    renderTab();
    await screen.findByText(/No agent tasks found/);
    expect(screen.getByText('Success Rate').previousSibling).toHaveTextContent('-');
  });
});

describe('TasksTab run labels', () => {
  it('names each run by its topic and saved result', async () => {
    getProviders.mockResolvedValue({ providers: [] });
    getApps.mockResolvedValue([]);
    const run = (id, taskSummary) => ({
      ...AGENT, id, metadata: { taskDescription: '# ⚡ SWARM MODE — claim issues\n\nBody', taskSummary },
    });
    getAppAgents.mockResolvedValue({ agents: [run('agent-a', '## Summary\nShipped the export'), run('agent-b')] });
    renderTab();

    expect(await screen.findAllByRole('link', { name: 'claim issues' })).toHaveLength(2);
    expect(screen.getByText('Shipped the export')).toBeInTheDocument();
  });
});
