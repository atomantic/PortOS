import { beforeEach, describe, expect, it, vi } from 'vitest';

const getTaskById = vi.hoisted(() => vi.fn());
const updateAgent = vi.hoisted(() => vi.fn());
vi.mock('../cos/cosTaskStore.js', () => ({ getTaskById }));
vi.mock('../cos/cosAgentLifecycle.js', () => ({ updateAgent }));

import { bindCompletionTaskDispatch, prepareCompletionTaskHandoff } from './agentCompletionTaskHandoff.js';

const agent = { id: 'agent-a', taskId: 'task-a', status: 'running', startedAt: 'start-a',
  metadata: { completionTaskDispatch: { taskId: 'task-a', taskType: 'user', expected: [
    ['claimedBy', 'instance-a'], ['claimedAt', 'claim-a'], ['lastSpawnedAt', 'spawn-a'], ['totalSpawnCount', 2],
  ] } } };
const task = () => ({ id: 'task-a', taskType: 'user', status: 'in_progress', metadata: {
  claimedBy: 'instance-a', claimedAt: 'claim-a', lastSpawnedAt: 'spawn-a', totalSpawnCount: '2',
} });

beforeEach(() => {
  vi.clearAllMocks();
  getTaskById.mockResolvedValue(task());
  updateAgent.mockResolvedValue({ status: 'running' });
});

describe('completion dispatch handoff preparation', () => {
  it('binds only tasks with all required dispatch fields', async () => {
    for (const metadata of [{ claimedBy: 'instance-a', totalSpawnCount: 2 }, { lastSpawnedAt: 'stamp', totalSpawnCount: 2 }, { lastSpawnedAt: 'stamp', claimedBy: 'instance-a' }]) {
      expect(await bindCompletionTaskDispatch('agent-a', { id: 'task-a', status: 'in_progress', metadata })).toBe(false);
    }
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it('refuses a non-running agent and a task whose dispatch fields drifted', async () => {
    expect(await prepareCompletionTaskHandoff({ ...agent, status: 'completed' })).toBe(false);
    getTaskById.mockResolvedValue({ ...task(), metadata: { ...task().metadata, claimedBy: 'other' } });
    expect(await prepareCompletionTaskHandoff(agent)).toBe(false);
    expect(updateAgent).not.toHaveBeenCalled();
  });
});
