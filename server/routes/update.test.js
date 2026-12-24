vi.mock('../services/activeProcessing.js', () => { const activity = vi.fn(async () => ({
  jobs: [], agents: { trusted: true, active: (await filterLiveAgentIds(getActiveAgentIds())).length + mockSpawningTasks.size, queued: 0 },
  mind: { trusted: true, thinking: false, queued: 0 }, llm: { trusted: true, active: 0 },
  extras: { imageTo3d: [] }, appOperations: [], renders: [], backup: { inProgress: false },
})); return { getSystemActivity: activity, getObservedUpdateActivity: activity }; });
import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, errorEvents, ServerError } from '../lib/errorHandler.js';

// Mock the services the execute route depends on. Completion is fire-and-
// forget in the route (not awaited), so a resolved stub is enough.
vi.mock('../services/updateChecker.js', () => ({
  getUpdateStatus: vi.fn(),
  getAutoUpdateRuntime: vi.fn(),
  checkForUpdate: vi.fn(),
  ignoreVersion: vi.fn(),
  clearIgnored: vi.fn(),
  clearStaleUpdateInProgress: vi.fn().mockResolvedValue(false),
  getRemoteInfo: vi.fn(),
  syncFork: vi.fn(),
  setUpdateInProgress: vi.fn().mockResolvedValue(true)
}));
vi.mock('../services/updateExecutor.js', () => ({
  launchUpdate: vi.fn().mockResolvedValue({ started: true, completion: Promise.resolve({ success: true, version: '1.26.0' }) })
}));
// getActiveAgentIds reads live-process maps and spawningTasks holds in-flight
// spawns; mock both so tests control the "are CoS agents running?" signal
// without spawning real processes. spawningTasks is a real Set the tests mutate
// (hoisted so the mock factory, which is hoisted above imports, can reference it).
const { mockSpawningTasks } = vi.hoisted(() => ({ mockSpawningTasks: new Set() }));
vi.mock('../services/agent/agentState.js', () => ({
  getActiveAgentIds: vi.fn().mockReturnValue([]),
  spawningTasks: mockSpawningTasks
}));
// The map ids are filtered through PortOS's durable records before they count.
// Default the filter to "every tracked id has a live record" so the existing
// cases keep asserting the counting arithmetic; the stale-entry case overrides it.
vi.mock('../services/cos/cosAgentLifecycle.js', () => ({
  filterLiveAgentIds: vi.fn(async (ids) => ids)
}));
const { mockCosState } = vi.hoisted(() => ({
  mockCosState: {
    persistentMind: { queuedMessages: [], activeTurn: null },
  },
}));
vi.mock('../services/cos/cosState.js', () => ({
  readPersistentMindStateForSafetyCheck: vi.fn(async () => ({
    trusted: true,
    persistentMind: mockCosState.persistentMind,
  })),
  withStateLock: vi.fn(async (fn) => fn()),
}));

vi.mock('../services/nodeRuntime.js', () => ({
  getNodeRuntimeStatus: vi.fn(),
  repairPm2BootPrivacy: vi.fn(),
  repairStartup: vi.fn(),
  startNodeUpdate: vi.fn(),
  startPm2Update: vi.fn(),
}));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(), settingsEvents: { on: vi.fn() } }));
vi.mock('../services/updateRepoReadiness.js', () => ({ checkUpdateRepoReadiness: vi.fn() }));
vi.mock('../services/runtimeUpdateReview.js', () => ({ getBrowserUpdateSnapshot: vi.fn() }));
vi.mock('../services/blenderInstaller.js', () => ({ startBlenderInstall: vi.fn() }));
vi.mock('../services/homebrewUpgrades.js', () => ({
  startHomebrewJob: vi.fn(),
  setHomebrewHold: vi.fn(),
  setHomebrewIgnored: vi.fn(),
}));
vi.mock('../services/software/softwareAutoMaintenance.js', () => ({
  getSoftwareAutoMaintenanceStatus: vi.fn(),
}));

import * as updateChecker from '../services/updateChecker.js';
import { launchUpdate } from '../services/updateExecutor.js';
import { getActiveAgentIds } from '../services/agent/agentState.js';
import { readPersistentMindStateForSafetyCheck } from '../services/cos/cosState.js';
import { filterLiveAgentIds } from '../services/cos/cosAgentLifecycle.js';
import { getSystemActivity } from '../services/activeProcessing.js';
import { getSettings } from '../services/settings.js';
import { checkUpdateRepoReadiness } from '../services/updateRepoReadiness.js';
import { repairPm2BootPrivacy, repairStartup, startNodeUpdate, startPm2Update } from '../services/nodeRuntime.js';
import { runtimeUpdateEvents } from '../services/runtimeUpdateEvents.js';
import { getBrowserUpdateSnapshot } from '../services/runtimeUpdateReview.js';
import { startBlenderInstall } from '../services/blenderInstaller.js';
import { startHomebrewJob, setHomebrewHold, setHomebrewIgnored } from '../services/homebrewUpgrades.js';
import { getSoftwareAutoMaintenanceStatus } from '../services/software/softwareAutoMaintenance.js';
import updateRoutes from './update.js';

