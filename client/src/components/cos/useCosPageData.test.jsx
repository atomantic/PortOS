import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: (event, handler) => handlers.set(event, handler),
    off: (event, handler) => { if (handlers.get(event) === handler) handlers.delete(event); },
    emit: vi.fn(),
    receive: (event, payload) => handlers.get(event)?.(payload),
    reset: () => handlers.clear(),
  };
});

vi.mock('../../hooks/useSocket', () => ({ useSocket: () => socket }));
vi.mock('../../hooks/useSocketSubscription', () => ({ useSocketSubscription: vi.fn() }));
vi.mock('../../hooks/useMounted', () => ({ default: () => ({ current: true }) }));
vi.mock('../../services/apiAgents.js', async (importOriginal) => {
  const api = await importOriginal();
  return Object.fromEntries(Object.keys(api).map(name => [name, vi.fn(async () => ({}))]));
});
const assignable = vi.hoisted(() => ({ instances: [{ instanceId: 'self', isSelf: true }], error: null }));
vi.mock('../../hooks/useAssignableInstances', () => ({ default: () => assignable }));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: vi.fn(async () => ({})) }));
vi.mock('../../services/apiApps.js', () => ({ getApps: vi.fn(async () => ({})) }));
vi.mock('../../services/apiPermissionRequests.js', () => ({ getPermissionRequests: vi.fn(async () => ({ requests: [] })) }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import useCosPageData from './useCosPageData';
import { getApps } from '../../services/apiApps.js';
import { getProviders } from '../../services/apiProviders.js';
import { getPermissionRequests } from '../../services/apiPermissionRequests.js';
import { getCosActionableInsights, getCosHealth, getCosLearningSummary, getCosStatus, getCosTasks, getCosAgents } from '../../services/apiAgents.js';

describe('useCosPageData agent output buffers', () => {
  beforeEach(() => socket.reset());
  afterEach(() => vi.useRealTimers());

  it('evicts the output buffer when completion contains id without agentId', async () => {
    const { result } = renderHook(() => useCosPageData({ activeTab: 'agents', selectedTask: null }));
    expect(result.current).not.toHaveProperty('liveOutputs');
    expect(result.current).not.toHaveProperty('eventLogs');
    act(() => socket.receive('cos:agent:spawned', { id: 'agent-1' }));
    await waitFor(() => expect(result.current.liveStore.getAgentOutput('agent-1')).toEqual([]));

    vi.useFakeTimers();
    act(() => socket.receive('cos:agent:output', { agentId: 'agent-1', line: 'working' }));
    act(() => vi.advanceTimersByTime(100));
    expect(result.current.liveStore.getAgentOutput('agent-1')).toHaveLength(1);

    await act(async () => {
      socket.receive('cos:agent:output', { agentId: 'agent-1', line: 'finishing' });
      socket.receive('cos:agent:output', { agentId: 'agent-2', line: 'still running' });
      socket.receive('cos:agent:completed', { id: 'agent-1', result: { success: true } });
      vi.advanceTimersByTime(100);
    });
    expect(result.current.liveStore.hasAgentBuffer('agent-1')).toBe(false);
    expect(result.current.liveStore.getAgentOutput('agent-1')).toBeUndefined();
    expect(result.current.liveStore.getAgentOutput('agent-2').map(entry => entry.line)).toEqual(['still running']);
  });

  it('publishes a burst across agents in one update without re-rendering useCosPageData, preserving order and the retention limit', async () => {
    let hookRenders = 0;
    const { result } = renderHook(() => {
      hookRenders += 1;
      return useCosPageData({ activeTab: 'agents', selectedTask: null });
    });
    await act(async () => {});
    const rendersBeforeBurst = hookRenders;

    const snapshots = [result.current.liveStore.getAgentOutput('agent-1')];
    const unsubscribe = result.current.liveStore.subscribeAgentOutput('agent-1', () => {
      snapshots.push(result.current.liveStore.getAgentOutput('agent-1'));
    });

    vi.useFakeTimers();
    const lines = Array.from({ length: 300 }, (_, index) => `line ${index}`);
    const send = (agentId, line) => act(() => socket.receive('cos:agent:output', { agentId, line }));

    for (const line of lines) send('agent-1', line);
    send('agent-2', 'other agent');
    act(() => vi.advanceTimersByTime(99));
    expect(snapshots).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(snapshots).toHaveLength(2);
    expect(result.current.liveStore.getAgentOutput('agent-1').map(entry => entry.line)).toEqual(lines);
    expect(result.current.liveStore.getAgentOutput('agent-2').map(entry => entry.line)).toEqual(['other agent']);

    for (const line of lines) send('agent-1', line);
    act(() => vi.advanceTimersByTime(100));
    expect(snapshots).toHaveLength(3);
    expect(result.current.liveStore.getAgentOutput('agent-1').map(entry => entry.line)).toEqual([...lines.slice(100), ...lines]);
    expect(hookRenders).toBe(rendersBeforeBurst);
    unsubscribe();
  });

  it('cancels the pending flush when the subscription unmounts', async () => {
    const { unmount } = renderHook(() => useCosPageData({ activeTab: 'agents', selectedTask: null }));
    await act(async () => {});
    vi.useFakeTimers();

    act(() => socket.receive('cos:agent:output', { agentId: 'agent-1', line: 'queued' }));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('re-reads cached-health insights when the visible Chief of Staff queue receives new findings', async () => {
  socket.reset();
  getCosActionableInsights.mockResolvedValueOnce({ insights: [] });
  const { result, unmount } = renderHook(() => useCosPageData({ activeTab: 'tasks', selectedTask: null }));
  await waitFor(() => expect(result.current.insights).toEqual([]));

  const insights = [{ type: 'leftover-branches', count: 1 }];
  getCosActionableInsights.mockResolvedValueOnce({ insights });
  act(() => socket.receive('cos:insights:changed', {}));
  await waitFor(() => expect(result.current.insights).toEqual(insights));
  expect(getCosActionableInsights).toHaveBeenLastCalledWith({ cachedHealth: true, silent: true, signal: expect.any(AbortSignal) });
  unmount();
});

it('exposes a failed status read for the inline notice without requesting a toast', async () => {
  socket.reset();
  getCosStatus.mockRejectedValueOnce(new Error('Status unavailable'));
  const { result } = renderHook(() => useCosPageData({ activeTab: 'agents', selectedTask: null }));
  await waitFor(() => expect(result.current.statusReadFailed).toBe(true));
  expect(getCosStatus).toHaveBeenLastCalledWith({ silent: true });
});

it('exposes a failed app picker read without requesting a toast', async () => {
  socket.reset();
  getApps.mockRejectedValueOnce(new Error('Apps unavailable'));
  const { result } = renderHook(() => useCosPageData({ activeTab: 'memory', selectedTask: null }));
  await waitFor(() => expect(result.current.appsStatus).toBe('error'));
  expect(getApps).toHaveBeenLastCalledWith({ silent: true, view: 'picker', includeGit: true });
});

it('keeps the apps reference stable across refreshes when picker projection fields do not change', async () => {
  socket.reset();
  const pickerPayload = () => ([
    { id: 'app-1', name: 'Alpha', archived: false, repoPath: '/example/alpha', isGitRepo: true, jira: { enabled: false } },
    { id: 'portos-autofixer', name: 'Autofixer', archived: false, repoPath: '/example/autofixer', isGitRepo: true },
  ]);
  getApps
    .mockResolvedValueOnce(pickerPayload())
    .mockResolvedValueOnce(pickerPayload());

  const { result } = renderHook(() => useCosPageData({ activeTab: 'tasks', selectedTask: null }));
  await waitFor(() => expect(result.current.appsStatus).toBe('ready'));
  const initialApps = result.current.apps;
  expect(initialApps).toHaveLength(1);
  expect(getApps).toHaveBeenLastCalledWith({ silent: true, view: 'picker', includeGit: true });

  await act(async () => {
    socket.receive('apps:changed', {});
  });
  await waitFor(() => expect(getApps).toHaveBeenCalledTimes(2));
  expect(result.current.apps).toBe(initialApps);
});

it('shares one permission request fetch across Dashboard, Tasks, and Agents and updates on socket events', async () => {
  socket.reset();
  getPermissionRequests.mockClear();
  const initialRequest = {
    id: 'perm-1',
    agentId: 'agent-1',
    taskId: 'task-1',
    toolName: 'Bash',
    live: true,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  getPermissionRequests.mockResolvedValueOnce({ requests: [initialRequest] });

  const { result, rerender, unmount } = renderHook(
    ({ activeTab }) => useCosPageData({ activeTab, selectedTask: null }),
    { initialProps: { activeTab: 'dashboard' } },
  );

  await waitFor(() => expect(result.current.livePermissionRequests).toHaveLength(1));
  expect(result.current.pendingPermissionByAgent['agent-1']).toEqual(initialRequest);
  expect(getPermissionRequests).toHaveBeenCalledTimes(1);

  // Switching between Dashboard, Tasks, and Agents must not trigger duplicate fetches.
  rerender({ activeTab: 'tasks' });
  rerender({ activeTab: 'agents' });
  await act(async () => {});
  expect(getPermissionRequests).toHaveBeenCalledTimes(1);

  // Socket invalidation refreshes the shared permission request list.
  getPermissionRequests.mockResolvedValueOnce({ requests: [] });
  act(() => socket.receive('cos:permission-requests:changed', { taskId: 'task-1' }));
  await waitFor(() => expect(result.current.livePermissionRequests).toHaveLength(0));
  expect(result.current.pendingPermissionByAgent).toEqual({});
  expect(getPermissionRequests).toHaveBeenCalledTimes(2);
  unmount();
});

describe('useCosPageData header pending count', () => {
  beforeEach(() => socket.reset());

  it('counts the Tasks tab Pending section: waiting tasks yes, challenged, blocked and running no', async () => {
    const task = (id, status, extra = {}) => ({ id, description: id, status, metadata: {}, ...extra });
    getCosAgents.mockResolvedValue([]);
    getCosTasks.mockResolvedValue({
      user: { tasks: [task('queued', 'pending'), task('idle', 'in_progress'), task('disputed', 'challenged'), task('parked', 'blocked')] },
      cos: { tasks: [task('sys-queued', 'pending'), task('sys-running', 'in_progress', { preflightActive: true })] },
    });
    const { result } = renderHook(() => useCosPageData({ activeTab: 'tasks', selectedTask: null }));
    await waitFor(() => expect(result.current.tasks.user).toBeTruthy());
    await waitFor(() => expect(result.current.agentsLoaded).toBe(true));
    expect(result.current.pendingTaskCount).toBe(3);
  });

  it('adds a new task to the server-settled groups without returning a mid-spawn task to pending', async () => {
    const task = (id, status) => ({ id, description: id, status, metadata: {} });
    const spawning = task('spawning', 'pending');
    getCosAgents.mockResolvedValue([]);
    getCosTasks.mockResolvedValue({
      user: { tasks: [spawning], grouped: { pending: [], in_progress: [spawning], challenged: [], blocked: [], completed: [] } },
      cos: { tasks: [] },
    });
    const { result } = renderHook(() => useCosPageData({ activeTab: 'tasks', selectedTask: null }));
    await waitFor(() => expect(result.current.tasks.user).toBeTruthy());
    act(() => result.current.handleUserTaskAdded(task('fresh', 'pending')));
    expect(result.current.tasks.user.grouped.pending.map(t => t.id)).toEqual(['fresh']);
    expect(result.current.tasks.user.grouped.in_progress.map(t => t.id)).toEqual(['spawning']);
  });
});

describe('useCosPageData decoupled actionable insights', () => {
  beforeEach(() => socket.reset());
  afterEach(() => vi.useRealTimers());

  it('commits actionable insights immediately without waiting for health, providers, apps, or learning reads', async () => {
    const never = () => new Promise(() => {});
    getCosHealth.mockImplementationOnce(never);
    getProviders.mockImplementationOnce(never);
    getApps.mockImplementationOnce(never);
    getCosLearningSummary.mockImplementationOnce(never);
    getCosActionableInsights.mockResolvedValueOnce({ insights: [] });

    const { result, unmount } = renderHook(() => useCosPageData({ activeTab: 'dashboard', selectedTask: null }));
    await waitFor(() => expect(result.current.insights).toEqual([]));
    expect(result.current.insightsFailed).toBe(false);
    unmount();
  });

  it('marks insightsFailed after 1.8s when slow without discarding a delayed successful response', async () => {
    vi.useFakeTimers();
    let resolveInsights;
    let receivedSignal;
    getCosActionableInsights.mockImplementationOnce(({ signal }) => {
      receivedSignal = signal;
      return new Promise((resolve) => { resolveInsights = resolve; });
    });

    const { result, unmount } = renderHook(() => useCosPageData({ activeTab: 'dashboard', selectedTask: null }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal.aborted).toBe(false);
    expect(result.current.insights).toBeNull();
    expect(result.current.insightsFailed).toBe(true);

    const delayed = [{ type: 'learning', priority: 'medium', title: 'Delayed insight' }];
    await act(async () => {
      resolveInsights({ insights: delayed });
    });
    expect(result.current.insights).toEqual(delayed);
    expect(result.current.insightsFailed).toBe(false);
    unmount();
  });

  it('aborts the prior insights request on a superseding retry and ignores its late reply', async () => {
    vi.useFakeTimers();
    let resolveFirst;
    let firstSignal;
    let resolveSecond;
    let secondSignal;
    getCosActionableInsights
      .mockImplementationOnce(({ signal }) => {
        firstSignal = signal;
        return new Promise((resolve) => { resolveFirst = resolve; });
      })
      .mockImplementationOnce(({ signal }) => {
        secondSignal = signal;
        return new Promise((resolve) => { resolveSecond = resolve; });
      });

    const { result, unmount } = renderHook(() => useCosPageData({ activeTab: 'dashboard', selectedTask: null }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    expect(firstSignal.aborted).toBe(false);
    expect(result.current.insightsFailed).toBe(true);

    await act(async () => {
      result.current.fetchQueue();
    });
    expect(firstSignal.aborted).toBe(true);
    expect(secondSignal).toBeInstanceOf(AbortSignal);
    expect(secondSignal.aborted).toBe(false);
    expect(result.current.insightsFailed).toBe(false);

    // Late resolution from the superseded first request must be ignored.
    await act(async () => {
      resolveFirst({ insights: [{ type: 'stale', title: 'Stale insight' }] });
    });
    expect(result.current.insights).toBeNull();

    const fresh = [{ type: 'approval', priority: 'high', title: 'Fresh insight' }];
    await act(async () => {
      resolveSecond({ insights: fresh });
    });
    expect(result.current.insights).toEqual(fresh);
    expect(result.current.insightsFailed).toBe(false);
    unmount();
  });
});
