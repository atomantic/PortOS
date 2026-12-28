import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';

// server/sockets/apps.js owns three pieces of state no other layer can observe:
// the re-entrancy guard that stops two concurrent git/PM2 mutations of the same
// checkout, the resumable progress buffer a remounting client rehydrates from,
// and the ledger/broadcast/cleanup epilogue that has to run even when the
// underlying service throws. This suite drives the real socket handlers
// (registerAppHandlers) against a fake socket/io so those contracts are pinned
// at the event boundary rather than through the client's mocked socket.
// PortOS-app preflight refusals are deliberately NOT re-covered here — they
// have their own parity suite (services/updatePreflightParity.test.js).

vi.mock('../services/streamingDetect.js', () => ({
  streamDetection: vi.fn(),
  parseEcosystemFromPath: vi.fn(),
}));
vi.mock('../services/appDeployer.js', () => ({ cancelDeploy: vi.fn(), runDeployFlow: vi.fn() }));
vi.mock('../services/updatePreflight.js', () => ({
  checkPortosUpdatePreflight: vi.fn(async () => {}),
  checkManualUpdateActivity: vi.fn(async () => {}),
}));
vi.mock('../services/appUpdater.js', () => ({ updateApp: vi.fn() }));
vi.mock('../services/history.js', () => ({ logAction: vi.fn() }));
vi.mock('../services/apps.js', () => ({
  getAllApps: vi.fn(async () => []),
  getAppById: vi.fn(),
  notifyAppsChanged: vi.fn(),
  updateApp: vi.fn(async () => ({})),
}));
vi.mock('../services/pm2Standardizer.js', () => ({
  runStandardizeFlow: vi.fn(),
  standardizeRefusalFor: vi.fn(() => null),
  analyzeApp: vi.fn(),
  createGitBackup: vi.fn(async () => ({ success: false, reason: 'No git repository' })),
  applyStandardization: vi.fn(),
}));

import * as appsService from '../services/apps.js';
import { parseEcosystemFromPath } from '../services/streamingDetect.js';
import * as appUpdater from '../services/appUpdater.js';
import * as pm2Standardizer from '../services/pm2Standardizer.js';
import { cancelDeploy, runDeployFlow } from '../services/appDeployer.js';

// The real orchestration, so app:standardize is exercised through the same
// flow the standardize:start path uses. Its analyze/backup/apply seams are wired
// to the mocked steps above.
const { runStandardizeFlow: runRealStandardizeFlow } = await vi.importActual('../services/pm2Standardizer.js');
import { logAction } from '../services/history.js';
import { checkPortosUpdatePreflight } from '../services/updatePreflight.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { OPERATOR_SOCKET_ROOM, PEER_SOCKET_ROOM } from '../services/socketIo.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import * as systemActivityNotify from '../services/systemActivityNotify.js';
import { __resetAppOperations, registerAppHandlers } from '../sockets/apps.js';

// Two app records pointing at ONE checkout — the case app id alone can't catch.
const APPS = {
  'app-a': { id: 'app-a', name: 'Example App A', repoPath: '/repos/shared', type: 'node' },
  'app-b': { id: 'app-b', name: 'Example App B', repoPath: '/repos/shared', type: 'node' },
  'app-c': { id: 'app-c', name: 'Example App C', repoPath: '/repos/other', type: 'node' },
  // PortOS itself: the one update path with an await (the preflight) between
  // resolving the app record and starting the run.
  [PORTOS_APP_ID]: { id: PORTOS_APP_ID, name: 'PortOS', repoPath: '/repos/portos', type: 'node' },
};

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

// Delivery uses the same client rooms for broadcasts and direct connection replies.
const makeBus = () => {
  const sockets = [];
  return {
    io: {
      to: (room) => ({
        emit: (event, payload) => {
          for (const socket of sockets) if (socket.rooms.has(room)) socket.emit(event, payload);
        },
      }),
    },
    connect: (socket) => sockets.push(socket),
  };
};

// Defaults to an operator socket, as registerAuthHandlers joins it.
const connect = (bus, rooms = [OPERATOR_SOCKET_ROOM]) => {
  const handlers = new Map();
  const emitted = [];
  const socket = {
    rooms: new Set(rooms),
    on: (event, fn) => handlers.set(event, fn),
    emit: (event, payload) => emitted.push({ event, payload }),
  };
  bus.connect(socket);
  registerAppHandlers(socket, bus.io);
  return {
    emitted,
    fire: (event, ...args) => handlers.get(event)(...args),
    events: (name) => emitted.filter((e) => e.event === name),
    last: (name) => emitted.filter((e) => e.event === name).at(-1),
  };
};

// Starts an app:update that parks inside appUpdater.updateApp until the caller
// releases it, so the operation is provably in-flight when the next event fires.
// activeAppOperations is module state that outlives the test, so the parked run
// is always released at teardown — otherwise one failing assertion here would
// leave the guard armed and cascade into every later test in the file.
const startParkedUpdate = async (bus, appId, { onEmit } = {}) => {
  const entered = deferred();
  const gate = deferred();
  appUpdater.updateApp.mockImplementation(async (app, emit) => {
    onEmit?.(emit);
    entered.resolve();
    return gate.promise;
  });
  const client = connect(bus);
  const settled = client.fire('app:update', { appId });
  const release = (result) => gate.resolve(result ?? { success: true, steps: [] });
  onTestFinished(async () => { release(); await settled; });
  await entered.promise;
  return { client, settled, release };
};