// The execute route streams all progress over `req.app.get('io')`; without one
// attached, every socket emission in the route is a silent no-op and untestable.
const mockIo = recordingOperatorIo();

// Attaching `io` also routes every error response through `errorEvents`, and a
// Node EventEmitter THROWS the payload when 'error' is emitted with no listener
// — which would break the error envelope for every non-200 case here. The real
// server always has a subscriber; this no-op stands in for it.
const noopErrorListener = () => {};
beforeAll(() => { errorEvents.on('error', noopErrorListener); });
afterAll(() => { errorEvents.off('error', noopErrorListener); });

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.set('io', mockIo);
  app.use('/api/update', updateRoutes);
  app.use(errorMiddleware);
  return app;
};

// A baseline in-sync, non-fork status with a cached release.
const baseStatus = (overrides = {}) => ({
  currentVersion: '1.26.0',
  latestRelease: { tag: 'v1.27.0', version: '1.27.0' },
  remoteInfo: { isFork: false, hasOrigin: true, fullName: 'atomantic/PortOS' },
  upstream: { fullName: 'atomantic/PortOS' },
  forkSyncFresh: false,
  installState: { outOfSync: false },
  ...overrides
});

describe('POST /api/update/execute — reconcile gating (issue #1779)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateChecker.setUpdateInProgress.mockResolvedValue(true);
    launchUpdate.mockResolvedValue({ started: true, completion: Promise.resolve({ success: true, version: '1.26.0' }) });
    getActiveAgentIds.mockReturnValue([]);
    vi.mocked(filterLiveAgentIds).mockImplementation(async (ids) => ids);
    mockCosState.persistentMind = { queuedMessages: [], activeTurn: null };
    readPersistentMindStateForSafetyCheck.mockImplementation(async () => ({
      trusted: true,
      persistentMind: mockCosState.persistentMind,
    }));
  });

  it('rejects reconcile when the install is already in sync (even with a cached release)', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus({ installState: { outOfSync: false } }));
    const res = await request(makeApp()).post('/api/update/execute').send({ reconcile: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ALREADY_IN_SYNC');
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  it('rejects reconcile when install state could not be determined (null)', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus({ installState: null }));
    const res = await request(makeApp()).post('/api/update/execute').send({ reconcile: true });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('INSTALL_STATE_UNAVAILABLE');
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  it('runs the reconcile when out of sync, targeting the current version and forcing clean of stale workspaces', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus({
      installState: {
        outOfSync: true,
        staleDeps: { stale: true, workspaces: [
          { name: 'root', stale: true },
          { name: 'client', stale: false },
          { name: 'server', stale: true }
        ] }
      }
    }));
    const res = await request(makeApp()).post('/api/update/execute').send({ reconcile: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ started: true, tag: 'v1.26.0' });
    // Only the stale workspaces, with 'root' mapped to update.sh's '.' token.
    expect(launchUpdate).toHaveBeenCalledWith('v1.26.0', expect.any(Function), expect.objectContaining({ forceCleanWorkspaces: ['.', 'server'] }));
  });

  it('reconcile with no stale deps (build/migration staleness) forces no clean', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus({
      installState: { outOfSync: true, staleDeps: { stale: false, workspaces: [] }, staleBuild: true }
    }));
    const res = await request(makeApp()).post('/api/update/execute').send({ reconcile: true });
    expect(res.status).toBe(200);
    expect(launchUpdate).toHaveBeenCalledWith('v1.26.0', expect.any(Function), expect.objectContaining({ forceCleanWorkspaces: [] }));
    // Only a release update is pinned; a reconcile keeps following origin/main.
    expect(launchUpdate.mock.calls[0][2]).not.toHaveProperty('releaseTag');
  });

  it('reconcile runs even with NO cached release (out of sync)', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(
      baseStatus({ latestRelease: null, installState: { outOfSync: true } })
    );
    const res = await request(makeApp()).post('/api/update/execute').send({ reconcile: true });
    expect(res.status).toBe(200);
    expect(res.body.tag).toBe('v1.26.0');
  });

  it('still applies the fork gate to a reconcile (unsynced fork → 412)', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus({
      installState: { outOfSync: true },
      remoteInfo: { isFork: true, hasOrigin: true, fullName: 'alice/PortOS' },
      forkSyncFresh: false
    }));
    const res = await request(makeApp()).post('/api/update/execute').send({ reconcile: true });
    expect(res.status).toBe(412);
    expect(res.body.code).toBe('FORK_SYNC_REQUIRED');
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  it('a non-reconcile update still requires a cached release tag', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus({ latestRelease: null }));
    const res = await request(makeApp()).post('/api/update/execute').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NO_RELEASE');
  });

  it('a normal update uses the cached release tag and forces no clean', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus());
    const res = await request(makeApp()).post('/api/update/execute').send({});
    expect(res.status).toBe(200);
    expect(res.body.tag).toBe('v1.27.0');
    expect(launchUpdate).toHaveBeenCalledWith('v1.27.0', expect.any(Function), expect.objectContaining({ forceCleanWorkspaces: undefined, releaseTag: 'v1.27.0' }));
  });
});

