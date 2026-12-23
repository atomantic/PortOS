import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter, createMemoryRouter, RouterProvider } from '../../../lib/router/index.js';
import { formatDateTime } from '../../../lib/formatters.js';

vi.mock('../../../hooks/useAssignableInstances', () => ({ default: () => ({ instances: [{ instanceId: 'self', isSelf: true }], isFederated: false }) }));
vi.mock('../../../hooks/useToolUseModelIds.js', () => ({
  default: () => ({ idsByProvider: null, loaded: false }),
}));
const api = vi.hoisted(() => ({
  getCosTasks: vi.fn(),
  recheckCosAgentCleanup: vi.fn(),
  updateCosTask: vi.fn(),
  deleteCosTask: vi.fn(),
  reorderCosTasks: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn() }));

vi.mock('../../../services/apiAgents.js', () => ({
  getCosTasks: api.getCosTasks,
  recheckCosAgentCleanup: api.recheckCosAgentCleanup,
  updateCosTask: api.updateCosTask,
  deleteCosTask: api.deleteCosTask,
  reorderCosTasks: api.reorderCosTasks,
}));
vi.mock('../../ui/Toast', () => ({ default: toast }));
// TaskAddForm pulls in provider/model plumbing not under test — stub it out.
vi.mock('./AgentCard', async () => {
  const { useAgentLiveOutput } = await import('../cosLiveStore');
  return {
    default: ({ agent }) => {
      const liveOutput = useAgentLiveOutput(agent.id);
      return <div>Active agent {agent.id}{liveOutput?.map((entry, i) => <p key={i}>{entry.line}</p>)}</div>;
    },
  };
});
vi.mock('../TaskAddForm', () => ({ default: () => null }));

const drag = vi.hoisted(() => ({ onDragEnd: null }));
vi.mock('../../../lib/dnd/index.js', async importOriginal => {
  const actual = await importOriginal();
  const RealDndContext = actual.DndContext;
  return {
    ...actual,
    DndContext: props => {
      drag.onDragEnd = props.onDragEnd;
      return <RealDndContext {...props} />;
    },
  };
});

const TasksTab = (await import('./TasksTab')).default;
const { CosLiveStoreProvider, createCosLiveStore } = await import('../cosLiveStore');

const emptyTasks = { user: { tasks: [] }, cos: { tasks: [] } };
const renderTab = (props = {}, route = '/cos/tasks') => render(
  <MemoryRouter initialEntries={[route]}>
    <TasksTab tasks={emptyTasks} onRefresh={vi.fn()} providers={[]} apps={[]} {...props} />
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
});

