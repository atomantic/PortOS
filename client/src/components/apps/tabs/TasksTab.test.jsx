import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const { socketHandlers, socketMock, addForm } = vi.hoisted(() => {
  const handlers = new Map();
  const mock = {
    connected: true,
    on: vi.fn((event, handler) => handlers.set(event, handler)),
    off: vi.fn((event, handler) => {
      if (handlers.get(event) === handler) handlers.delete(event);
    }),
    emit: vi.fn(),
  };
  return { socketHandlers: handlers, socketMock: mock, addForm: { props: null } };
});

vi.mock('../../../services/socket', () => ({ default: socketMock }));
vi.mock('../../../services/apiApps.js', () => ({
  getAppAgents: vi.fn(),
  getApps: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));

vi.mock('../../cos/TaskAddForm', () => ({
  default: (props) => {
    addForm.props = props;
    return <div data-testid="task-add-form" />;
  },
}));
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

function renderTab(appId = 'app-1') {
  return render(
    <MemoryRouter>
      <TasksTab appId={appId} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  socketHandlers.clear();
  socketMock.on.mockClear();
  socketMock.off.mockClear();
  addForm.props = null;
});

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
    const parked = { ...AGENT, id: 'agent-parked', result: { success: false, awaitingGithubCi: true }, metadata: { taskDescription: 'Parked run' } };
    getAppAgents.mockResolvedValue({
      agents: [bad, swap, parked, AGENT],
      summary: { total: 4, running: 0, succeeded: 1, failed: 1 },
    });
    renderTab();

    await screen.findByRole('table');
    expect(screen.getByText('Failed', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('Handed off')).toBeInTheDocument();
    expect(screen.getByText('Waiting for GitHub')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Bad run' })).toHaveAttribute('href', '/cos/agents/agent%20bad');
  });

  it('names internal and user task types in words and leaves other types as stored', async () => {
    const run = (id, taskType) => ({ ...AGENT, id, metadata: { taskType, taskDescription: `Run ${id}` } });
    getAppAgents.mockResolvedValue({
      agents: [run('agent-internal', 'internal'), run('agent-user', 'user'), run('agent-other', 'custom-kind')],
    });
    renderTab();

    await screen.findByRole('table');
    const typeCell = (id) => screen.getByRole('link', { name: `Run ${id}` }).closest('tr').querySelectorAll('td')[1];
    expect(typeCell('agent-internal')).toHaveTextContent(/^System$/);
    expect(typeCell('agent-user')).toHaveTextContent(/^Yours$/);
    expect(typeCell('agent-other')).toHaveTextContent(/^custom-kind$/);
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

describe('TasksTab live updates', () => {
  const RUNNING = { ...AGENT, status: 'running', completedAt: undefined, metadata: { ...AGENT.metadata, app: 'app-1' } };
  const FINISHED = { ...RUNNING, status: 'completed', completedAt: '2026-09-10T16:00:15.000Z' };

  beforeEach(() => {
    getProviders.mockResolvedValue({ providers: [] });
    getApps.mockResolvedValue([]);
  });

  it('re-reads and shows a finished run without pressing Refresh', async () => {
    getAppAgents.mockResolvedValueOnce({ agents: [RUNNING], summary: { total: 1, running: 1 } });
    renderTab();
    await screen.findByText('Running', { selector: 'span' });

    getAppAgents.mockResolvedValue({ agents: [FINISHED], summary: { total: 1, running: 0, succeeded: 1 } });
    act(() => socketHandlers.get('cos:agent:completed')(FINISHED));

    expect(await screen.findByText('Completed', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByText('Running', { selector: 'span' })).toBeNull();
  });

  it('adds a spawned run that belongs to this app through its taskApp', async () => {
    getAppAgents.mockResolvedValueOnce({ agents: [], summary: {} });
    renderTab();
    await screen.findByText(/No agent tasks found/);

    const spawned = { ...RUNNING, metadata: { taskDescription: 'Queued work', taskApp: 'app-1' } };
    getAppAgents.mockResolvedValue({ agents: [spawned], summary: { total: 1, running: 1 } });
    act(() => socketHandlers.get('cos:agent:spawned')(spawned));

    expect(await screen.findByRole('link', { name: 'Queued work' })).toBeInTheDocument();
  });

  it('ignores completion events for another app without a read', async () => {
    getAppAgents.mockResolvedValue({ agents: [RUNNING], summary: { total: 1, running: 1 } });
    renderTab();
    await screen.findByRole('table');
    const reads = getAppAgents.mock.calls.length;

    const other = { ...FINISHED, metadata: { ...FINISHED.metadata, app: 'app-2' } };
    const unattributed = { ...FINISHED, metadata: { taskDescription: 'No app' } };
    act(() => {
      socketHandlers.get('cos:agent:completed')(other);
      socketHandlers.get('cos:agent:completed')(unattributed);
    });
    await new Promise(resolve => setTimeout(resolve, 600));

    expect(getAppAgents).toHaveBeenCalledTimes(reads);
  });

  it('re-reads on a CoS agents-changed event, which carries no app', async () => {
    getAppAgents.mockResolvedValue({ agents: [RUNNING], summary: { total: 1, running: 1 } });
    renderTab();
    await screen.findByRole('table');
    const reads = getAppAgents.mock.calls.length;

    act(() => socketHandlers.get('cos:agents:changed')({ action: 'cleared-completed' }));

    await waitFor(() => expect(getAppAgents.mock.calls.length).toBeGreaterThan(reads));
  });

  it('keeps Refresh enabled during a background read', async () => {
    getAppAgents.mockResolvedValueOnce({ agents: [RUNNING], summary: { total: 1, running: 1 } });
    renderTab();
    await screen.findByRole('table');

    let finish;
    getAppAgents.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    act(() => socketHandlers.get('cos:agent:completed')(FINISHED));
    await waitFor(() => expect(getAppAgents).toHaveBeenCalledTimes(2));

    expect(screen.getByRole('button', { name: /Refresh/ })).toBeEnabled();
    await act(async () => finish({ agents: [FINISHED], summary: {} }));
  });

  it('links the added task in a status line, and clears it and the rows when the app changes', async () => {
    getAppAgents.mockImplementation(async (appId) => (appId === 'app-1'
      ? { agents: [RUNNING], summary: { total: 1, running: 1 } }
      : { agents: [], summary: {} }));
    const { rerender } = renderTab();
    await screen.findByRole('table');

    act(() => addForm.props.onTaskAdded({ id: 'task-9' }, { position: 'bottom' }));
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Task added. View task');
    expect(screen.getByRole('link', { name: 'View task' })).toHaveAttribute('href', '/cos/tasks?task=task-9');
    expect(getAppAgents).toHaveBeenCalledTimes(1);

    rerender(<MemoryRouter><TasksTab appId="app-2" /></MemoryRouter>);
    await screen.findByText(/No agent tasks found/);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('links an added task without an id to the task list', async () => {
    getAppAgents.mockResolvedValue({ agents: [], summary: {} });
    renderTab();
    await screen.findByText(/No agent tasks found/);

    act(() => addForm.props.onTaskAdded({}, { position: 'top' }));
    expect(screen.getByRole('status')).toHaveTextContent('Task added');
    expect(screen.getByRole('link', { name: 'View tasks' })).toHaveAttribute('href', '/cos/tasks');
  });
});

describe('TasksTab figures scope', () => {
  beforeEach(() => {
    getProviders.mockResolvedValue({ providers: [] });
    getApps.mockResolvedValue([]);
  });

  it('says how many runs the figures cover when more exist than are shown', async () => {
    getAppAgents.mockResolvedValue({ agents: [AGENT], summary: { total: 50, available: 312, running: 0, succeeded: 1 } });
    renderTab();

    expect(await screen.findByText('These figures cover the latest 50 of 312 runs from the last 14 days')).toBeInTheDocument();
    expect(screen.getByText('Shown')).toBeInTheDocument();
    expect(screen.queryByText('Total')).toBeNull();
  });

  it('names the 14-day period when every run fits under the limit', async () => {
    getAppAgents.mockResolvedValue({ agents: [AGENT], summary: { total: 1, available: 1, running: 0, succeeded: 1 } });
    renderTab();

    expect(await screen.findByText('Runs from the last 14 days')).toBeInTheDocument();
  });

  it('treats an available count of zero as a real value, not a missing one', async () => {
    getAppAgents.mockResolvedValue({ agents: [], summary: { total: 0, available: 0, running: 0, succeeded: 0, failed: 0 } });
    renderTab();

    expect(await screen.findByText('Runs from the last 14 days')).toBeInTheDocument();
  });

  it('omits the scope line when the server does not send available', async () => {
    getAppAgents.mockResolvedValue({ agents: [AGENT], summary: { total: 1, running: 0, succeeded: 1 } });
    renderTab();

    await screen.findByRole('table');
    expect(screen.queryByText(/from the last 14 days/)).toBeNull();
    expect(screen.getByText('Shown')).toBeInTheDocument();
  });
});