describe('POST /api/update/execute — active CoS agent gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpawningTasks.clear();
    updateChecker.setUpdateInProgress.mockResolvedValue(true);
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus());
    launchUpdate.mockResolvedValue({ started: true, completion: Promise.resolve({ success: true, version: '1.26.0' }) });
    getActiveAgentIds.mockReturnValue([]);
    vi.mocked(filterLiveAgentIds).mockImplementation(async (ids) => ids);
    mockCosState.persistentMind = { queuedMessages: [], activeTurn: null };
    readPersistentMindStateForSafetyCheck.mockImplementation(async () => ({
      trusted: true,
      persistentMind: mockCosState.persistentMind,
    }));
  });

  it('requires explicit manual continuation for active agents and in-flight spawns', async () => {
    getActiveAgentIds.mockReturnValue(['agent-1']);
    mockSpawningTasks.add('task-42');
    const res = await request(makeApp()).post('/api/update/execute').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('UPDATE_INTERRUPTION_REQUIRED');
    const continued = await request(makeApp()).post('/api/update/execute').send({ acknowledgeInterruption: true });
    expect(continued.status).toBe(200);
    expect(launchUpdate).toHaveBeenCalled();
    expect(updateChecker.setUpdateInProgress).not.toHaveBeenCalled();
  });

  it('proceeds normally when no agents are running', async () => {
    getActiveAgentIds.mockReturnValue([]);
    const res = await request(makeApp()).post('/api/update/execute').send({});
    expect(res.status).toBe(200);
    expect(launchUpdate).toHaveBeenCalled();
  });

  it('rejects before locking when queued image work cannot survive an older reader', async () => {
    mockCosState.persistentMind = {
      queuedMessages: [{ id: 'message-example', images: [{ attachmentId: 'attachment-example' }] }],
      activeTurn: null,
    };

    const res = await request(makeApp()).post('/api/update/execute').send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PERSISTENT_MIND_IMAGES_IN_FLIGHT');
    expect(res.body.error).toMatch(/Drain the image-bearing work, or create a backup/);
    expect(updateChecker.setUpdateInProgress).not.toHaveBeenCalled();
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  it('fails closed when persisted Persistent Mind state is untrusted', async () => {
    readPersistentMindStateForSafetyCheck.mockResolvedValue({ trusted: false, persistentMind: null });

    const res = await request(makeApp()).post('/api/update/execute').send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PERSISTENT_MIND_STATE_UNTRUSTED');
    expect(updateChecker.setUpdateInProgress).not.toHaveBeenCalled();
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  it('allows an explicit backup acknowledgement when queued image work cannot drain', async () => {
    mockCosState.persistentMind = {
      queuedMessages: [{ id: 'message-example', images: [{ attachmentId: 'attachment-example' }] }],
      activeTurn: null,
    };

    const res = await request(makeApp()).post('/api/update/execute').send({
      acknowledgePersistentMindImageBackup: true,
    });

    expect(res.status).toBe(200);
    expect(launchUpdate).toHaveBeenCalled();
  });

  // The phantom that pinned the Update page: the CoS Runner kept advertising
  // TUIs it had failed to kill, `syncRunnerAgents` adopted them, and the count
  // blocked the restart — the only thing that would have cleared them.
  it('lets the update run when every tracked id is an already-finalized ghost', async () => {
    getActiveAgentIds.mockReturnValue(['agent-ghost-1', 'agent-ghost-2']);
    vi.mocked(filterLiveAgentIds).mockResolvedValue([]);

    const res = await request(makeApp()).post('/api/update/execute').send({});

    expect(res.status).toBe(200);
    expect(launchUpdate).toHaveBeenCalled();
  });
});

describe('POST /api/update/execute — lock handling and socket progress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpawningTasks.clear();
    updateChecker.setUpdateInProgress.mockResolvedValue(true);
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus());
    launchUpdate.mockResolvedValue({ started: true, completion: Promise.resolve({ success: true, version: '1.27.0' }) });
    getActiveAgentIds.mockReturnValue([]);
    vi.mocked(filterLiveAgentIds).mockImplementation(async (ids) => ids);
    mockCosState.persistentMind = { queuedMessages: [], activeTurn: null };
    readPersistentMindStateForSafetyCheck.mockImplementation(async () => ({
      trusted: true,
      persistentMind: mockCosState.persistentMind,
    }));
  });

  it('reports the detached supervisor refusal without releasing another update', async () => {
    launchUpdate.mockResolvedValue({ started: false, result: { errorMessage: 'Update already running' } });
    const res = await request(makeApp()).post('/api/update/execute').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('UPDATE_LAUNCH_FAILED');
    expect(updateChecker.setUpdateInProgress).not.toHaveBeenCalled();
  });

  // The tag is handed to update.sh; anything that isn't a plain semver release
  // is an option/argument-injection vector and must never reach the lock.
  it('400s INVALID_TAG for a non-semver release tag, without acquiring the lock', async () => {
    updateChecker.getUpdateStatus.mockResolvedValue(
      baseStatus({ latestRelease: { tag: 'v1.27.0; rm -rf /', version: '1.27.0' } })
    );
    const res = await request(makeApp()).post('/api/update/execute').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_TAG');
    expect(updateChecker.setUpdateInProgress).not.toHaveBeenCalled();
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  // Regression for issue #6036: launchUpdate rejecting (e.g. spawnDetached
  // throwing before any child listener is attached) skips recordUpdateResult,
  // so the launcher is the only place left that can release the lock. Leaving
  // it set wedges every later update at 409 and blocks all CoS agent spawns.
  it('reports a rejected launch without changing the admission owner', async () => {
    launchUpdate.mockRejectedValue(new Error('spawn EACCES'));
    const res = await request(makeApp()).post('/api/update/execute').send({});
    // NOT 200: the rejection happens during the LAUNCH, before any script is
    // running, so the caller is told the update never started rather than being
    // handed `started: true` for a restart that is not coming.
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.started).toBeUndefined();
    expect(updateChecker.setUpdateInProgress).not.toHaveBeenCalled();
    expect(mockIo.emit).toHaveBeenCalledWith('portos:update:error', {
      message: 'spawn EACCES',
      step: 'unknown',
    });
  });

  // The response is already sent by then, so the socket is the client's only
  // channel for the outcome and the version it should now expect.
  it('emits portos:update:complete with the version the script actually landed on', async () => {
    launchUpdate.mockResolvedValue({ started: true, completion: Promise.resolve({ success: true, version: '1.28.3' }) });
    await request(makeApp()).post('/api/update/execute').send({});
    await vi.waitFor(() => {
      expect(mockIo.emit).toHaveBeenCalledWith('portos:update:complete', {
        success: true,
        newVersion: '1.28.3',
        versionKnown: true,
      });
    });
  });

  // No marker version: fall back to the triggering tag, but flag it as a guess
  // so the UI doesn't present it as the confirmed installed version.
  it('falls back to the triggering tag with versionKnown=false when no version is resolved', async () => {
    launchUpdate.mockResolvedValue({ started: true, completion: Promise.resolve({ success: true }) });
    await request(makeApp()).post('/api/update/execute').send({});
    await vi.waitFor(() => {
      expect(mockIo.emit).toHaveBeenCalledWith('portos:update:complete', {
        success: true,
        newVersion: '1.27.0',
        versionKnown: false,
      });
    });
  });

  // A resolved failure is a different code path from a rejection and must still
  // surface the failing step rather than the generic 'unknown'.
  it('emits portos:update:error with the failed step when launchUpdate resolves unsuccessfully', async () => {
    launchUpdate.mockResolvedValue({
      started: true, completion: Promise.resolve({
        success: false,
        failedStep: 'install',
        errorMessage: 'Update failed at step "install" (exit code 1)',
      }),
    });
    await request(makeApp()).post('/api/update/execute').send({});
    await vi.waitFor(() => {
      expect(mockIo.emit).toHaveBeenCalledWith('portos:update:error', {
        message: 'Update failed at step "install" (exit code 1)',
        step: 'install',
      });
    });
  });

  it.each([true, false])('reports a typed maintenance refusal when the launch was pending: %s', async started => {
    const errorMessage = 'No update was started: another maintenance operation is holding update admission. Wait for maintenance to finish, then update again.';
    const result = { success: false, failedStep: 'starting', errorCode: 'MAINTENANCE_HELD', errorMessage };
    launchUpdate.mockResolvedValue(started ? { started, completion: Promise.resolve(result) } : { started, result });

    const response = await request(makeApp()).post('/api/update/execute').send({});

    expect(response.status).toBe(started ? 200 : 409);
    if (!started) expect(response.body.code).toBe('MAINTENANCE_HELD');
    await vi.waitFor(() => expect(mockIo.emit).toHaveBeenCalledWith('portos:update:error', {
      step: 'starting', code: 'MAINTENANCE_HELD', message: errorMessage,
    }));
  });

  // The `emit` callback the route hands launchUpdate is what turns update.sh's
  // STEP: lines into the client's progress bar.
  it('forwards launchUpdate progress callbacks as portos:update:step events', async () => {
    launchUpdate.mockImplementation(async (_tag, emit) => {
      emit('pull', 'running', 'Pulling latest code...');
      return { started: true, completion: Promise.resolve({ success: true, version: '1.27.0' }) };
    });
    await request(makeApp()).post('/api/update/execute').send({});
    expect(mockIo.emit).toHaveBeenCalledWith('portos:update:step', {
      step: 'pull',
      status: 'running',
      message: 'Pulling latest code...',
      timestamp: expect.any(Number),
    });
  });
});

