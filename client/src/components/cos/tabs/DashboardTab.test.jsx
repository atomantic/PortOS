import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getCosTodayActivity: vi.fn(),
  getPersistentMind: vi.fn(),
  approveCosTask: vi.fn(),
  updateCosTask: vi.fn(),
  triggerCosOnDemandTask: vi.fn(),
  killCosAgent: vi.fn(),
  pauseCosAgent: vi.fn(),
}));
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
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
// The cards have their own suites; here they only report which records the
// dashboard handed them.
vi.mock('./AgentCard', () => ({
  default: ({ agent }) => <div data-testid="agent-card">{agent.id}</div>,
}));
vi.mock('./TaskItem', () => ({
  default: ({ task, isSystem }) => <div data-testid={isSystem ? 'system-task' : 'user-task'}>{task.description}</div>,
}));

import DashboardTab from './DashboardTab';

const task = (id, description, extra = {}) => ({ id, description, status: 'pending', ...extra });

function makeCos(overrides = {}) {
  return {
    status: { running: true, config: { maxConcurrentAgents: 4 } },
    insights: [],
    tasks: { user: { tasks: [] }, cos: { tasks: [] } },
    tasksError: null,
    agents: [],
    agentsLoaded: true,
    agentsError: null,
    livePermissionRequests: [],
    permissionRequestsLoaded: true,
    permissionRequestsError: null,
    refreshPermissionRequests: vi.fn(),
    liveOutputs: {},
    providers: [],
    providersLoaded: true,
    apps: [],
    fetchData: vi.fn(),
    fetchQueue: vi.fn(),
    handleTaskUnblocked: vi.fn(),
    handleTaskDeleted: vi.fn(),
    handleStart: vi.fn(),
    handleStop: vi.fn(),
    handlePause: vi.fn(),
    handleResume: vi.fn(),
    agentState: 'idle',
    activeAgentCount: 0,
    pendingTaskCount: 0,
    learningSummary: null,
    health: { issues: [] },
    healthLoaded: true,
    healthError: null,
    statusReadFailed: false,
    ...overrides,
  };
}

async function renderDashboard(cos) {
  const view = render(<MemoryRouter><DashboardTab cos={cos} /></MemoryRouter>);
  await act(async () => {});
  return view;
}

const panel = (name) => screen.getByRole('region', { name: new RegExp(`^${name}`) });

