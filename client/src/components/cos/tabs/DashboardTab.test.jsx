import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getCosLearningDurations: vi.fn(),
  getCosTodayActivity: vi.fn(),
  getPersistentMind: vi.fn(),
  approveCosTask: vi.fn(),
  updateCosTask: vi.fn(),
  triggerCosOnDemandTask: vi.fn(),
  killCosAgent: vi.fn(),
  pauseCosAgent: vi.fn(),
}));
const processes = vi.hoisted(() => ({ data: [], error: null, refetch: vi.fn() }));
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
vi.mock('../../../hooks/useProcessSnapshot', () => ({
  useProcessSnapshot: () => ({ data: processes.data, loading: false, error: processes.error, refetch: processes.refetch }),
}));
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
    tasks: { user: { grouped: { pending: [] } }, cos: { grouped: { pending: [] } } },
    tasksError: null,
    agents: [],
    agentsLoaded: true,
    agentsError: null,
    liveOutputs: {},
    providers: [],
    providersLoaded: true,
    apps: [],
    appsStatus: 'ready',
    readApps: vi.fn(),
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
    processes.data = [];
    processes.error = null;
    api.getCosLearningDurations.mockResolvedValue({});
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
        { type: 'agent-feedback', priority: 'medium', icon: 'MessageSquare', title: '3 completed runs need feedback',
          description: 'Rate them', action: { label: 'Review runs', route: '/cos/agents?feedback=needs-feedback' } },
        { type: 'tasks', priority: 'info', icon: 'ListTodo', title: '4 pending tasks', action: { label: 'View Tasks', route: '/cos/tasks' } },
      ],
    });
    await renderDashboard(cos);
    const decisions = within(panel('Decisions'));

    expect(decisions.getByText('2 tasks awaiting approval')).toBeInTheDocument();
    expect(decisions.getByText('3 completed runs need feedback')).toBeInTheDocument();
    expect(decisions.queryByText('4 pending tasks')).not.toBeInTheDocument();
    expect(decisions.getAllByRole('button', { name: /Approve/ })).toHaveLength(2);

    await act(async () => fireEvent.click(decisions.getAllByRole('button', { name: /Approve/ })[1]));
    expect(api.approveCosTask).toHaveBeenCalledWith('task-b', { silent: true });
    expect(cos.fetchData).toHaveBeenCalled();

    await act(async () => fireEvent.click(decisions.getByRole('button', { name: /Unblock/ })));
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

  it('carries the CoS status and controls the avatar panel holds on other tabs', async () => {
    const cos = makeCos({ status: { running: true, paused: false, config: { maxConcurrentAgents: 4 }, stats: { tasksCompleted: 12 } } });
    await renderDashboard(cos);
    const statusRow = within(screen.getByRole('region', { name: 'Chief of Staff status' }));
    expect(statusRow.getByText('Done')).toBeInTheDocument();
    fireEvent.click(statusRow.getByRole('button', { name: 'Pause Chief of Staff scheduling' }));
    expect(cos.handlePause).toHaveBeenCalled();
    fireEvent.click(statusRow.getByRole('button', { name: 'Stop Chief of Staff agent' }));
    expect(cos.handleStop).toHaveBeenCalled();
  });

  it('mounts the panels in reading order, what needs the operator first, so focus follows what the eye sees', async () => {
    const { container } = await renderDashboard(makeCos());
    const order = [...container.querySelectorAll('section[data-area]')].map(section => section.dataset.area);
    expect(order).toEqual(['decisions', 'apps', 'agents', 'mind', 'queue', 'today']);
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
    const toggle = decisions.getByRole('button', { name: 'Show 3 more' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(decisions.getAllByRole('button', { name: /Run Now/ })).toHaveLength(7);
    fireEvent.click(decisions.getByRole('button', { name: 'Show fewer' }));
    expect(decisions.getAllByRole('button', { name: /Run Now/ })).toHaveLength(4);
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

  it('queues what is pending, leaves a task mid-spawn to the running agents, and caps each queue', async () => {
    const userPending = Array.from({ length: 8 }, (_, i) => task(`u${i}`, `User task ${i}`));
    const cos = makeCos({
      agents: [
        // Started moments ago, so its task is still inside the spawn window.
        { id: 'agent-1', status: 'running', taskId: 'u0', startedAt: new Date().toISOString() },
        { id: 'agent-2', status: 'completed', taskId: 'old' },
      ],
      tasks: {
        user: { grouped: { pending: userPending } },
        cos: { grouped: { pending: [task('sys-9', 'Audit log rotation')] } },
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

  it('lists troubled apps first from the live PM2 snapshot, flags unreadable ones and counts stopped ones', async () => {
    processes.data = [
      { name: 'web', status: 'online', cpu: 4, memory: 1024 * 1024 * 50, uptime: 3_600_000, restarts: 0 },
      { name: 'worker', status: 'errored', cpu: 0, memory: 0, uptime: null, restarts: 7 },
      { name: 'api', status: 'online', cpu: 12, memory: 1024 * 1024 * 200, uptime: 7_200_000, restarts: 0 },
    ];
    const cos = makeCos({
      apps: [
        { id: 'app-a', name: 'Alpha', overallStatus: 'online', pm2ProcessNames: ['web'] },
        { id: 'app-b', name: 'Bravo', overallStatus: 'online', pm2ProcessNames: ['api', 'worker'] },
        { id: 'app-c', name: 'Charlie', overallStatus: 'stopped', pm2ProcessNames: ['idle'], pm2Status: { idle: { name: 'idle', status: 'stopped' } } },
        { id: 'app-d', name: 'Delta', overallStatus: 'n/a' },
        { id: 'app-e', name: 'Echo', overallStatus: 'online', archived: true, pm2ProcessNames: ['web'] },
        { id: 'app-f', name: 'Foxtrot', overallStatus: 'unknown', degraded: true, pm2Home: '/srv/other-pm2', pm2ProcessNames: ['remote'] },
      ],
    });
    await renderDashboard(cos);
    const apps = within(panel('Apps'));

    const names = apps.getAllByRole('row').map(row => row.textContent).filter(text => /Alpha|Bravo/.test(text));
    expect(names[0]).toMatch(/Bravo.*Errored/);
    expect(names[1]).toMatch(/Alpha.*Online.*4%.*50 MB.*1h/);
    // An app whose status could not be read is shown and counted as needing a look.
    expect(apps.getByRole('link', { name: /Foxtrot.*Status unknown/ })).toBeInTheDocument();
    expect(panel('Apps')).toHaveTextContent('1 up · 2 need a look · 1 stopped');
    expect(apps.queryByText('Charlie')).not.toBeInTheDocument();
    expect(apps.queryByText('Delta')).not.toBeInTheDocument();
    expect(apps.queryByText('Echo')).not.toBeInTheDocument();
    expect(apps.getByRole('link', { name: '1 stopped app' })).toHaveAttribute('href', '/apps');
  });

  it('treats an app whose status could not be read as needing a look even when nothing errored', async () => {
    processes.data = [{ name: 'web', status: 'online', cpu: 1, memory: 1024, uptime: 60_000, restarts: 0 }];
    await renderDashboard(makeCos({
      apps: [
        { id: 'app-a', name: 'Alpha', overallStatus: 'online', pm2ProcessNames: ['web'] },
        { id: 'app-f', name: 'Foxtrot', overallStatus: 'unknown', degraded: true, pm2Home: '/srv/other-pm2', pm2ProcessNames: ['remote'] },
      ],
    }));
    expect(panel('Apps')).toHaveTextContent('1 up · 1 need a look');
  });

  it('trusts a read live snapshot over cached status, so a vanished process degrades its app', async () => {
    processes.data = [{ name: 'web', status: 'online', cpu: 1, memory: 1024, uptime: 60_000, restarts: 0 }];
    await renderDashboard(makeCos({
      apps: [{
        id: 'app-b', name: 'Bravo', overallStatus: 'online', pm2ProcessNames: ['web', 'worker'],
        pm2Status: { web: { name: 'web', status: 'online' }, worker: { name: 'worker', status: 'online' } },
      }],
    }));
    expect(within(panel('Apps')).getByRole('link', { name: /Bravo/ })).toHaveTextContent('Degraded');
  });

  it('lists an app PM2 is restarting as down, not stopped, and lets a live read settle an unknown status', async () => {
    processes.data = [
      { name: 'loop', status: 'waiting restart', cpu: 0, memory: 0, uptime: null, restarts: 9, restartEvidence: { kind: 'crashLoop' } },
      { name: 'back', status: 'online', cpu: 2, memory: 2048, uptime: 120_000, restarts: 0 },
    ];
    await renderDashboard(makeCos({
      apps: [
        { id: 'app-g', name: 'Golf', overallStatus: 'online', pm2ProcessNames: ['loop'] },
        // Read while PM2 was unreachable; the live snapshot now has its process online.
        { id: 'app-h', name: 'Hotel', overallStatus: 'unknown', degraded: true, pm2ProcessNames: ['back'] },
      ],
    }));
    const apps = within(panel('Apps'));
    expect(apps.getByRole('link', { name: /Golf/ })).toHaveTextContent('Errored');
    expect(apps.getByRole('link', { name: /Hotel/ })).toHaveTextContent('Online');
    expect(apps.queryByText(/stopped app/)).not.toBeInTheDocument();
  });

  it('reads a crashed app on its own PM2 home as errored, not unknown', async () => {
    await renderDashboard(makeCos({
      apps: [{
        id: 'app-i', name: 'India', overallStatus: 'unknown', pm2Home: '/srv/other-pm2', pm2ProcessNames: ['api'],
        pm2Status: { api: { status: 'errored', restarts: 4 } },
      }],
    }));
    expect(within(panel('Apps')).getByRole('link', { name: /India/ })).toHaveTextContent('Errored');
  });

  it('ages a cached uptime from when the app list was read, untouched by unrelated live pushes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
      const cos = makeCos({
        apps: [{
          id: 'app-j', name: 'Juliet', overallStatus: 'online', pm2Home: '/srv/other-pm2', pm2ProcessNames: ['api'],
          pm2Status: { api: { status: 'online', uptime: 3_600_000 } },
        }],
      });
      const { rerender } = render(<MemoryRouter><DashboardTab cos={cos} /></MemoryRouter>);
      await act(async () => {});
      const juliet = () => within(panel('Apps')).getByRole('row', { name: /Juliet/ });
      expect(juliet()).toHaveTextContent(/1h$/);

      vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
      processes.data = [{ name: 'web', status: 'online', cpu: 3, memory: 1024, uptime: 60_000, restarts: 0 }];
      rerender(<MemoryRouter><DashboardTab cos={cos} /></MemoryRouter>);
      expect(juliet()).toHaveTextContent(/3h$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flags a failed live PM2 read and retries it, keeping the cached rows', async () => {
    processes.data = null;
    processes.error = new Error('daemon unreachable');
    await renderDashboard(makeCos({
      apps: [{ id: 'app-a', name: 'Alpha', overallStatus: 'online', pm2ProcessNames: ['web'], pm2Status: { web: { name: 'web', status: 'online' } } }],
    }));
    const apps = within(panel('Apps'));
    expect(apps.getByRole('alert')).toHaveTextContent('Could not load live PM2 status — daemon unreachable');
    expect(apps.getByRole('link', { name: /Alpha/ })).toHaveTextContent('Online');
    fireEvent.click(apps.getByRole('button', { name: 'Retry' }));
    expect(processes.refetch).toHaveBeenCalled();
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
    expect(today.getByText('3m')).toBeInTheDocument();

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