describe('GET /api/update/status — activeCosAgents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpawningTasks.clear();
    updateChecker.clearStaleUpdateInProgress.mockResolvedValue(false);
    updateChecker.getUpdateStatus.mockResolvedValue(baseStatus());
    getActiveAgentIds.mockReturnValue([]);
    vi.mocked(filterLiveAgentIds).mockImplementation(async (ids) => ids);
    mockCosState.persistentMind = { queuedMessages: [], activeTurn: null };
    readPersistentMindStateForSafetyCheck.mockImplementation(async () => ({
      trusted: true,
      persistentMind: mockCosState.persistentMind,
    }));
  });

  it('reports the live agent count so the UI can suppress update actions', async () => {
    getActiveAgentIds.mockReturnValue(['agent-1', 'agent-2', 'agent-3']);
    const res = await request(makeApp()).get('/api/update/status');
    expect(res.status).toBe(200);
    expect(res.body.activeCosAgents).toBe(3);
  });

  it('counts an in-flight spawn when no process is registered yet', async () => {
    getActiveAgentIds.mockReturnValue([]);
    mockSpawningTasks.add('task-1');
    const res = await request(makeApp()).get('/api/update/status');
    expect(res.status).toBe(200);
    expect(res.body.activeCosAgents).toBe(1);
  });

  it('sums distinct live and spawning agents (a live agent plus two spawns → 3)', async () => {
    getActiveAgentIds.mockReturnValue(['agent-1']);
    mockSpawningTasks.add('task-1');
    mockSpawningTasks.add('task-2');
    const res = await request(makeApp()).get('/api/update/status');
    expect(res.status).toBe(200);
    expect(res.body.activeCosAgents).toBe(3);
  });

  // The maps are not self-cleaning: the CoS Runner keeps advertising a TUI it
  // failed to kill, and `syncRunnerAgents` adopts it. Counting those pinned the
  // Update page on "4 CoS agents are currently running" above an empty agent
  // list — and only a restart, the very thing being blocked, could clear it.
  it('ignores tracked ids PortOS has already finalized', async () => {
    getActiveAgentIds.mockReturnValue(['agent-ghost-1', 'agent-ghost-2', 'agent-live']);
    vi.mocked(filterLiveAgentIds).mockResolvedValue(['agent-live']);
    const res = await request(makeApp()).get('/api/update/status');
    expect(res.status).toBe(200);
    expect(res.body.activeCosAgents).toBe(1);
  });

  it('reports 0 when no agents are running', async () => {
    const res = await request(makeApp()).get('/api/update/status');
    expect(res.status).toBe(200);
    expect(res.body.activeCosAgents).toBe(0);
    expect(res.body.persistentMindImages).toEqual({
      safe: true,
      trusted: true,
      queuedImageMessages: 0,
      activeImageMessage: false,
    });
  });
});

