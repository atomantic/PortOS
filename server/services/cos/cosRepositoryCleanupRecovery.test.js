import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { storedForm } from '../../lib/cos/cosTaskRows.js';

// Existing repository-cleanup recoveries (#12251) survive an upgrade. They hold no handoff
// authority: the pending-merge coordinator takes registered runs only.
vi.mock('../../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: work => work() }));
const f = vi.hoisted(() => ({ state: null, disk: null, tasks: {}, archive: {} }));
vi.mock('./cos.js', () => ({}));
vi.mock('./cosState.js', () => ({
  AGENTS_DIR: '/synthetic/agents',
  withStateLock: createFileWriteQueue(),
  loadState: async () => f.state,
  saveState: async state => { f.state = state; f.disk = structuredClone(state); },
  readMergeAdmissionStateForSafetyCheck: async () => ({ trusted: true, ...structuredClone(f.disk) }),
}));
vi.mock('../../lib/fileUtils.js', async () => ({
  ...await vi.importActual('../../lib/fileUtils.js'),
  atomicWrite: async (path, value) => { f.archive[path] = JSON.stringify(value); },
  tryReadFile: async path => f.archive[path] ?? null,
}));
vi.mock('./cosAgentIndex.js', async () => ({
  ...await vi.importActual('./cosAgentIndex.js'),
  loadAgentIndex: async () => new Map([['parent-1', '2026-01-01']]),
}));
vi.mock('./cosClaimOwnership.js', () => ({ readClaimOwnershipAgents: async () => Object.values(f.state.agents) }));
vi.mock('./cosEvents.js', () => ({ cosEvents: { emit: vi.fn() }, emitLog: vi.fn() }));
vi.mock('./cosTaskStore.js', () => ({
  getAllTasks: vi.fn(async () => ({ user: { tasks: [] }, cos: { tasks: [] } })),
  getTaskById: async id => f.tasks[id] ?? null,
}));
vi.mock('../apps.js', () => ({ getAppById: async () => ({ id: 'example-app', name: 'Example App' }) }));
vi.mock('../../lib/gitRemote.js', () => ({ getOriginInfo: async path => ({ host: 'github.com', fullName: path === '/repos/other' ? 'example/other' : 'example/repo' }) }));

const BRANCH = 'cos/task-parent/parent-1';
const PR_URL = 'https://github.com/example/repo/pull/7';

import { buildTaskMetadata } from './cosTaskIntake.js';
import { buildAgentRegistration } from '../../lib/agent/agentRegistrationRecord.js';
import { recordCleanupOutcome, registerAgent } from './cosAgentLifecycle.js';
import { resolveMergeHandoffOwner } from '../mergeHandoffOwner.js';

const persist = () => { f.disk = structuredClone(f.state); };
const parentTask = { id: 'task-parent', description: 'Fix the example', metadata: { app: 'example-app', openPR: true, prCompletion: 'merge-on-green' } };

// Queue entries are stored like real ones, so scalars arrive as strings.
const queue = (id, taskData) => {
  const task = storedForm({ id, status: 'in_progress', priority: 'HIGH',
    description: taskData.description, metadata: buildTaskMetadata(taskData, 'user') }, 'user');
  f.tasks[id] = { ...task, taskType: 'user' };
  return f.tasks[id];
};
const register = (agentId, task) => registerAgent(agentId, task.id, buildAgentRegistration({ task, provider: { id: 'test' },
  modelSelection: {}, sourceWorkspace: '/repos/source', workspacePath: '/repos/source' }));

const legacyRecoveryPayload = (branch = BRANCH, url = PR_URL) => ({
  description: `Finish delivery for ${branch}`,
  context: `Land the parent PR ${url || '(unverified)'}`,
  app: 'example-app',
  isRecovery: true,
  useWorktree: false,
  metadata: { recoveryOrigin: { parentAgentId: 'parent-1', parentTaskId: parentTask.id,
    subsystem: 'repository-cleanup', attempt: 1, observation: 'a'.repeat(64), noProgress: false },
  ...(url ? { recoveryMergeTarget: { url, branch } } : {}) },
});

// Model a recovery already filed before upgrade. Keep the real TASKS.md
// intake round-trip and registration.
async function resumeLegacyRecovery({ id = 'task-recovery-1', branch = BRANCH, url = PR_URL } = {}) {
  const task = queue(id, legacyRecoveryPayload(branch, url));
  await register('recovery-1', task);
  return task;
}

beforeEach(() => {
  f.tasks = {}; f.archive = {};
  f.state = { agents: { 'parent-1': { id: 'parent-1', taskId: 'task-parent', status: 'completed', startedAt: '2026-01-01T00:00:00Z',
    completedAt: '2026-01-01T01:00:00Z', metadata: { isWorktree: true, sourceWorkspace: '/repos/source', worktreeBranch: BRANCH,
      workspacePath: '/repos/source/data/cos/worktrees/parent-1', prOpenedBy: 'agent-slashdo' } } }, stats: { agentsSpawned: 0 } };
  f.archive[join('/synthetic/agents', '2026-01-01', 'parent-1', 'metadata.json')] = JSON.stringify(f.state.agents['parent-1']);
  persist();
});

describe('repository-cleanup recovery', () => {
  it('resumes a persisted recovery with no parent checkout, through intake and registration', async () => {
    await resumeLegacyRecovery();
    expect(f.tasks['task-recovery-1'].metadata.recoveryMergeTarget).toEqual({ url: PR_URL, branch: BRANCH });
    expect(f.state.agents['recovery-1'].metadata.recoveryMergeTarget).toEqual({ url: PR_URL, branch: BRANCH });
    expect(f.state.agents['recovery-1'].metadata.recoveryOrigin).toEqual(legacyRecoveryPayload().metadata.recoveryOrigin);
    expect(f.state.agents['recovery-1'].metadata.claimPicksOwnBranch).toBeUndefined();
    // Not a registered handoff participant: it lands its PR through the forge.
    expect(await resolveMergeHandoffOwner('recovery-1')).toEqual({ refused: 'handoff-owner-unverified' });
  });

  it('does not synthesize a date bucket while a failed archive move still owns the flat directory', async () => {
    f.archive = {};
    await recordCleanupOutcome('parent-1', { status: 'blocked', branch: BRANCH });
    expect(f.archive).toEqual({});
    expect(f.disk.agents['parent-1'].metadata.cleanupOutcome).toMatchObject({ status: 'blocked', branch: BRANCH });
  });
});