it('shows one timed pause per app and uses the blocked-task actions', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
  try {
    const until = '2026-12-01T11:00:00.000Z';
    const task = { id: 'sys-audit', description: 'Audit test quality\nInstructions', status: 'blocked',
      metadata: { app: 'example-app' }, improvementQueuePauseUntil: until };
    const earlier = { ...task, id: 'sys-earlier', description: 'Earlier audit', improvementQueuePauseUntil: '2026-12-01T10:30:00.000Z' };
    const parked = { ...task, id: 'sys-parked', description: 'Parked task', improvementQueuePauseUntil: undefined };
    const onTaskUnblocked = vi.fn();
    const onTaskDeleted = vi.fn();
    api.updateCosTask.mockResolvedValue({ status: 'pending' });
    api.deleteCosTask.mockResolvedValue({ success: true });
    renderTab({ tasks: { ...emptyTasks, cos: { tasks: [earlier, task, parked] } },
      apps: [{ id: 'example-app', name: 'Example App' }], onTaskUnblocked, onTaskDeleted });

    const banner = screen.getByText(/Improvement queue for Example App is paused by Audit test quality until/i);
    expect(screen.getAllByText(/Improvement queue for/i)).toHaveLength(1);
    expect(within(banner).getByText(formatDateTime(until))).toHaveAttribute('datetime', until);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Resolve' })));
    expect(api.updateCosTask).toHaveBeenCalledExactlyOnceWith(task.id, { status: 'pending', type: 'internal' }, { silent: true });
    expect(onTaskUnblocked).toHaveBeenCalledExactlyOnceWith(task.id);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(api.deleteCosTask).not.toHaveBeenCalled();
    const confirmation = screen.getByRole('group', { name: 'Delete task?' });
    await act(async () => fireEvent.click(within(confirmation).getByRole('button', { name: 'Delete' })));
    expect(api.deleteCosTask).toHaveBeenCalledExactlyOnceWith(task.id, 'internal', { silent: true });
    expect(onTaskDeleted).toHaveBeenCalledExactlyOnceWith(task.id, 'internal');

    await act(async () => vi.advanceTimersByTime(60 * 60_000));
    expect(screen.queryByText(/Improvement queue for/i)).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a drop whose source or target was removed from the current queue', async () => {
  const pendingTask = id => ({ id, description: `Queue task ${id}`, status: 'pending', metadata: {} });
  const first = pendingTask('first');
  const second = pendingTask('second');
  const removed = pendingTask('removed');
  const onRefresh = vi.fn();
  api.reorderCosTasks.mockResolvedValue({ success: true });
  const view = tasks => (
    <MemoryRouter><TasksTab tasks={{ user: { tasks }, cos: { tasks: [] } }} onRefresh={onRefresh} providers={[]} apps={[]} /></MemoryRouter>
  );
  const { rerender } = render(view([first, second, removed]));
  expect(await screen.findByText('Queue task removed')).toBeInTheDocument();
  rerender(view([first, second]));
  await waitFor(() => expect(screen.queryByText('Queue task removed')).not.toBeInTheDocument());

  const drop = (active, over) => act(async () => {
    await drag.onDragEnd({ active: { id: active }, over: { id: over } });
  });
  const queueOrder = () => screen.getAllByRole('button', { name: /Drag to reorder task/ }).map(button => button.getAttribute('aria-label'));
  await drop(removed.id, first.id);
  await drop(first.id, removed.id);

  expect(api.reorderCosTasks).not.toHaveBeenCalled();
  expect(queueOrder()).toEqual(['Drag to reorder task first', 'Drag to reorder task second']);

  await drop(first.id, second.id);
  expect(api.reorderCosTasks).toHaveBeenCalledWith([second.id, first.id], { silent: true });
  expect(queueOrder()).toEqual(['Drag to reorder task second', 'Drag to reorder task first']);
  expect(onRefresh).toHaveBeenCalledTimes(1);
});

it('serializes reorder requests and rolls back against the updated task queue', async () => {
  const pendingTask = id => ({ id, description: `Queue task ${id}`, status: 'pending', metadata: {} });
  const first = pendingTask('first');
  const second = pendingTask('second');
  const removed = pendingTask('removed');
  const added = pendingTask('added');
  const reorder = Promise.withResolvers();
  api.reorderCosTasks.mockReturnValueOnce(reorder.promise).mockResolvedValueOnce({ success: true });
  const onRefresh = vi.fn();
  const view = tasks => (
    <MemoryRouter><TasksTab tasks={{ user: { tasks }, cos: { tasks: [] } }} onRefresh={onRefresh} providers={[]} apps={[]} /></MemoryRouter>
  );
  const { rerender } = render(view([first, second, removed]));
  const drop = (active, over) => drag.onDragEnd({ active: { id: active.id }, over: { id: over.id } });
  let pendingDrop;
  await act(async () => {
    pendingDrop = drop(first, second);
    await drop(second, removed);
  });
  expect(api.reorderCosTasks).toHaveBeenCalledExactlyOnceWith([second.id, first.id, removed.id], { silent: true });

  rerender(view([first, second, added]));
  await act(async () => {
    reorder.reject(new Error('Reorder failed'));
    await pendingDrop;
  });
  expect(toast.error).toHaveBeenCalledWith('Reorder failed');
  expect(screen.queryByText('Queue task removed')).not.toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: /Drag to reorder task/ }).map(button => button.getAttribute('aria-label')))
    .toEqual(['Drag to reorder task first', 'Drag to reorder task second', 'Drag to reorder task added']);

  await act(async () => drop(added, first));
  expect(api.reorderCosTasks).toHaveBeenLastCalledWith([added.id, first.id, second.id], { silent: true });
  expect(onRefresh).toHaveBeenCalledTimes(1);
});