describe('POST /api/update/sync-fork', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const forkInfo = (overrides = {}) => ({
    hasOrigin: true, isGithub: true, isUpstream: false, isFork: true, fullName: 'alice/PortOS',
    ...overrides,
  });

  it('200s with the sync result on a valid fork (default branch)', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue(forkInfo());
    updateChecker.syncFork.mockResolvedValue({
      synced: true, alreadyUpToDate: false, fullName: 'alice/PortOS', source: 'atomantic/PortOS', mergedBranch: 'main',
    });
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ synced: true, mergedBranch: 'main' });
    expect(updateChecker.syncFork).toHaveBeenCalledWith({ branch: undefined, remoteInfo: forkInfo() });
  });

  it('200s with a custom branch', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue(forkInfo());
    updateChecker.syncFork.mockResolvedValue({
      synced: true, alreadyUpToDate: true, fullName: 'alice/PortOS', source: 'atomantic/PortOS', mergedBranch: 'develop',
    });
    const res = await request(makeApp()).post('/api/update/sync-fork').send({ branch: 'develop' });
    expect(res.status).toBe(200);
    expect(res.body.mergedBranch).toBe('develop');
    expect(updateChecker.syncFork).toHaveBeenCalledWith({ branch: 'develop', remoteInfo: forkInfo() });
  });

  it('400 NO_ORIGIN when there is no git origin remote', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue({ hasOrigin: false });
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NO_ORIGIN');
    expect(updateChecker.syncFork).not.toHaveBeenCalled();
  });

  it('400 NOT_GITHUB when the origin is not on GitHub', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue({ hasOrigin: true, isGithub: false });
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NOT_GITHUB');
  });

  it('400 ALREADY_UPSTREAM when origin already is the upstream repo', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue({ hasOrigin: true, isGithub: true, isUpstream: true });
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ALREADY_UPSTREAM');
  });

  it('400 NOT_A_FORK when origin is a same-named repo that is not actually a fork', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue({
      hasOrigin: true, isGithub: true, isUpstream: false, isFork: false, fullName: 'alice/some-other-repo',
    });
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NOT_A_FORK');
  });

  it('502 GIT_UNAVAILABLE when getRemoteInfo rejects', async () => {
    updateChecker.getRemoteInfo.mockRejectedValue(new Error('git not found'));
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('GIT_UNAVAILABLE');
  });

  it('409 FORK_DIVERGED when syncFork reports a non-fast-forward, with recovery guidance in the message', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue(forkInfo());
    updateChecker.syncFork.mockRejectedValue(new Error('would not be a fast forward, diverged'));
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('FORK_DIVERGED');
    expect(res.body.error).toMatch(/--force/);
  });

  it('502 FORK_SYNC_FAILED when syncFork throws an unrelated error', async () => {
    updateChecker.getRemoteInfo.mockResolvedValue(forkInfo());
    updateChecker.syncFork.mockRejectedValue(new Error('gh: command not found'));
    const res = await request(makeApp()).post('/api/update/sync-fork').send({});
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('FORK_SYNC_FAILED');
  });

  it('400s a schema violation on a branch name with disallowed characters', async () => {
    const res = await request(makeApp()).post('/api/update/sync-fork').send({ branch: 'main; rm -rf /' });
    expect(res.status).toBe(400);
    expect(updateChecker.getRemoteInfo).not.toHaveBeenCalled();
  });
});