describe('app socket handlers', () => {
  let bus;

  beforeEach(() => {
    vi.clearAllMocks();
    // activeAppOperations is module state: a test that fails mid-run would
    // otherwise leave the guard armed and cascade into every later test.
    __resetAppOperations();
    bus = makeBus();
    appsService.getAppById.mockImplementation(async (id) => APPS[id] ?? null);
    pm2Standardizer.createGitBackup.mockResolvedValue({ success: false, reason: 'No git repository' });
    pm2Standardizer.runStandardizeFlow.mockImplementation((repoPath, providerId, opts) => runRealStandardizeFlow(repoPath, providerId, {
      ...opts,
      analyze: pm2Standardizer.analyzeApp,
      backup: pm2Standardizer.createGitBackup,
      apply: pm2Standardizer.applyStandardization,
    }));
  });

  it('delivers app operation snapshots and lifecycle events only to operators', async () => {
    const operator = connect(bus);
    const observer = connect(bus);
    const peer = connect(bus, [PEER_SOCKET_ROOM]);
    // A remote socket on a password-free install joins neither room (#23736).
    const remote = connect(bus, []);
    expect(observer.last('app:operations:active').payload).toEqual({ operations: [] });
    expect(peer.emitted).toEqual([]);
    expect(remote.emitted).toEqual([]);

    runDeployFlow.mockImplementationOnce(async (_id, _flags, { onOutput }) => {
      onOutput('output', { text: 'Example output', stream: 'stderr' });
      return { ok: true, success: true, code: 0 };
    });
    pm2Standardizer.runStandardizeFlow.mockImplementationOnce(async (_repo, _provider, { onStep }) => {
      onStep({ step: 'analyze', status: 'running' });
      return { success: true, result: {} };
    });
    appUpdater.updateApp.mockImplementationOnce(async (_app, onStep) => {
      onStep('pull', 'running', 'Example progress');
      throw new Error('Example update failure');
    });

    await operator.fire('app:deploy', { appId: 'app-a' });
    await operator.fire('app:standardize', { appId: 'app-a' });
    await operator.fire('app:update', { appId: 'app-a' });
    appUpdater.updateApp.mockResolvedValueOnce({ success: true, steps: [] });
    await operator.fire('app:update', { appId: 'app-a' });

    expect(observer.emitted.map(({ event }) => event)).toEqual(expect.arrayContaining([
      'app:operations:active', 'app:deploy:output', 'app:deploy:complete',
      'app:standardize:step', 'app:standardize:complete',
      'app:update:step', 'app:update:error', 'app:update:complete',
    ]));
    expect(observer.events('app:operations:active').some(({ payload }) => payload.operations.length > 0)).toBe(true);
    expect(peer.emitted).toEqual([]);
    expect(remote.emitted).toEqual([]);
  });

  it('refuses repo-level standardization for an app using its own lifecycle', async () => {
    appsService.getAllApps.mockResolvedValueOnce([{ repoPath: '/repos/external', lifecycle: { statusPort: 3000 } }]);
    const client = connect(bus);
    await client.fire('standardize:start', { repoPath: '/repos/external' });
    expect(client.last('standardize:complete').payload).toMatchObject({ success: false, error: expect.stringContaining('own lifecycle') });
    expect(pm2Standardizer.runStandardizeFlow).not.toHaveBeenCalled();
  });

  it('waits for Create App standardization and refuses another once update maintenance starts', async () => {
    const entered = deferred();
    const work = deferred();
    pm2Standardizer.runStandardizeFlow.mockImplementation(async () => { entered.resolve(); return work.promise; });
    const client = connect(bus);
    const run = client.fire('standardize:start', { repoPath: '/repos/new-app' });
    onTestFinished(async () => { work.resolve({ success: true }); await run; });
    await entered.promise;
    const update = maintenance.deferredUpdate.request();
    onTestFinished(() => maintenance.deferredUpdate.finish(update.id, false));
    expect(maintenance.deferredUpdate.acquire(update.id)).toBe(false);
    work.resolve({ success: true });
    await run;
    expect(maintenance.deferredUpdate.acquire(update.id)).toBe(true);
    await client.fire('standardize:start', { repoPath: '/repos/another-app' });
    expect(client.last('standardize:complete').payload).toMatchObject({ success: false });
    expect(pm2Standardizer.runStandardizeFlow).toHaveBeenCalledTimes(1);
  });

  it('refuses a second Create App standardization for the same repo while one runs', async () => {
    const entered = deferred();
    const work = deferred();
    pm2Standardizer.runStandardizeFlow.mockImplementation(async () => { entered.resolve(); return work.promise; });
    const first = connect(bus);
    const run = first.fire('standardize:start', { repoPath: '/repos/new-app' });
    onTestFinished(async () => { work.resolve({ success: true }); await run; });
    await entered.promise;

    const second = connect(bus);
    await second.fire('standardize:start', { repoPath: '/repos/new-app' });
    expect(second.last('standardize:complete').payload).toMatchObject({ success: false, duplicate: true });
    expect(pm2Standardizer.runStandardizeFlow).toHaveBeenCalledTimes(1);

    work.resolve({ success: true });
    await run;
    await second.fire('standardize:start', { repoPath: '/repos/new-app' });
    expect(pm2Standardizer.runStandardizeFlow).toHaveBeenCalledTimes(2);
  });

  it('routes a standardization admission refusal to the requested app', async () => {
    const update = maintenance.deferredUpdate.request();
    expect(maintenance.deferredUpdate.acquire(update.id)).toBe(true);
    onTestFinished(() => maintenance.deferredUpdate.finish(update.id, false));
    const client = connect(bus);
    await client.fire('app:standardize', { appId: 'app-a' });
    expect(client.last('app:standardize:error').payload).toMatchObject({ appId: 'app-a' });
    expect(pm2Standardizer.analyzeApp).not.toHaveBeenCalled();
  });

  describe('in-flight collision guard', () => {
    it('refuses a second update for the same app while one is running', async () => {
      const { client, settled, release } = await startParkedUpdate(bus, 'app-a');

      const second = connect(bus);
      await second.fire('app:update', { appId: 'app-a' });

      expect(second.last('app:update:error').payload).toMatchObject({
        appId: 'app-a',
        duplicate: true,
        message: 'An update is already running for Example App A',
      });
      expect(appUpdater.updateApp).toHaveBeenCalledTimes(1);

      release();
      await settled;
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });

    it('admits an explicit package install only once the checkout update completes', async () => {
      const parked = await startParkedUpdate(bus, 'app-a');
      const operator = connect(bus);
      const request = { appId: 'app-a', installPackages: true };
      await operator.fire('app:update', request);
      expect(operator.last('app:update:error').payload.message).toMatch(/already running/);
      parked.release();
      await parked.settled;
      appUpdater.updateApp.mockResolvedValueOnce({ success: true, steps: [] });
      await operator.fire('app:update', request);
      expect(appUpdater.updateApp).toHaveBeenLastCalledWith(APPS['app-a'], expect.any(Function), expect.objectContaining({ installPackages: true }));
      expect(operator.last('app:update:complete').payload.success).toBe(true);
    });

    it('refuses an update for a different app record sharing the same repoPath', async () => {
      const { settled, release } = await startParkedUpdate(bus, 'app-a');

      const other = connect(bus);
      await other.fire('app:update', { appId: 'app-b' });

      // app-b has no operation of its own — only the shared checkout collides.
      expect(other.last('app:update:error').payload).toMatchObject({
        appId: 'app-b',
        duplicate: true,
        message: 'An update is already running for Example App A',
      });
      expect(appUpdater.updateApp).toHaveBeenCalledTimes(1);

      // An unrelated checkout is unaffected by the guard.
      const unrelated = connect(bus);
      appUpdater.updateApp.mockResolvedValueOnce({ success: true, steps: [] });
      await unrelated.fire('app:update', { appId: 'app-c' });
      expect(unrelated.events('app:update:error')).toHaveLength(0);

      release();
      await settled;
    });

    it("refuses a second self-update dispatched inside the preflight window", async () => {
      // app:update awaits the PortOS preflight between resolving the app record
      // and starting the run. The claim has to be taken synchronously with the
      // conflict check and ahead of that await — otherwise both dispatches pass
      // the guard, two update.sh runs rewrite one checkout, and the first to
      // finish deletes the survivor from the registry (#6638).
      const preflight = deferred();
      checkPortosUpdatePreflight.mockImplementation(async () => { await preflight.promise; });
      const gate = deferred();
      appUpdater.updateApp.mockImplementation(async () => gate.promise);

      const first = connect(bus);
      const second = connect(bus);
      const firstRun = first.fire("app:update", { appId: PORTOS_APP_ID });
      const secondRun = second.fire("app:update", { appId: PORTOS_APP_ID });

      // Both handlers are now parked in the preflight — the exact window the
      // claim used to sit behind. Releasing it lets them race.
      preflight.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(appUpdater.updateApp).toHaveBeenCalledTimes(1);
      const refusals = [...first.events("app:update:error"), ...second.events("app:update:error")];
      expect(refusals).toHaveLength(1);
      expect(refusals[0].payload).toMatchObject({ appId: PORTOS_APP_ID, duplicate: true });

      // The survivor is still the only registered run while it is in flight.
      expect(first.last("app:operations:active").payload.operations)
        .toMatchObject([{ appId: PORTOS_APP_ID, type: "update" }]);

      gate.resolve({ success: true, steps: [] });
      await Promise.all([firstRun, secondRun]);
      expect(first.last("app:operations:active").payload.operations).toEqual([]);
    });

    it("clears every key a finished operation held without evicting a concurrent run", async () => {
      // app-a holds two keys: its own id and the /repos/shared checkout.
      const shared = await startParkedUpdate(bus, "app-a");
      const unrelated = await startParkedUpdate(bus, "app-c");

      shared.release();
      await shared.settled;

      // A finished run must not take its neighbour out of the registry with it.
      expect(unrelated.client.last("app:operations:active").payload.operations)
        .toMatchObject([{ appId: "app-c", type: "update" }]);

      // ...and it has to release the repoPath key too, or the shared checkout
      // stays blocked forever by an operation that already ended.
      const reuse = connect(bus);
      appUpdater.updateApp.mockResolvedValueOnce({ success: true, steps: [] });
      await reuse.fire("app:update", { appId: "app-b" });
      expect(reuse.events("app:update:error")).toHaveLength(0);

      unrelated.release();
      await unrelated.settled;
    });

    it('refuses a standardize while an update is running on the same checkout', async () => {
      const { settled, release } = await startParkedUpdate(bus, 'app-a');

      const other = connect(bus);
      await other.fire('app:standardize', { appId: 'app-b' });

      expect(other.last('app:standardize:error').payload).toMatchObject({
        appId: 'app-b',
        duplicate: true,
        message: 'An update is already running for Example App A',
      });
      expect(pm2Standardizer.analyzeApp).not.toHaveBeenCalled();

      release();
      await settled;
    });

    it('refuses standardize:start while app:update, app:standardize, or app:deploy runs on the same checkout', async () => {
      // 1. Blocked by app:update
      const parkedUpdate = await startParkedUpdate(bus, 'app-a');
      const creator = connect(bus);
      await creator.fire('standardize:start', { repoPath: '/repos/shared/' });
      expect(creator.last('standardize:complete').payload).toMatchObject({
        success: false,
        duplicate: true,
        error: expect.stringContaining('Example App A'),
      });
      expect(pm2Standardizer.runStandardizeFlow).not.toHaveBeenCalled();
      parkedUpdate.release();
      await parkedUpdate.settled;

      // 2. Blocked by app:standardize
      const stdEntered = deferred();
      const stdGate = deferred();
      pm2Standardizer.runStandardizeFlow.mockImplementationOnce(async () => {
        stdEntered.resolve();
        return stdGate.promise;
      });
      const stdClient = connect(bus);
      const stdRun = stdClient.fire('app:standardize', { appId: 'app-a' });
      onTestFinished(async () => { stdGate.resolve({ success: true, result: {} }); await stdRun; });
      await stdEntered.promise;

      await creator.fire('standardize:start', { repoPath: '/repos/shared' });
      expect(creator.last('standardize:complete').payload).toMatchObject({
        success: false,
        duplicate: true,
        error: expect.stringContaining('Example App A'),
      });
      expect(pm2Standardizer.runStandardizeFlow).toHaveBeenCalledTimes(1);
      stdGate.resolve({ success: true, result: {} });
      await stdRun;

      // 3. Blocked by app:deploy
      const depEntered = deferred();
      const depGate = deferred();
      runDeployFlow.mockImplementationOnce(async () => {
        depEntered.resolve();
        return depGate.promise;
      });
      const depClient = connect(bus);
      const depRun = depClient.fire('app:deploy', { appId: 'app-a' });
      onTestFinished(async () => { depGate.resolve({ ok: true, success: true, code: 0 }); await depRun; });
      await depEntered.promise;

      await creator.fire('standardize:start', { repoPath: '/repos/shared' });
      expect(creator.last('standardize:complete').payload).toMatchObject({
        success: false,
        duplicate: true,
        error: expect.stringContaining('Example App A'),
      });
      expect(pm2Standardizer.runStandardizeFlow).toHaveBeenCalledTimes(1);
      depGate.resolve({ ok: true, success: true, code: 0 });
      await depRun;
    });

    it('refuses app:update, app:standardize, and app:deploy while standardize:start runs on the same checkout without leaking into app:operations:active', async () => {
      const entered = deferred();
      const gate = deferred();
      pm2Standardizer.runStandardizeFlow.mockImplementation(async () => {
        entered.resolve();
        return gate.promise;
      });
      const creator = connect(bus);
      const run = creator.fire('standardize:start', { repoPath: '/repos/shared' });
      onTestFinished(async () => { gate.resolve({ success: true }); await run; });
      await entered.promise;

      // Repo-only reservation must not leak into app:operations:active.
      const observer = connect(bus);
      expect(observer.last('app:operations:active').payload).toEqual({ operations: [] });

      // app:update, app:standardize, and app:deploy on the same checkout are all refused as duplicates.
      const operator = connect(bus);
      await operator.fire('app:update', { appId: 'app-a' });
      expect(operator.last('app:update:error').payload).toMatchObject({
        appId: 'app-a',
        duplicate: true,
        message: 'A standardize is already running for this repository',
      });
      expect(appUpdater.updateApp).not.toHaveBeenCalled();

      await operator.fire('app:standardize', { appId: 'app-b' });
      expect(operator.last('app:standardize:error').payload).toMatchObject({
        appId: 'app-b',
        duplicate: true,
        message: 'A standardize is already running for this repository',
      });
      expect(pm2Standardizer.runStandardizeFlow).toHaveBeenCalledTimes(1);

      await operator.fire('app:deploy', { appId: 'app-a' });
      expect(operator.last('app:deploy:error').payload).toMatchObject({
        appId: 'app-a',
        duplicate: true,
        message: 'A standardize is already running for this repository',
      });
      expect(runDeployFlow).not.toHaveBeenCalled();

      // Unrelated checkout is unaffected.
      appUpdater.updateApp.mockResolvedValueOnce({ success: true, steps: [] });
      await operator.fire('app:update', { appId: 'app-c' });
      expect(appUpdater.updateApp).toHaveBeenCalledTimes(1);

      gate.resolve({ success: true });
      await run;

      // Once standardize:start finishes, the checkout lock is released.
      appUpdater.updateApp.mockResolvedValueOnce({ success: true, steps: [] });
      await operator.fire('app:update', { appId: 'app-a' });
      expect(appUpdater.updateApp).toHaveBeenCalledTimes(2);
    });

    it('includes appId on app:standardize:error when the app is not found', async () => {
      const client = connect(bus);
      await client.fire('app:standardize', { appId: 'missing-app' });
      expect(client.last('app:standardize:error').payload).toEqual({
        appId: 'missing-app',
        message: 'App not found',
      });
    });
  });

  describe('app:deploy through the operation registry', () => {
    // Parks inside runDeployFlow so the claim is provably held when the next event fires.
    const startParkedDeploy = async (appId, { emitFrames } = {}) => {
      const entered = deferred();
      const gate = deferred();
      runDeployFlow.mockImplementation(async (_id, _flags, { onOutput }) => {
        emitFrames?.(onOutput);
        entered.resolve();
        return gate.promise;
      });
      const client = connect(bus);
      const settled = client.fire('app:deploy', { appId, flags: ['--ios'] });
      const release = (result) => gate.resolve(result ?? { ok: true, success: true, code: 0 });
      onTestFinished(async () => { release(); await settled; });
      await entered.promise;
      return { client, settled, release };
    };

    it('claims a deploy operation, broadcasts every frame with its appId, and releases on success', async () => {
      const { client, settled, release } = await startParkedDeploy('app-a', {
        emitFrames: (onOutput) => {
          onOutput('status', { message: 'Starting deploy...', phase: 'start' });
          onOutput('output', { text: 'building\n', stream: 'stdout' });
        },
      });
      // A client that connects mid-run sees the operation, with its phase.
      const remount = connect(bus);
      remount.fire('app:operations:list');
      expect(remount.last('app:operations:active').payload.operations).toMatchObject([
        { appId: 'app-a', type: 'deploy', steps: [{ step: 'start', status: 'running', message: 'Starting deploy...' }] },
      ]);

      release({ ok: true, success: true, code: 0 });
      await settled;

      expect(runDeployFlow).toHaveBeenCalledWith('app-a', ['--ios'], { onOutput: expect.any(Function) });
      expect(client.last('app:deploy:status').payload).toMatchObject({ appId: 'app-a', phase: 'start' });
      expect(client.last('app:deploy:output').payload).toMatchObject({ appId: 'app-a', text: 'building\n', stream: 'stdout' });
      // io.emit: the terminal frame also reaches a socket that connected after the request.
      for (const watcher of [client, remount]) {
        expect(watcher.last('app:deploy:complete').payload).toEqual({ appId: 'app-a', startedAt: expect.any(Number), success: true, code: 0, cancelled: false, timedOut: false });
        expect(watcher.last('app:operations:active').payload.operations).toEqual([]);
      }
      // Every frame names the run, so a client can tombstone a run no snapshot named.
      const runIds = new Set(['app:deploy:status', 'app:deploy:output', 'app:deploy:complete'].map(e => client.last(e).payload.startedAt));
      expect(runIds.size).toBe(1);
    });

    it('refuses a second deploy for the same app and for a sibling record on the same checkout', async () => {
      const { settled, release } = await startParkedDeploy('app-a');

      const second = connect(bus);
      await second.fire('app:deploy', { appId: 'app-a' });
      expect(second.last('app:deploy:error').payload).toEqual({
        appId: 'app-a',
        duplicate: true,
        message: 'A deploy is already running for Example App A',
      });

      const sibling = connect(bus);
      await sibling.fire('app:deploy', { appId: 'app-b' });
      expect(sibling.last('app:deploy:error').payload).toMatchObject({ appId: 'app-b', duplicate: true });
      expect(runDeployFlow).toHaveBeenCalledTimes(1);

      release();
      await settled;
    });

    it('releases the operation and reports a failed deploy as complete with success:false', async () => {
      runDeployFlow.mockResolvedValue({ ok: true, success: false, code: 2 });
      const client = connect(bus);
      await client.fire('app:deploy', { appId: 'app-a' });
      expect(client.last('app:deploy:complete').payload).toEqual({ appId: 'app-a', startedAt: expect.any(Number), success: false, code: 2, cancelled: false, timedOut: false });
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });

    it.each([
      { cancelled: true, timedOut: false, error: 'Deploy cancelled', phase: 'cancellation' },
      { cancelled: false, timedOut: true, error: 'Deploy timed out', phase: 'failure' },
    ])('broadcasts "$error" and ends the operation with $phase', async ({ cancelled, timedOut, error, phase }) => {
      const noteActivity = vi.spyOn(systemActivityNotify, 'noteSystemActivity');
      onTestFinished(() => noteActivity.mockRestore());
      const { client, settled, release } = await startParkedDeploy('app-a');
      const watcher = connect(bus);

      if (cancelled) {
        cancelDeploy.mockReturnValueOnce(true);
        const acknowledge = vi.fn();
        await watcher.fire('app:deploy:cancel', { appId: 'app-a' }, acknowledge);
        expect(cancelDeploy).toHaveBeenCalledExactlyOnceWith('app-a');
        expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ ok: true });
        expect(client.events('app:deploy:complete')).toHaveLength(0);
        expect(watcher.last('app:operations:active').payload.operations).toHaveLength(1);
      }
      release({ ok: true, success: false, code: -1, cancelled, timedOut, error });
      await settled;

      for (const observer of [client, watcher]) {
        expect(observer.last('app:deploy:complete').payload).toEqual({
          appId: 'app-a', startedAt: expect.any(Number), success: false, code: -1, cancelled, timedOut, error,
        });
        expect(observer.last('app:operations:active').payload.operations).toEqual([]);
      }
      expect(noteActivity).toHaveBeenCalledWith('appOperations', phase);
    });

    it('releases the operation when the flow refuses the request', async () => {
      runDeployFlow.mockResolvedValue({ ok: false, error: 'No deploy.sh found for this app' });
      const client = connect(bus);
      await client.fire('app:deploy', { appId: 'app-a' });
      expect(client.last('app:deploy:error').payload).toEqual({ appId: 'app-a', startedAt: expect.any(Number), message: 'No deploy.sh found for this app' });
      expect(client.events('app:deploy:complete')).toHaveLength(0);
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });

    it('releases the operation when the flow throws, and allows the next deploy', async () => {
      runDeployFlow.mockRejectedValueOnce(new Error('spawn failed'));
      const client = connect(bus);
      await client.fire('app:deploy', { appId: 'app-a' });
      expect(client.last('app:deploy:error').payload).toEqual({ appId: 'app-a', startedAt: expect.any(Number), message: 'spawn failed' });
      expect(client.events('app:deploy:complete')).toHaveLength(0);
      expect(client.last('app:operations:active').payload.operations).toEqual([]);

      runDeployFlow.mockResolvedValueOnce({ ok: true, success: true, code: 0 });
      await client.fire('app:deploy', { appId: 'app-a' });
      expect(client.events('app:deploy:error')).toHaveLength(1);
      expect(client.last('app:deploy:complete').payload).toMatchObject({ appId: 'app-a', success: true });
    });

    it('reports an unknown app to the requester without claiming anything', async () => {
      const client = connect(bus);
      await client.fire('app:deploy', { appId: 'missing' });
      expect(client.last('app:deploy:error').payload).toEqual({ appId: 'missing', message: 'App not found' });
      expect(runDeployFlow).not.toHaveBeenCalled();
      expect(client.events('app:operations:active').filter((e) => e.payload.operations.length)).toHaveLength(0);
    });

    it('refuses a deploy while an update runs on the same checkout', async () => {
      const { settled, release } = await startParkedUpdate(bus, 'app-a');
      const other = connect(bus);
      await other.fire('app:deploy', { appId: 'app-b' });
      expect(other.last('app:deploy:error').payload).toMatchObject({
        appId: 'app-b', duplicate: true, message: 'An update is already running for Example App A',
      });
      expect(runDeployFlow).not.toHaveBeenCalled();
      release();
      await settled;
    });
  });

  describe('active-operations buffer', () => {
    it('replays the in-flight operation to a reconnecting client with repoPath stripped and steps deduped', async () => {
      const { settled, release } = await startParkedUpdate(bus, 'app-a', {
        onEmit: (emit) => {
          emit('pull', 'running', 'Pulling...');
          emit('pull', 'done', 'Pulled 3 commits');
          emit('install', 'running', 'Installing...');
        },
      });

      // A remount is a brand-new connection: the handler pushes the buffer at
      // registration time, and again on demand.
      const remount = connect(bus);
      remount.fire('app:operations:list');

      const [onConnect, onDemand] = remount.events('app:operations:active');
      expect(onDemand.payload).toEqual(onConnect.payload);

      const [operation, ...rest] = onConnect.payload.operations;
      expect(rest).toEqual([]);
      expect(operation).toMatchObject({ appId: 'app-a', appName: 'Example App A', type: 'update' });
      // repoPath is a server-side detail and must never reach a client payload.
      expect(operation).not.toHaveProperty('repoPath');
      // Last-write-wins per step id, not one frame appended per emit.
      expect(operation.steps.map((s) => [s.step, s.status])).toEqual([
        ['pull', 'done'],
        ['install', 'running'],
      ]);

      release();
      await settled;
      expect(remount.last('app:operations:active').payload.operations).toEqual([]);
    });
  });

  describe('PortOS self-update handoff', () => {
    it('publishes typed asynchronous consent refusal before removing the Git update operation', async () => {
      const done = deferred();
      appUpdater.updateApp.mockResolvedValueOnce({ success: true, selfUpdateStarted: true,
        supervisorPid: 12345, completion: done.promise, steps: [] });
      const client = connect(bus);
      await client.fire('app:update', { appId: PORTOS_APP_ID });
      done.resolve({ success: false, errorCode: 'UPDATE_INTERRUPTION_REQUIRED', errorMessage: 'Save work before continuing' });
      await vi.waitFor(() => expect(client.last('app:update:error')?.payload.code).toBe('UPDATE_INTERRUPTION_REQUIRED'));
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });
    it('lets a manual Git update replace a handed-off waiting automatic operation', async () => {
      const done = deferred();
      const waiting = maintenance.deferredUpdate.request();
      appUpdater.updateApp.mockResolvedValueOnce({ success: true, selfUpdateStarted: true,
        supervisorPid: waiting.ownerPid, completion: done.promise, steps: [] })
        .mockResolvedValueOnce({ success: true, steps: [] });
      const client = connect(bus);
      try {
        await client.fire('app:update', { appId: PORTOS_APP_ID });
        expect(appUpdater.updateApp).toHaveBeenCalledTimes(1);
        await client.fire('app:update', { appId: PORTOS_APP_ID, acknowledgeInterruption: true });
        expect(appUpdater.updateApp).toHaveBeenCalledTimes(2);
        expect(client.events('app:update:error')).toHaveLength(0);
        done.resolve({ success: false, superseded: true });
      } finally { done.resolve({ success: false }); maintenance.deferredUpdate.finish(waiting.id, false); }
    });
    it('reports a successful handoff despite a history failure and removes its row when the updater exits', async () => {
      const done = deferred();
      const { maintenance } = await import('../lib/maintenanceAdmission.js');
      appUpdater.updateApp.mockResolvedValue({ success: true, selfUpdateStarted: true, supervisorPid: 12345,
        completion: done.promise, steps: [] });
      logAction.mockRejectedValueOnce(new Error('history unavailable'));
      const client = connect(bus);
      await client.fire('app:update', { appId: 'app-a' });
      expect(client.events('app:update:error')).toHaveLength(0);
      expect(maintenance.operations().filter(op => op.kind === 'app-operation')).toEqual([]);
      expect(client.last('app:operations:active').payload.operations).toHaveLength(1);
      done.resolve({ success: false });
      await vi.waitFor(() => expect(client.last('app:operations:active').payload.operations).toEqual([]));
    });
    it('keeps the operation live and reports no completion once update.sh owns the restart', async () => {
      // update.sh pm2-deletes THIS process partway through, so appUpdater
      // returns as soon as the detached script is launched. Reporting the
      // operation "complete" here would clear the Git tab's progress row while
      // the script is still running, and clearing the operation would drop the
      // remaining STEP: frames on the floor — which is the "Stopping PortOS
      // apps..." freeze this handoff exists to fix.
      appUpdater.updateApp.mockResolvedValue({
        success: true,
        selfUpdateStarted: true,
        supervisorPid: 12345,
        steps: [{ step: 'git-pull', success: true }, { step: 'app-update', success: true }],
      });
      const client = connect(bus);

      await client.fire('app:update', { appId: 'app-a' });

      expect(client.events('app:update:complete')).toHaveLength(0);
      expect(client.events('app:update:error')).toHaveLength(0);
      // The launch itself succeeded, so the ledger records it rather than
      // waiting for a completion that will never arrive.
      expect(logAction).toHaveBeenCalledWith(
        'update', 'app-a', 'Example App A',
        { steps: [{ step: 'git-pull', success: true }, { step: 'app-update', success: true }] },
        true, null,
      );
      expect(client.last('app:operations:active').payload.operations).toMatchObject([
        { appId: 'app-a', type: 'update' },
      ]);

      // Nothing ends this operation in production either — the process is
      // replaced. Without a process boundary the module state would leak into
      // every later test in the file.
      __resetAppOperations();
    });

    it('threads the PortOS preflight acknowledgements into the updater', async () => {
      // The launcher re-checks the image guard after taking the lock, so an
      // acknowledgement the user opted into here has to reach it or the retry
      // refuses again on the very guard they just acknowledged.
      appUpdater.updateApp.mockResolvedValue({ success: true, steps: [] });
      const client = connect(bus);

      await client.fire('app:update', {
        appId: 'app-a',
        acknowledgeFork: true,
        acknowledgePersistentMindImageBackup: true,
      });

      expect(appUpdater.updateApp).toHaveBeenCalledWith(
        APPS['app-a'],
        expect.any(Function),
        { syncFork: false,
        acknowledgeFork: true, acknowledgePersistentMindImageBackup: true },
      );
    });
  });

  describe('app:standardize through the shared flow', () => {
    it('backs up once and persists the parsed configuration when apply writes it', async () => {
      const metadata = {
        processes: [
          { name: 'example-api', ports: { api: 5570 } },
          { name: 'example-ui', ports: { devUi: 5571 } },
        ],
        pm2ProcessNames: ['example-api', 'example-ui'],
        uiPort: 5570,
        devUiPort: 5571,
        apiPort: 5570,
        pm2Home: '/srv/example/.pm2',
      };
      parseEcosystemFromPath.mockResolvedValueOnce({ processes: metadata.processes, pm2Home: metadata.pm2Home });
      pm2Standardizer.analyzeApp.mockResolvedValue({ success: true, proposedChanges: { processes: [{ name: 'proposed-name' }] } });
      pm2Standardizer.createGitBackup.mockResolvedValue({ success: true, branch: 'portos-backup-1' });
      pm2Standardizer.applyStandardization.mockResolvedValue({ success: true, filesModified: ['ecosystem.config.cjs'], filesPreserved: [] });
      const client = connect(bus);

      await client.fire('app:standardize', { appId: 'app-a' });

      expect(pm2Standardizer.createGitBackup).toHaveBeenCalledTimes(1);
      expect(pm2Standardizer.applyStandardization).toHaveBeenCalledWith(
        '/repos/shared', expect.anything(), expect.objectContaining({ skipBackup: true }),
      );
      expect(client.last('app:standardize:complete').payload).toEqual({
        appId: 'app-a',
        success: true,
        result: {
          backupBranch: 'portos-backup-1',
          filesModified: ['ecosystem.config.cjs'],
          filesPreserved: [],
          ...metadata,
        },
      });
      expect(appsService.updateApp).toHaveBeenCalledExactlyOnceWith('app-a', metadata);
      expect(appsService.notifyAppsChanged).toHaveBeenCalledExactlyOnceWith('standardize', 'app-a');
    });

    it('leaves registered metadata unchanged when apply preserves the config', async () => {
      pm2Standardizer.analyzeApp.mockResolvedValue({ success: true, proposedChanges: { processes: [{ name: 'proposed-name' }] } });
      pm2Standardizer.applyStandardization.mockResolvedValue({
        success: true, filesModified: [], filesPreserved: ['ecosystem.config.cjs'],
      });
      const client = connect(bus);

      await client.fire('app:standardize', { appId: 'app-a' });

      expect(client.last('app:standardize:complete').payload).toEqual({
        appId: 'app-a',
        success: true,
        result: { backupBranch: null, filesModified: [], filesPreserved: ['ecosystem.config.cjs'] },
      });
      expect(parseEcosystemFromPath).not.toHaveBeenCalled();
      expect(appsService.updateApp).not.toHaveBeenCalled();
      expect(appsService.notifyAppsChanged).not.toHaveBeenCalled();
    });

    it('reports a dirty worktree as a failed backup step and never applies', async () => {
      pm2Standardizer.analyzeApp.mockResolvedValue({ success: true, proposedChanges: { processes: [] } });
      pm2Standardizer.createGitBackup.mockResolvedValue({
        success: false,
        code: 'DIRTY_WORKTREE',
        reason: 'Working tree has uncommitted changes',
      });
      const client = connect(bus);

      await client.fire('app:standardize', { appId: 'app-a' });

      expect(client.events('app:standardize:step').map((e) => [e.payload.step, e.payload.status])).toEqual([
        ['analyze', 'running'],
        ['analyze', 'done'],
        ['backup', 'running'],
        ['backup', 'error'],
      ]);
      expect(client.last('app:standardize:error').payload).toEqual({
        appId: 'app-a',
        message: 'Working tree has uncommitted changes',
      });
      expect(pm2Standardizer.applyStandardization).not.toHaveBeenCalled();
      expect(client.events('app:standardize:complete')).toHaveLength(0);
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });
  });

  describe('failure recovery', () => {
    it('records a failed update in the ledger, broadcasts the change, and clears the operation', async () => {
      appUpdater.updateApp.mockRejectedValue(Object.assign(new Error('git pull failed'), { context: { token: 'do-not-export' } }));
      const client = connect(bus);

      await client.fire('app:update', { appId: 'app-a' });

      // `code` is always on the envelope — null for a plain failure, set for a
      // refusal the panel can offer an acknowledgement for.
      expect(client.last('app:update:error').payload).toEqual({ appId: 'app-a', code: null, message: 'git pull failed' });
      // A thrown update still gets a history row rather than vanishing from it.
      expect(logAction).toHaveBeenCalledWith('update', 'app-a', 'Example App A', { steps: [] }, false, 'git pull failed');
      expect(appsService.notifyAppsChanged).toHaveBeenCalledWith('update', 'app-a');
      // No success/complete frame may follow the failure.
      expect(client.events('app:update:complete')).toHaveLength(0);
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });

    it.each([
      { credential: 'oauth', command: 'gh auth refresh -h ghe.example.com -s workflow', refreshable: true },
      { credential: 'personal-access-token', command: null, refreshable: false },
      { credential: 'oauth', command: 'gh auth refresh -h ghe.example.com -s workflow', refreshable: false },
    ])('preserves bounded scope repair and progress for a refused combined update ($credential, $refreshable)', async (guidance) => {
      const context = { host: 'ghe.example.com', scopes: ['workflow'], ...guidance };
      appUpdater.updateApp.mockImplementation(async (_app, emit) => {
        emit('fork-sync', 'running', 'Syncing fork');
        throw Object.assign(new Error('workflow scope missing'), {
          code: 'FORGE_TOKEN_SCOPE_MISSING', context: { ...context, token: 'do-not-export', raw: { private: true } },
        });
      });
      const client = connect(bus);
      await client.fire('app:update', { appId: 'app-a', syncFork: true });
      expect(appUpdater.updateApp).toHaveBeenCalledWith(APPS['app-a'], expect.any(Function), expect.objectContaining({ syncFork: true }));
      expect(client.last('app:update:error').payload).toEqual({
        appId: 'app-a', code: 'FORGE_TOKEN_SCOPE_MISSING', message: 'workflow scope missing', context,
      });
      expect(logAction).toHaveBeenCalledWith('update', 'app-a', 'Example App A', {
        steps: [expect.objectContaining({ step: 'fork-sync', message: 'Syncing fork' })],
        errorCode: 'FORGE_TOKEN_SCOPE_MISSING', errorContext: context,
      }, false, 'workflow scope missing');
      expect(client.events('app:update:complete')).toHaveLength(0);
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });

    it('withholds malformed or oversized scope context from failed operation events and history', async () => {
      for (const context of [
        { host: 'ghe.example.com', scopes: 'workflow' },
        { host: 'ghe.example.com', scopes: ['workflow'], command: 'x'.repeat(1025) },
      ]) {
        appUpdater.updateApp.mockRejectedValue(Object.assign(new Error('scope missing'), { code: 'FORGE_TOKEN_SCOPE_MISSING', context }));
        const client = connect(bus);
        await client.fire('app:update', { appId: 'app-a', syncFork: true });
        expect(client.last('app:update:error').payload).toEqual({ appId: 'app-a', code: 'FORGE_TOKEN_SCOPE_MISSING', message: 'scope missing' });
        expect(logAction).toHaveBeenLastCalledWith('update', 'app-a', 'Example App A', { steps: [] }, false, 'scope missing');
      }
    });

    it('surfaces a standardize analyze failure as an error step and never reaches apply', async () => {
      pm2Standardizer.analyzeApp.mockRejectedValue(new Error('LLM provider unavailable'));
      const client = connect(bus);

      await client.fire('app:standardize', { appId: 'app-a' });

      expect(client.events('app:standardize:step').map((e) => [e.payload.step, e.payload.status])).toEqual([
        ['analyze', 'running'],
        ['analyze', 'error'],
      ]);
      expect(client.last('app:standardize:error').payload).toEqual({
        appId: 'app-a',
        message: 'LLM provider unavailable',
      });
      expect(pm2Standardizer.applyStandardization).not.toHaveBeenCalled();
      expect(client.events('app:standardize:complete')).toHaveLength(0);
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });

    it('leaves the app record untouched when standardize fails at the apply stage', async () => {
      pm2Standardizer.analyzeApp.mockResolvedValue({
        success: true,
        proposedChanges: { processes: [{ name: 'example-web' }] },
      });
      pm2Standardizer.applyStandardization.mockResolvedValue({ success: false, errors: ['ecosystem.config.cjs exists'] });
      const client = connect(bus);

      await client.fire('app:standardize', { appId: 'app-a' });

      expect(client.last('app:standardize:error').payload).toEqual({
        appId: 'app-a',
        message: 'ecosystem.config.cjs exists',
      });
      // pm2ProcessNames must not be persisted from a standardization that
      // never wrote the config those names describe.
      expect(appsService.updateApp).not.toHaveBeenCalled();
      expect(client.events('app:standardize:complete')).toHaveLength(0);
      expect(client.last('app:operations:active').payload.operations).toEqual([]);
    });
  });
});