it('opens and focuses the task identified by the queue deep link', async () => {
  const task = { id: 'task-example', description: 'Review an example task', status: 'completed', metadata: {} };
  renderTab({ tasks: { user: { tasks: [task] }, cos: { tasks: [] } } }, '/cos/tasks?task=task-example&source=user');

  await waitFor(() => expect(document.getElementById('cos-task-user-task-example')).not.toBeNull());
  const row = document.getElementById('cos-task-user-task-example');
  expect(row).toHaveAttribute('aria-current', 'true');
  expect(row).toHaveFocus();
});

// The server registers an agent as `running` BEFORE it flips the agent's task
// off `pending`, so between those two writes a task legitimately reads as
// pending on one list and running on the other. The tab must settle that from
// the agent list rather than rendering the task in both sections at once.
describe('TasksTab spawning window', () => {
  const pendingTask = (id, extra = {}) => ({ id, description: `Task ${id}`, status: 'pending', metadata: {}, ...extra });
  // `startedAt` is how the settlement tells a live spawn from a zombie record —
  // registerAgent always stamps it. See server/lib/cos/cosSpawnWindow.js.
  const liveAgent = (id, taskId, ageMs = 0) => ({ id, status: 'running', taskId, startedAt: new Date(Date.now() - ageMs).toISOString() });

  it('shows idle cleanup as pending for both queues', async () => {
    const heldTask = id => ({ id, description: `Finalize ${id}`, status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: `agent-${id}` } });
    renderTab({
      tasks: { user: { tasks: [heldTask('task-example')] }, cos: { tasks: [heldTask('sys-rl-example')] } },
      agents: [{ id: 'agent-sys-rl-example', taskId: 'sys-rl-example', status: 'completed' }],
    });

    expect(await screen.findByText('Finalize task-example')).toBeInTheDocument();
    expect(screen.getByText('Finalize sys-rl-example')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /finalizing delivery/i })).toBeNull();
    expect(screen.getAllByText('Pending (1)')).toHaveLength(2);
    expect(screen.queryByText(/^Active \(/)).toBeNull();
    expect(screen.getAllByRole('button', { name: /Status: cleanup pending/ })).toHaveLength(2);

  });

  it('moves cleanup to Active only while its owner has live delivery activity', async () => {
    const task = { id: 'sys-cleanup', description: 'Finish cleanup', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-owner' } };
    const owner = { id: 'agent-owner', taskId: task.id, status: 'completed' };
    const view = activity => <MemoryRouter><TasksTab tasks={{ user: { tasks: [] }, cos: { tasks: [task] } }}
      agents={[{ ...owner, deliveryActivity: activity }]} onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
    const { rerender } = render(view(null));
    expect(await screen.findByText('Pending (1)')).toBeInTheDocument();
    rerender(view({ label: 'Checking repository preservation' }));
    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    rerender(view(null));
    expect(await screen.findByText('Pending (1)')).toBeInTheDocument();
  });

  it.each(['user', 'internal'])('preserves an unsaved %s task edit through cleanup activity changes', async source => {
    const task = { id: 'held-draft', description: 'Original description', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-owner' } };
    const owner = { id: 'agent-owner', taskId: task.id, status: 'completed' };
    const view = activity => <MemoryRouter><TasksTab tasks={{ user: { tasks: source === 'user' ? [task] : [] },
      cos: { tasks: source === 'internal' ? [task] : [] } }} agents={[{ ...owner, deliveryActivity: activity }]}
      onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
    const { rerender } = render(view(null));
    fireEvent.click(await screen.findByRole('button', { name: `Edit task ${task.id}` }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Task description' }), { target: { value: 'My unfinished edit' } });
    rerender(view({ label: 'Checking cleanup' }));
    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Task description' })).toHaveValue('My unfinished edit');
    rerender(view(null));
    expect(await screen.findByText('Pending (1)')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Task description' })).toHaveValue('My unfinished edit');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('group', { name: 'Confirm discard task edits' })).toBeInTheDocument();
  });

  it('preserves a task block dialog while cleanup moves between sections', async () => {
    const task = { id: 'held-modal', description: 'Finish delivery', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-owner' } };
    const owner = { id: 'agent-owner', taskId: task.id, status: 'completed' };
    const view = activity => <MemoryRouter><TasksTab tasks={{ user: { tasks: [] }, cos: { tasks: [task] } }}
      agents={[{ ...owner, deliveryActivity: activity }]} onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
    const { rerender } = render(view(null));
    fireEvent.click(await screen.findByRole('button', { name: `Mark task as blocked ${task.id}` }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason this task is blocked' }), { target: { value: 'Need a review' } });
    rerender(view({ label: 'Checking cleanup' }));
    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Reason this task is blocked' })).toHaveValue('Need a review');
  });

  it('keeps only queued user tasks sortable when cleanup is pending', async () => {
    const queued = { id: 'queued', description: 'Queued task', status: 'pending', metadata: {} };
    const held = { id: 'held', description: 'Held cleanup', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-owner' } };
    renderTab({ tasks: { user: { tasks: [queued, held] }, cos: { tasks: [] } },
      agents: [{ id: 'agent-owner', taskId: held.id, status: 'completed' }] });
    const queuedRow = await screen.findByText('Queued task');
    const heldRow = screen.getByText('Held cleanup');
    expect(within(queuedRow.closest('[data-task-group]')).getByRole('button', { name: `Drag to reorder task ${queued.id}` })).toBeInTheDocument();
    expect(within(heldRow.closest('[data-task-group]')).queryByRole('button', { name: `Drag to reorder task ${held.id}` })).toBeNull();
  });

  it('shows exact retry-cleanup activity but ignores an unattributed boolean hold', async () => {
    const held = { id: 'retry-held', description: 'Retry cleanup', status: 'in_progress', metadata: { retryPendingCleanup: 'agent-owner' } };
    const owner = { id: 'agent-owner', taskId: held.id, status: 'completed', deliveryActivity: { label: 'Saving retry checkout' } };
    const view = (task, agent) => <MemoryRouter><TasksTab tasks={{ user: { tasks: [] }, cos: { tasks: [task] } }}
      agents={[agent]} onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
    const { rerender } = render(view(held, owner));
    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    expect(screen.getByText('Saving retry checkout')).toBeInTheDocument();
    rerender(view({ ...held, metadata: { retryPendingCleanup: 'true' } }, { ...owner, id: 'true' }));
    expect(await screen.findByText('Pending (1)')).toBeInTheDocument();
    expect(screen.queryByText('Active (1)')).toBeNull();
  });

  it('prefers the active retry owner when delivery and retry holds name different owners', async () => {
    const task = { id: 'two-owners', description: 'Delivery and retry cleanup', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-delivery', retryPendingCleanup: 'agent-retry' } };
    renderTab({ tasks: { user: { tasks: [] }, cos: { tasks: [task] } }, agents: [
      { id: 'agent-delivery', taskId: task.id, status: 'completed' },
      { id: 'agent-retry', taskId: task.id, status: 'completed', deliveryActivity: { label: 'Saving the retry checkout' } },
    ] });
    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    expect(screen.getByText('Saving the retry checkout')).toBeInTheDocument();
  });

  it.each([
    ['loading', false, null, {}, /Agent status is loading/],
    ['failed', true, 'unavailable', {}, /Agent status could not be loaded/],
    ['peer owner', true, null, { claimedBy: 'peer' }, /different instance claimed this task/],
  ])('keeps %s activity explicitly unconfirmed', async (_label, agentsLoaded, agentsError, metadata, reason) => {
    const task = { id: 'unknown', description: 'Activity needs confirmation', status: 'in_progress', metadata };
    renderTab({ tasks: { user: { tasks: [] }, cos: { tasks: [task] } }, agentsLoaded, agentsError });
    expect(await screen.findByText('Activity unconfirmed (1)')).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText('Pending (1)')).toBeNull();
  });

  it('does not show a stale running agent or reset action after the agent read fails', async () => {
    const task = { id: 'stale', description: 'Stale task', status: 'in_progress', metadata: {} };
    renderTab({ tasks: { user: { tasks: [] }, cos: { tasks: [task] } }, agentsLoaded: true, agentsError: 'unavailable',
      agents: [liveAgent('agent-old', task.id)] });
    expect(await screen.findByText('Activity unconfirmed (1)')).toBeInTheDocument();
    expect(screen.queryByText('Active agent agent-old')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset spawn budget and run' })).toBeNull();
    expect(screen.getByRole('button', { name: /Status: activity unconfirmed/ })).toBeDisabled();
  });

  it('still recognizes a locally idle preflight while the agent list is loading', async () => {
    const task = { id: 'preflight-demand-1', description: 'Queued preparation', status: 'in_progress', preflightActive: false,
      metadata: { machineLocal: 'true', preflight: { requestId: 'demand-1', phase: 'queued', steps: [{ key: 'prepare', label: 'Preparing', status: 'pending' }] } } };
    renderTab({ tasks: { user: { tasks: [] }, cos: { tasks: [task] } }, agentsLoaded: false });
    expect(await screen.findByText('Pending (1)')).toBeInTheDocument();
    expect(screen.queryByText('Activity unconfirmed (1)')).toBeNull();
  });

  it('uses live preflight activity instead of a persisted preparing phase', async () => {
    const task = { id: 'preflight-demand-1', description: 'Preparing a task', status: 'in_progress',
      metadata: { machineLocal: true, preflight: { requestId: 'demand-1', phase: 'preparing', steps: [{ key: 'prepare', label: 'Preparing', status: 'active' }] } } };
    const view = active => <MemoryRouter><TasksTab tasks={{ user: { tasks: [] }, cos: { tasks: [{ ...task, preflightActive: active }] } }}
      onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
    const { rerender } = render(view(false));
    expect(await screen.findByText('Pending (1)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset spawn budget and run' })).toBeNull();
    rerender(view(true));
    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    expect(screen.getByText('running now — no agent has started yet')).toBeInTheDocument();
  });

  it('keeps a legacy shared preflight unconfirmed without local activity evidence', async () => {
    const task = { id: 'preflight-legacy', description: 'Shared preparation', status: 'in_progress', preflightActive: false,
      metadata: { preflight: { requestId: 'legacy', phase: 'preparing', steps: [{ key: 'prepare', label: 'Preparing', status: 'active' }] } } };
    renderTab({ tasks: { user: { tasks: [] }, cos: { tasks: [task] } }, agentsLoaded: true });
    expect(await screen.findByText('Activity unconfirmed (1)')).toBeInTheDocument();
    expect(screen.getByText(/shared pre-agent card may be running/)).toBeInTheDocument();
    expect(screen.getByText('activity unconfirmed')).toBeInTheDocument();
    expect(screen.queryByText('waiting for preparation')).toBeNull();
  });

  it('keeps an actual running agent active even if an old cleanup marker remains', async () => {
    renderTab({
      tasks: { user: { tasks: [] }, cos: { tasks: [{ ...pendingTask('sys-running'), status: 'in_progress',
        metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-older' } }] } },
      agents: [liveAgent('agent-current', 'sys-running')],
    });

    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    expect(screen.getByText('Active agent agent-current')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /finalizing delivery/ })).toBeNull();
  });

  it('shows the exact cleanup failure and owner in normal task groups and animates only live work', async () => {
    const task = { id: 'task-held', description: 'Deliver example change', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-owner' } };
    const owner = { id: 'agent-owner', taskId: task.id, status: 'completed', metadata: {
      repoStateVerification: { checkedAt: '2026-01-01T12:00:00Z', reasons: ['cleanup-already-warned'] },
      cleanupOutcome: { status: 'blocked', reason: 'preservation-unverified', taskId: 'task-recovery' },
    }, result: { taskOutcome: { reason: 'The archive still needs verification.' } } };
    const view = activity => <MemoryRouter><TasksTab tasks={{ user: { tasks: [task] }, cos: { tasks: [] } }}
      agents={[{ ...owner, deliveryActivity: activity }, { id: 'agent-other', taskId: task.id, status: 'completed' }]}
      onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
    const { rerender } = render(view(null));
    expect(await screen.findByText('Deliver example change')).toBeInTheDocument();
    expect(screen.queryByText(/recovery sweep|recovery schedule/i)).toBeNull();
    expect(screen.getByText(/Execution ended; delivery or cleanup still needs repair/)).toBeInTheDocument();
    expect(screen.getByText('Last check: preservation unverified.')).toBeInTheDocument();
    expect(screen.getByText(/Last checked:/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View recovery task/ })).toHaveAttribute('href', '/cos/tasks?task=task-recovery');
    expect(screen.getByRole('link', { name: /View agent report/ })).toHaveAttribute('href', '/cos/agents/agent-owner');
    expect(screen.getByLabelText('Delivery activity').querySelector('.animate-spin')).toBeNull();
    rerender(view({ label: 'Checking repository preservation' }));
    expect(screen.getByText('Checking repository preservation')).toBeInTheDocument();
    expect(screen.getByLabelText('Delivery activity').querySelector('.animate-spin')).not.toBeNull();
    rerender(view(null));
    expect(screen.getByText(/Execution ended; delivery or cleanup still needs repair/)).toBeInTheDocument();
    expect(screen.getByLabelText('Delivery activity').querySelector('.animate-spin')).toBeNull();
  });

  it('rechecks only the selected cleanup owner and reports a remaining hold', async () => {
    api.recheckCosAgentCleanup.mockResolvedValue({ ok: true, verified: false, reasons: ['active-agent-owner'] });
    const task = { id: 'sys-held', description: 'Finish delivery', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-owner' } };
    renderTab({ tasks: { user: { tasks: [] }, cos: { tasks: [task] } },
      agents: [{ id: 'agent-owner', taskId: task.id, status: 'completed', result: { cleanupPending: true } }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry cleanup' }));
    await waitFor(() => expect(api.recheckCosAgentCleanup).toHaveBeenCalledWith('agent-owner', task.id, { silent: true }));
    expect(await screen.findByText(/Cleanup still needs attention: Waiting for the current workspace owner/)).toBeInTheDocument();
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('sys-held: Cleanup still needs attention'));
  });

  it('announces cleanup results even if activity moves the row between sections', async () => {
    let resolveCheck;
    api.recheckCosAgentCleanup.mockImplementation(() => new Promise(resolve => { resolveCheck = resolve; }));
    const task = { id: 'sys-held', description: 'Finish delivery', status: 'in_progress',
      metadata: { deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-owner' } };
    const owner = { id: 'agent-owner', taskId: task.id, status: 'completed', result: { cleanupPending: true } };
    const view = activity => <MemoryRouter><TasksTab tasks={{ user: { tasks: [] }, cos: { tasks: [task] } }}
      agents={[{ ...owner, deliveryActivity: activity }]} onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
    const { rerender } = render(view(null));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry cleanup' }));
    rerender(view({ label: 'Checking cleanup' }));
    expect(await screen.findByText('Active (1)')).toBeInTheDocument();
    await act(async () => resolveCheck({ ok: true, verified: false, reasons: ['cleanup-review-required'] }));
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('retained checkout needs a preservation review'));
  });

  it('moves a pending task with a live agent out of Pending and into Active', async () => {
    vi.useFakeTimers();
    try {
      const store = createCosLiveStore();
      store.queueAgentOutput('agent-1', 'Implementing the change');
      vi.advanceTimersByTime(100);
      render(
        <CosLiveStoreProvider store={store}>
          <MemoryRouter initialEntries={['/cos/tasks']}>
            <TasksTab
              tasks={{ user: { tasks: [pendingTask('task-spawning'), pendingTask('task-waiting')] }, cos: { tasks: [] } }}
              agents={[liveAgent('agent-1', 'task-spawning')]}
              onRefresh={vi.fn()}
              providers={[]}
              apps={[]}
            />
          </MemoryRouter>
        </CosLiveStoreProvider>,
      );

      expect(screen.getByText('Pending (1)')).toBeInTheDocument();
      expect(screen.getByText('Active (1)')).toBeInTheDocument();
      expect(screen.getByText(/Active agent agent-1/)).toBeInTheDocument();
      expect(screen.getByText('Implementing the change')).toBeInTheDocument();
      store.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a pending system task pending when its agent has already completed', async () => {
    renderTab({
      tasks: { user: { tasks: [] }, cos: { tasks: [pendingTask('cos-task-1')] } },
      agents: [{ id: 'agent-1', status: 'completed', taskId: 'cos-task-1' }],
    });

    await waitFor(() => expect(screen.getByText('Pending (1)')).toBeInTheDocument());
    expect(screen.queryByText(/^Active \(/)).not.toBeInTheDocument();
  });

  it('hands the task back to Pending once its holder is too old to be mid-spawn', async () => {
    // Past SPAWN_CLAIM_GRACE_MS a `running` agent on a `pending` task is a zombie,
    // not a spawn in flight — and `forceSpawnTask` supersedes it on the same
    // bound. Keeping it under Active would hide the stuck task in a section whose
    // rows are presented as work already underway.
    renderTab({
      tasks: { user: { tasks: [pendingTask('task-stuck')] }, cos: { tasks: [] } },
      agents: [liveAgent('agent-1', 'task-stuck', 10 * 60 * 1000)],
    });

    await waitFor(() => expect(screen.getByText('Pending (1)')).toBeInTheDocument());
    expect(screen.queryByText(/^Active \(/)).not.toBeInTheDocument();
  });

  it('keeps Process now reachable for a task whose agent record is stuck running', async () => {
    renderTab({
      tasks: { user: { tasks: [pendingTask('task-spawning')] }, cos: { tasks: [] } },
      agents: [liveAgent('agent-1', 'task-spawning')],
    });

    await waitFor(() => expect(screen.getByText('Active (1)')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Task details and actions'));
    // An agent stuck at `running` (the dead-process state the orphan sweep clears)
    // would otherwise leave the row with no way to re-dispatch it. Duplicate
    // dispatch is refused server-side by forceSpawnTask, not by hiding this.
    expect(screen.getByRole('button', { name: /Process task now/i })).toBeInTheDocument();
  });

  it('still offers Process now for a genuinely queued task', async () => {
    renderTab({
      tasks: { user: { tasks: [pendingTask('task-waiting')] }, cos: { tasks: [] } },
      agents: [],
    });

    await waitFor(() => expect(screen.getByText('Pending (1)')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Process task now/i })).toBeInTheDocument();
  });
});

it('focuses a deep link when its task arrives, then preserves user focus on refresh', async () => {
  const task = { id: 'task-example', description: 'Review an example task', status: 'completed', metadata: {} };
  const view = (tasks) => <MemoryRouter initialEntries={['/cos/tasks?task=task-example&source=user']}>
    <input aria-label="Draft" />
    <TasksTab tasks={tasks} onRefresh={vi.fn()} providers={[]} apps={[]} />
  </MemoryRouter>;
  const { rerender } = render(view(emptyTasks));
  rerender(view({ user: { tasks: [task] }, cos: { tasks: [] } }));
  await waitFor(() => expect(document.getElementById('cos-task-user-task-example')).toHaveFocus());
  const draft = screen.getByRole('textbox', { name: 'Draft' });
  draft.focus();
  const row = document.getElementById('cos-task-user-task-example');
  const scroll = vi.spyOn(row, 'scrollIntoView');
  rerender(view({ user: { tasks: [{ ...task }] }, cos: { tasks: [] } }));
  await waitFor(() => expect(draft).toHaveFocus());
  expect(scroll).not.toHaveBeenCalled();
});


it('refreshes expanded history on completed changes without fetching it for queue heartbeats', async () => {
  const completed = id => ({ id, description: `Completed ${id}`, status: 'completed', metadata: {} });
  api.getCosTasks.mockResolvedValueOnce({ items: [completed('old')], total: 1, nextCursor: null })
    .mockResolvedValueOnce({ items: [completed('new'), completed('old')], total: 2, nextCursor: null })
    .mockResolvedValueOnce({ items: [completed('replacement')], total: 1, nextCursor: null });
  const view = (count, revision = 0) => <MemoryRouter><TasksTab tasks={{ user: { tasks: [], completedCount: count }, cos: { tasks: [], completedCount: 0 } }} completedRevision={revision} onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>;
  const { rerender } = render(view(1));
  expect(api.getCosTasks).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Completed (1)' }));
  await screen.findByText('Completed old');
  rerender(view(1));
  expect(api.getCosTasks).toHaveBeenCalledTimes(1);
  rerender(view(2));
  await screen.findByText('Completed new');
  rerender(view(1, 1));
  await screen.findByText('Completed replacement');
  expect(screen.queryByText('Completed old')).not.toBeInTheDocument();
  expect(api.getCosTasks).toHaveBeenCalledTimes(3);
});

it('displays loading spinners while tasks are loading instead of empty messages', async () => {
  renderTab({ tasks: { user: null, cos: null } });
  await act(async () => {});

  expect(screen.queryByText('No user tasks. Add one above or edit TASKS.md directly.')).not.toBeInTheDocument();
  expect(screen.queryByText('No system tasks.')).not.toBeInTheDocument();
  expect(screen.queryByText(/0 pending · 0 active · 0 blocked/)).not.toBeInTheDocument();

  expect(screen.getAllByLabelText('Loading task queue…').length).toBeGreaterThanOrEqual(1);
  expect(screen.getByLabelText('Loading system tasks…')).toBeInTheDocument();
});

describe('a challenged task in the queue', () => {
  const challenged = {
    id: 'user-challenged',
    description: 'Disputed user work',
    status: 'challenged',
    metadata: { challenge: { reason: 'reviewer misread the diff', reviewer: 'ollama' } },
  };
  const view = tasks => (
    <MemoryRouter><TasksTab tasks={tasks} onRefresh={vi.fn()} providers={[]} apps={[]} /></MemoryRouter>
  );

  it('gets its own Challenged section with Resolve controls and no empty state', async () => {
    renderTab({ tasks: { user: { tasks: [challenged] }, cos: { tasks: [{ ...challenged, id: 'sys-challenged', description: 'Disputed system work' }] } } });

    expect(await screen.findByText('Disputed user work')).toBeInTheDocument();
    expect(screen.getByText('Disputed system work')).toBeInTheDocument();
    expect(screen.getAllByText('Challenged (1)')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Uphold' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Escalate' })).toHaveLength(2);
    expect(screen.queryByText(/No user tasks/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No system tasks/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Queue status')).toHaveTextContent('2 challenged');
    expect(screen.queryByRole('button', { name: /Drag to reorder task/ })).not.toBeInTheDocument();
  });

  it('keeps the same row element when a pending task becomes challenged', async () => {
    const pending = { ...challenged, status: 'pending', metadata: {} };
    const { rerender } = render(view({ user: { tasks: [pending] }, cos: { tasks: [] } }));
    const before = (await screen.findByText('Disputed user work')).closest('[data-task-group]');
    expect(before).not.toBeNull();

    rerender(view({ user: { tasks: [challenged] }, cos: { tasks: [] } }));
    await screen.findByRole('button', { name: 'Uphold' });
    expect(screen.getByText('Disputed user work').closest('[data-task-group]')).toBe(before);
  });
});

describe('TasksTab unsaved task edits (#23809)', () => {
  const guardedTask = { id: 'guard-task', description: 'Guarded task', status: 'pending', metadata: {} };
  const renderWithRoutes = () => {
    const router = createMemoryRouter([
      { path: '/cos/tasks', element: <TasksTab tasks={{ user: { tasks: [guardedTask] }, cos: { tasks: [] } }} onRefresh={vi.fn()} providers={[]} apps={[]} /> },
      { path: '/cos/agents', element: <div>agents page</div> },
    ], { initialEntries: ['/cos/tasks'] });
    render(<RouterProvider router={router} />);
    return router;
  };
  const navigate = (router, to) => act(async () => { await router.navigate(to); });

  it('lets navigation through when no task edit is unsaved', async () => {
    const router = renderWithRoutes();
    await navigate(router, '/cos/agents');
    expect(await screen.findByText('agents page')).toBeInTheDocument();
  });

  it('parks navigation behind a confirm while an inline task edit has unsaved changes', async () => {
    const router = renderWithRoutes();
    fireEvent.click(screen.getByRole('button', { name: `Edit task ${guardedTask.id}` }));
    fireEvent.change(screen.getByLabelText('Task description'), { target: { value: 'unsaved text' } });

    await navigate(router, '/cos/agents');
    expect(await screen.findByText('Discard your unsaved task edits?')).toBeInTheDocument();
    expect(screen.queryByText('agents page')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByText('Discard your unsaved task edits?')).not.toBeInTheDocument());
    expect(screen.queryByText('agents page')).not.toBeInTheDocument();
  });
});