describe('POST /api/update/check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('marks the check manual so it bypasses the unattended scheduler\'s gh backoff', async () => {
    // A user who explicitly clicks "check now" must get a real attempt, not a
    // silent rejection from a cooldown the background 30-min poller armed on
    // its own after an earlier unattended failure.
    updateChecker.checkForUpdate.mockResolvedValue(baseStatus());
    const res = await request(makeApp()).post('/api/update/check').send({});
    expect(res.status).toBe(200);
    expect(updateChecker.checkForUpdate).toHaveBeenCalledWith({ manual: true });
  });
});

describe('GET /api/update/auto', () => {
  const runtime = { lastOutcome: 'idle' };

  beforeEach(() => {
    vi.clearAllMocks();
    updateChecker.getAutoUpdateRuntime.mockResolvedValue(runtime);
  });

  it('returns the disabled config and runtime without checking readiness or activity', async () => {
    getSettings.mockResolvedValue({
      autoUpdate: { enabled: false, channel: 'main', minIntervalHours: 12, resolveBlockersWithAgent: false },
    });
    const res = await request(makeApp()).get('/api/update/auto');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      config: { enabled: false, channel: 'main', minIntervalHours: 12, resolveBlockersWithAgent: false },
      bounds: { minIntervalHours: { min: 1, max: 720 } },
      runtime,
      repo: null,
      activity: null,
    });
    expect(checkUpdateRepoReadiness).not.toHaveBeenCalled();
    expect(getSystemActivity).not.toHaveBeenCalled();
  });

  it('reports readiness without fetching and returns the activity verdict when enabled', async () => {
    const repo = { ready: true };
    const activity = { idle: false, blockers: [{ kind: 'render-queued:film', label: '3 film jobs queued', count: 3 }] };
    getSettings.mockResolvedValue({ autoUpdate: { enabled: true } });
    checkUpdateRepoReadiness.mockResolvedValue(repo);
    getSystemActivity.mockResolvedValueOnce({ activity, jobs: [] });
    const res = await request(makeApp()).get('/api/update/auto');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ config: { enabled: true }, runtime, repo, activity });
    expect(checkUpdateRepoReadiness).toHaveBeenCalledExactlyOnceWith({ fetch: false });
    expect(getSystemActivity).toHaveBeenCalledExactlyOnceWith();
  });

  it('does not call queued work that survives the restart busy', async () => {
    getSettings.mockResolvedValue({ autoUpdate: { enabled: true } });
    checkUpdateRepoReadiness.mockResolvedValue({ ready: true });
    getSystemActivity.mockResolvedValueOnce({ activity: { idle: false, blockers: [
      { kind: 'media-queued:video', label: '2 video renders queued', count: 2 },
      { kind: 'agents-queued', label: '1 CoS task queued', count: 1 },
      { kind: 'mind-queued', label: '1 Persistent Mind message queued', count: 1 },
    ] } });
    const res = await request(makeApp()).get('/api/update/auto');
    expect(res.body.activity).toEqual({ idle: true, blockers: [] });
  });
});