describe('Chief of Staff dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getCosTodayActivity.mockResolvedValue({ isRunning: true, isPaused: false, stats: { completed: 0, succeeded: 0, failed: 0, running: 0, successRate: 0 }, time: { combined: '0m' }, accomplishments: [] });
    api.getPersistentMind.mockResolvedValue({ events: [], state: { status: 'idle', enabled: true }, identity: { name: null } });
    api.approveCosTask.mockResolvedValue({ success: true });
    api.updateCosTask.mockResolvedValue({ success: true });
  });

  it('lists every decision but the queue echo and acts on approvals and blocked tasks in place', async () => {
    const cos = makeCos({
      insights: [
        { type: 'approval', priority: 'high', icon: 'AlertCircle', title: '2 tasks awaiting approval', action: { label: 'Approve' },
          tasks: [{ id: 'task-a', description: 'Deploy the API' }, { id: 'task-b', description: 'Rotate logs' }] },
        { type: 'blocked', priority: 'high', icon: 'XCircle', title: '1 blocked task', action: { label: 'Unblock', route: '/cos/tasks' },
          tasks: [{ id: 'sys-1', description: 'Prune memories', blocker: 'disk full', taskType: 'internal' }] },
        { type: 'learning', priority: 'medium', icon: 'AlertTriangle', title: '1 skipped task type',
          description: 'Low success rate', action: { label: 'Review', route: '/cos/learning' } },
        { type: 'tasks', priority: 'info', icon: 'ListTodo', title: '4 pending tasks', action: { label: 'View Tasks', route: '/cos/tasks' } },
      ],
    });
    await renderDashboard(cos);
    const decisions = within(panel('Decisions'));

    expect(decisions.getByText('2 tasks awaiting approval')).toBeInTheDocument();
    expect(decisions.getByText('1 skipped task type')).toBeInTheDocument();
    expect(decisions.queryByText('4 pending tasks')).not.toBeInTheDocument();
    expect(decisions.getByRole('button', { name: 'Approve Deploy the API' })).toBeInTheDocument();
    expect(decisions.getByRole('button', { name: 'Approve Rotate logs' })).toBeInTheDocument();

    await act(async () => fireEvent.click(decisions.getByRole('button', { name: 'Approve Rotate logs' })));
    expect(api.approveCosTask).toHaveBeenCalledWith('task-b', { silent: true });
    expect(cos.fetchData).toHaveBeenCalled();

    const { promise, resolve } = Promise.withResolvers();
    api.updateCosTask.mockReturnValueOnce(promise);
    fireEvent.click(decisions.getByRole('button', { name: 'Unblock Prune memories' }));
    const unblocking = decisions.getByRole('button', { name: 'Unblocking… Prune memories' });
    expect(unblocking).toBeDisabled();
    fireEvent.click(unblocking);
    expect(api.updateCosTask).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ success: true }));
    expect(api.updateCosTask).toHaveBeenCalledWith('sys-1', { status: 'pending', type: 'internal' }, { silent: true });
    expect(cos.handleTaskUnblocked).toHaveBeenCalledWith('sys-1');
  });

  it('keeps each approval pending on its own while another settles', async () => {
    const settle = {};
    api.approveCosTask.mockImplementation((id) => new Promise((resolve) => { settle[id] = resolve; }));
    await renderDashboard(makeCos({
      insights: [{ type: 'approval', priority: 'high', icon: 'AlertCircle', title: '2 tasks awaiting approval', action: { label: 'Approve' },
        tasks: [{ id: 'task-a', description: 'Deploy the API' }, { id: 'task-b', description: 'Rotate logs' }] }],
    }));
    const decisions = within(panel('Decisions'));
    const [first, second] = decisions.getAllByRole('button', { name: /Approve/ });
    fireEvent.click(first);
    fireEvent.click(second);
    expect(first).toBeDisabled();
    expect(second).toBeDisabled();

    await act(async () => settle['task-a']({ success: true }));
    expect(first).not.toBeDisabled();
    expect(second).toBeDisabled();
    expect(second).toHaveTextContent('Approving…');
    await act(async () => settle['task-b']({ success: true }));
    expect(api.approveCosTask).toHaveBeenCalledTimes(2);
  });

  it.each([
    [false, 'Pause Chief of Staff scheduling', 'handlePause'],
    [true, 'Resume Chief of Staff scheduling', 'handleResume'],
  ])('pairs the scheduler and Stop controls when paused is %s', async (paused, queueAction, handler) => {
    const cos = makeCos({ status: { running: true, paused, stats: { tasksCompleted: 12345 } } });
    await renderDashboard(cos);
    const statusRow = within(screen.getByRole('region', { name: 'Chief of Staff status' }));
    expect(statusRow.getByRole('group', { name: 'Done: 12,345' })).toHaveTextContent('12,345');

    const controls = within(statusRow.getByRole('group', { name: 'Chief of Staff controls' }));
    expect(controls.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(controls.getByRole('button', { name: queueAction }));
    expect(cos[handler]).toHaveBeenCalled();
    fireEvent.click(controls.getByRole('button', { name: 'Stop Chief of Staff agent' }));
    expect(cos.handleStop).toHaveBeenCalled();
  });

  it('shows only Start in the control group when stopped', async () => {
    const cos = makeCos({ status: { running: false } });
    const { container } = await renderDashboard(cos);
    const statusRow = within(screen.getByRole('region', { name: 'Chief of Staff status' }));
    expect(container.querySelector('.cos-dashboard__stats').children).toHaveLength(5);
    expect(statusRow.getByRole('group', { name: 'Done: 0' })).toBeInTheDocument();

    const controls = within(statusRow.getByRole('group', { name: 'Chief of Staff controls' }));
    const start = controls.getByRole('button', { name: 'Start Chief of Staff agent' });
    expect(controls.getAllByRole('button')).toEqual([start]);
    fireEvent.click(start);
    expect(cos.handleStart).toHaveBeenCalled();
  });

  it('mounts the panels in reading order, what needs the operator first, so focus follows what the eye sees', async () => {
    const { container } = await renderDashboard(makeCos());
    const order = [...container.querySelectorAll('section[data-area]')].map(section => section.dataset.area);
    expect(order).toEqual(['decisions', 'agents', 'mind', 'queue', 'today']);
  });

  it('withholds the stats and daemon controls until the status is read, offering a retry when it failed', async () => {
    const cos = makeCos({ status: null, statusReadFailed: true });
    await renderDashboard(cos);
    const statusRow = within(screen.getByRole('region', { name: 'Chief of Staff status' }));
    expect(statusRow.queryByRole('button', { name: /Start Chief of Staff/ })).not.toBeInTheDocument();
    expect(statusRow.queryByText('Done')).not.toBeInTheDocument();
    fireEvent.click(statusRow.getByRole('button', { name: /Retry/ }));
    expect(cos.fetchData).toHaveBeenCalled();
  });

  it('lists a few records per decision and shows the rest in place on request', async () => {
    const apps = Array.from({ length: 7 }, (_, i) => ({ appId: `app-${i}`, appName: `Repo ${i}`, branches: ['b'], leftoverCount: 1, states: { MERGED: 1 } }));
    await renderDashboard(makeCos({
      insights: [{ type: 'leftover-branches', priority: 'medium', icon: 'GitBranch', title: '7 apps have leftover branches', apps, action: { label: 'Run', route: '/cos/tasks' } }],
    }));
    const decisions = within(panel('Decisions'));
    expect(decisions.getAllByRole('button', { name: /Run Now/ })).toHaveLength(4);
    expect(decisions.getByRole('button', { name: 'Run Now Repo 0' })).toBeInTheDocument();
    const toggle = decisions.getByRole('button', { name: 'Show 3 more' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(decisions.getAllByRole('button', { name: /Run Now/ })).toHaveLength(7);
    fireEvent.click(decisions.getByRole('button', { name: 'Show fewer' }));
    expect(decisions.getAllByRole('button', { name: /Run Now/ })).toHaveLength(4);
    expect(decisions.getByRole('button', { name: 'Run Now Repo 0' })).toBeInTheDocument();
  });

  it('shows the first running agents and links the rest to the Agents tab', async () => {
    const agents = Array.from({ length: 6 }, (_, i) => ({ id: `agent-${i}`, status: 'running', taskId: `t${i}` }));
    await renderDashboard(makeCos({ agents }));
    const panelAgents = within(panel('Agents'));
    expect(panelAgents.getAllByTestId('agent-card')).toHaveLength(4);
    expect(panelAgents.getByRole('link', { name: '+2 more running in Agents' })).toHaveAttribute('href', '/cos/agents');
  });

  it('reads as checking while the insights read is still pending', async () => {
    await renderDashboard(makeCos({ insights: null }));
    expect(within(panel('Decisions')).getByText('Checking what needs you…')).toBeInTheDocument();
  });

  it('offers a retry instead of checking forever when the insights read failed', async () => {
    const cos = makeCos({ insights: null, insightsFailed: true });
    await renderDashboard(cos);
    const decisions = within(panel('Decisions'));
    expect(decisions.queryByText('Checking what needs you…')).not.toBeInTheDocument();
    expect(decisions.getByRole('alert')).toHaveTextContent('Could not load decisions');
    fireEvent.click(decisions.getByRole('button', { name: 'Retry' }));
    expect(cos.fetchQueue).toHaveBeenCalled();
  });

  it('renders a Refresh button alongside the resolved empty Decisions message', async () => {
    const cos = makeCos({ insights: [] });
    await renderDashboard(cos);
    const decisions = within(panel('Decisions'));
    expect(decisions.getByText('Nothing is waiting on you.')).toBeInTheDocument();
    fireEvent.click(decisions.getByRole('button', { name: 'Refresh' }));
    expect(cos.fetchData).toHaveBeenCalledTimes(1);
  });

  it('keeps checking instead of showing empty Decisions while permission requests are still loading', async () => {
    const cos = makeCos({
      insights: [],
      livePermissionRequests: [],
      permissionRequestsLoaded: false,
      permissionRequestsError: null,
    });
    await renderDashboard(cos);
    const decisions = within(panel('Decisions'));
    expect(decisions.getByText('Checking what needs you…')).toBeInTheDocument();
    expect(decisions.queryByText('Nothing is waiting on you.')).not.toBeInTheDocument();
    expect(decisions.queryByText('0 open')).not.toBeInTheDocument();
  });

  it('shows a permission load error with a dedicated retry instead of an empty Decisions state when permissions fail', async () => {
    const cos = makeCos({
      insights: [],
      livePermissionRequests: [],
      permissionRequestsLoaded: false,
      permissionRequestsError: new Error('Permission feed offline'),
    });
    await renderDashboard(cos);
    const decisions = within(panel('Decisions'));
    expect(decisions.queryByText('Nothing is waiting on you.')).not.toBeInTheDocument();
    expect(decisions.queryByText('0 open')).not.toBeInTheDocument();
    expect(decisions.getByRole('alert')).toHaveTextContent('Could not load permission requests — Permission feed offline');
    fireEvent.click(decisions.getByRole('button', { name: 'Retry' }));
    expect(cos.refreshPermissionRequests).toHaveBeenCalledTimes(1);
    expect(cos.fetchQueue).not.toHaveBeenCalled();
  });

  it('queues what is pending, leaves a task mid-spawn to the running agents, and caps each queue', async () => {
    const userPending = Array.from({ length: 8 }, (_, i) => task(`u${i}`, `User task ${i}`));
    const cos = makeCos({
      agents: [
        // Started moments ago, so its task is still inside the spawn window.
        { id: 'agent-1', status: 'running', taskId: 'u0', startedAt: new Date().toISOString() },
        { id: 'agent-2', status: 'completed', taskId: 'old' },
      ],
      tasks: {
        user: { tasks: [...userPending, task('u-challenged', 'Disputed', { status: 'challenged' })] },
        cos: { tasks: [task('sys-9', 'Audit log rotation')] },
      },
    });
    await renderDashboard(cos);

    const queue = within(panel('Queue'));
    const shown = queue.getAllByTestId('user-task').map(el => el.textContent);
    expect(shown).not.toContain('User task 0');
    expect(shown).toEqual(['User task 1', 'User task 2', 'User task 3', 'User task 4']);
    expect(queue.getByRole('link', { name: '+3 more in Tasks' })).toHaveAttribute('href', '/cos/tasks');
    expect(queue.getByRole('link', { name: 'Add a task' })).toHaveAttribute('href', '/cos/tasks?new=task');
    expect(queue.getByTestId('system-task')).toHaveTextContent('Audit log rotation');

    const agents = within(panel('Agents'));
    expect(agents.getAllByTestId('agent-card').map(el => el.textContent)).toEqual(['agent-1']);
  });

  it('keeps thoughts and status pushed while the mind read was in flight', async () => {
    let answer;
    api.getPersistentMind.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await renderDashboard(makeCos());
    act(() => {
      socketStub.receive('cos:mind:event', { eventId: 'e9', sequence: 9, kind: 'mind.reply', at: '2026-12-03T10:09:00Z', data: { displayText: 'Pushed while reading' } });
      socketStub.receive('cos:mind:status', { status: 'idle', enabled: true });
    });
    await act(async () => answer({
      identity: { name: null },
      state: { status: 'thinking', enabled: true },
      events: [{ eventId: 'e1', sequence: 1, kind: 'mind.thought', at: '2026-12-03T10:00:00Z', data: { displayText: 'Older thought' } }],
    }));
    const mind = panel('Persistent mind');
    expect(within(mind).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      expect.stringContaining('Pushed while reading'),
      expect.stringContaining('Older thought'),
    ]);
    expect(mind).toHaveTextContent('idle');
    expect(mind).not.toHaveTextContent(/thinking/i);
  });

  it('shows what the mind thought, newest first, and takes pushed thoughts without bookkeeping', async () => {
    api.getPersistentMind.mockResolvedValue({
      identity: { name: 'Placeholder' },
      state: { status: 'idle', enabled: true },
      events: [
        { eventId: 'e1', sequence: 1, kind: 'mind.thought', at: '2026-12-03T10:00:00Z', data: { displayText: 'Queue looks healthy' } },
        { eventId: 'e2', sequence: 2, kind: 'mind.model.request', at: '2026-12-03T10:01:00Z', data: { displayText: 'calling model' } },
        { eventId: 'e3', sequence: 3, kind: 'mind.reply', at: '2026-12-03T10:02:00Z', data: { displayText: 'All clear for today' } },
      ],
    });
    await renderDashboard(makeCos());
    const mind = within(panel('Mind · Placeholder'));

    expect(mind.getAllByRole('listitem').map(li => li.textContent)).toEqual([
      expect.stringContaining('All clear for today'),
      expect.stringContaining('Queue looks healthy'),
    ]);
    expect(mind.queryByText('calling model')).not.toBeInTheDocument();

    act(() => {
      socketStub.receive('cos:mind:event', { eventId: 'e4', sequence: 4, kind: 'mind.memory.created', at: '2026-12-03T10:03:00Z', data: { displayText: 'Saved: prefers short answers' } });
      socketStub.receive('cos:mind:event', { eventId: 'e5', sequence: 5, kind: 'mind.wake', at: '2026-12-03T10:04:00Z', data: { displayText: 'woke' } });
    });
    expect(mind.getAllByRole('listitem')[0]).toHaveTextContent('Saved: prefers short answers');
    expect(mind.queryByText('woke')).not.toBeInTheDocument();
  });

  it('summarizes today and lists its accomplishments, re-reading when an agent completes', async () => {
    api.getCosTodayActivity.mockResolvedValue({
      isRunning: true, isPaused: false,
      stats: { completed: 3, succeeded: 2, failed: 1, running: 1, successRate: 67 },
      time: { combined: '1h 5m' },
      accomplishments: [{ description: 'Fix the example parser', taskType: 'user', duration: 180000 }],
    });
    await renderDashboard(makeCos());
    const today = within(panel('Today'));

    expect(today.getByText('2 success / 1 failed')).toBeInTheDocument();
    expect(today.getByText('67%')).toBeInTheDocument();
    expect(today.getByText('1h 5m')).toBeInTheDocument();
    expect(today.getByText('Active')).toBeInTheDocument();
    expect(today.getByRole('list', { name: 'Accomplishments' })).toHaveTextContent('Fix the example parser');
    expect(today.getByText('3m 0s')).toBeInTheDocument();

    const reads = api.getCosTodayActivity.mock.calls.length;
    await act(async () => { socketStub.receive('cos:agent:completed', { agentId: 'agent-x' }); });
    expect(api.getCosTodayActivity.mock.calls.length).toBeGreaterThan(reads);
  });

  it('says nothing was completed yet when the day is empty', async () => {
    await renderDashboard(makeCos());
    expect(within(panel('Today')).getByText('No tasks completed today yet.')).toBeInTheDocument();
  });

  it('shows a failed activity read as an error with a retry, never as an empty day', async () => {
    api.getCosTodayActivity.mockRejectedValueOnce(new Error('Offline'));
    await renderDashboard(makeCos());
    const today = within(panel('Today'));

    expect(today.getByRole('alert')).toHaveTextContent("Could not load today's activity");
    expect(today.queryByText('No tasks completed today yet.')).not.toBeInTheDocument();
    await act(async () => fireEvent.click(today.getByRole('button', { name: 'Retry' })));
    expect(await today.findByText('No tasks completed today yet.')).toBeInTheDocument();
    expect(today.queryByRole('alert')).not.toBeInTheDocument();
  });
});