describe('POST and DELETE /api/update/ignore', () => {
  beforeEach(() => vi.clearAllMocks());

  it('strips the leading v before saving and returns the refreshed status', async () => {
    const status = { ignoredVersions: ['1.27.0'] };
    updateChecker.getUpdateStatus.mockResolvedValueOnce(status);
    const res = await request(makeApp()).post('/api/update/ignore').send({ version: 'v1.27.0' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
    expect(updateChecker.ignoreVersion).toHaveBeenCalledExactlyOnceWith('1.27.0');
    expect(updateChecker.ignoreVersion).toHaveBeenCalledBefore(updateChecker.getUpdateStatus);
  });

  it('rejects an empty version before writing', async () => {
    const res = await request(makeApp()).post('/api/update/ignore').send({ version: '' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(updateChecker.ignoreVersion).not.toHaveBeenCalled();
  });

  it('clears the ignore list and returns the refreshed status', async () => {
    const status = { ignoredVersions: [] };
    updateChecker.getUpdateStatus.mockResolvedValueOnce(status);
    const res = await request(makeApp()).delete('/api/update/ignore');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
    expect(updateChecker.clearIgnored).toHaveBeenCalledExactlyOnceWith();
    expect(updateChecker.clearIgnored).toHaveBeenCalledBefore(updateChecker.getUpdateStatus);
  });
});

describe('POST /api/update/node-runtime/startup', () => {
  const onChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    runtimeUpdateEvents.on('changed', onChange);
    return () => runtimeUpdateEvents.off('changed', onChange);
  });

  it('returns 409 when startup cannot be fixed and emits no change', async () => {
    repairStartup.mockResolvedValue(false);
    const res = await request(makeApp()).post('/api/update/node-runtime/startup');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('STARTUP_NOT_FIXABLE');
    expect(mockIo.emit.mock.calls.map(([event]) => event)).not.toContain('portos:node-runtime:changed');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('notifies operators and runtime listeners after a successful repair', async () => {
    repairStartup.mockResolvedValue(true);
    const res = await request(makeApp()).post('/api/update/node-runtime/startup');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ fixed: true });
    expect(mockIo.emit).toHaveBeenCalledExactlyOnceWith('portos:node-runtime:changed', { reason: 'startup' });
    expect(onChange).toHaveBeenCalledExactlyOnceWith();
  });
});

it('repairs PM2 boot privacy and publishes a fresh status event', async () => {
  repairPm2BootPrivacy.mockReturnValue({ fixed: true });
  const res = await request(makeApp()).post('/api/update/pm2/boot-privacy');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ fixed: true });
  expect(repairPm2BootPrivacy).toHaveBeenCalledOnce();
  expect(mockIo.emit).toHaveBeenCalledWith('portos:node-runtime:changed', { reason: 'pm2-boot-privacy' });
});

describe.each([
  {
    path: '/node-runtime', operation: startNodeUpdate, status: 202,
    input: { version: 'v26.12.1', acknowledgeBusy: true },
    invalid: { version: 'latest' },
    expected: { version: 'v26.12.1', acknowledgeBusy: true },
  },
  {
    path: '/pm2', operation: startPm2Update, status: 202,
    input: { acknowledgeBusy: false, applyPrivacy: true },
    invalid: { applyPrivacy: 'true' },
    expected: { acknowledgeBusy: false, applyPrivacy: true },
  },
  {
    path: '/software/blender', operation: startBlenderInstall, status: 202,
    input: { acknowledgeBusy: true, expectedVersion: '5.2.6' },
    invalid: { expectedVersion: 'latest' },
    expected: { acknowledgeBusy: true, expectedVersion: '5.2.6' },
  },
  {
    path: '/software/homebrew/upgrade', operation: startHomebrewJob, status: 202,
    input: { names: ['example/tool/tool@2'], acknowledgeRisk: true, acknowledgeBusy: false },
    invalid: { names: ['-invalid'] },
    expected: { kind: 'upgrade', names: ['example/tool/tool@2'], acknowledgeRisk: true, acknowledgeBusy: false },
  },
  {
    path: '/software/homebrew/repair', operation: startHomebrewJob, status: 202,
    input: {},
    invalid: { acknowledgeBusy: 1 },
    expected: { kind: 'repair', acknowledgeBusy: undefined },
  },
  {
    path: '/software/homebrew/ignore', operation: setHomebrewIgnored, status: 200,
    input: { name: 'little-snitch', kind: 'cask', ignored: true },
    invalid: { name: 'little-snitch', kind: 'application', ignored: true },
    expected: { name: 'little-snitch', kind: 'cask', ignored: true },
  },
  {
    path: '/software/homebrew/hold', operation: setHomebrewHold, status: 200,
    input: { names: ['example-tool'], hold: false },
    invalid: { names: ['example-tool'] },
    expected: { names: ['example-tool'], hold: false },
  },
])('POST /api/update$path', ({ path, operation, status, input, invalid, expected }) => {
  beforeEach(() => operation.mockReset());

  it('returns the operation result with the route status and passes the socket publisher', async () => {
    const result = { accepted: true };
    operation.mockResolvedValue(result);
    const res = await request(makeApp()).post(`/api/update${path}`).send(input);
    expect(res.status).toBe(status);
    expect(res.body).toEqual(result);
    expect(operation).toHaveBeenCalledExactlyOnceWith({ ...expected, io: mockIo });
  });

  it('rejects invalid input before invoking the operation', async () => {
    const res = await request(makeApp()).post(`/api/update${path}`).send(invalid);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(operation).not.toHaveBeenCalled();
  });
});

it('POST /api/update/node-runtime surfaces a busy restart refusal instead of 202', async () => {
  const message = 'PortOS is busy (active work). Updating Node waits until that finishes.';
  startNodeUpdate.mockRejectedValueOnce(new ServerError(message, { status: 409, code: 'SYSTEM_BUSY' }));
  const res = await request(makeApp()).post('/api/update/node-runtime').send({ version: 'v26.12.1' });
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ code: 'SYSTEM_BUSY', error: message });
});

it('GET /api/update/browser returns the observed browser snapshot', async () => {
  const snapshot = { installedVersion: '140.0.0.0', availableVersion: '141.0.0.0' };
  getBrowserUpdateSnapshot.mockReturnValue(snapshot);
  const res = await request(makeApp()).get('/api/update/browser');
  expect(res.status).toBe(200);
  expect(res.body).toEqual(snapshot);
});

describe('GET /api/update/software/auto', () => {
  beforeEach(() => getSoftwareAutoMaintenanceStatus.mockReset());

  it('returns automatic software maintenance status payload', async () => {
    const payload = {
      config: {
        enabled: false,
        minIntervalHours: 24,
        autoRepairHomebrewFallout: false,
        upgradeSafeHomebrewFormulae: false,
        updateYtDlp: false,
        updateHarnesses: false,
        updateSplash: false,
      },
      bounds: { minIntervalHours: { min: 6, max: 168 }, repairCooldownMinutes: 60 },
      platform: { isMacOs: true, homebrewSupported: true, splashSupported: true },
      runtime: { armedAt: null, lastRunAt: null, lastSkip: null, lastOutcome: null },
      nextRunAt: null,
      nextRepairAt: null,
      activity: null,
    };
    getSoftwareAutoMaintenanceStatus.mockResolvedValue(payload);
    const res = await request(makeApp()).get('/api/update/software/auto');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(payload);
    expect(getSoftwareAutoMaintenanceStatus).toHaveBeenCalledTimes(1);
  });

  it('rejects unexpected query parameters with 400', async () => {
    const res = await request(makeApp()).get('/api/update/software/auto?unexpected=1');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(getSoftwareAutoMaintenanceStatus).not.toHaveBeenCalled();
  });
});
