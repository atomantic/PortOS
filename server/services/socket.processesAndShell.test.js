
import { authEvents, } from './auth.js';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';

// Preserve installed once-only listeners across Vitest's per-test mock-call
// clearing, just as the process-wide event buses retain their subscriptions.
const queueListeners = vi.hoisted(() => ({ cos: [], review: [], brain: [], twin: [], errors: [] }));

/**
 * Tests for socket.js initSocket behavior.
 *
 * Strategy: mock all heavy imports at the system boundary (PM2, file I/O,
 * external services) so we can call the real initSocket and verify its
 * subscription / broadcast / disconnect behavior through observable socket events.
 */

vi.mock('./pm2.js', () => ({
  spawnPm2: vi.fn(() => ({ stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, on: vi.fn(), kill: vi.fn() })),
  buildEnv: vi.fn((pm2Home) => ({ PATH: '/usr/bin', ...(pm2Home ? { PM2_HOME: pm2Home } : {}) }))
}));
vi.mock('./streamingDetect.js', () => ({ streamDetection: vi.fn() }));
vi.mock('./cos/cosEvents.js', () => ({ cosEvents: { on: vi.fn((...args) => queueListeners.cos.push(args)) }, emitLog: vi.fn() }));
vi.mock('./socket/appsEvents.js', () => ({ appsEvents: { on: vi.fn() } }));
vi.mock('./apps.js', () => ({ appsEvents: { on: vi.fn() }, getAppById: vi.fn(), notifyAppsChanged: vi.fn(), updateApp: vi.fn() }));
vi.mock('./appProcessStatus.js', () => ({ resolvePm2HomeForProcess: vi.fn() }));
const processHandlers = vi.hoisted(() => ({ register: vi.fn((socket) => socket.on('processes:subscribe', vi.fn())) }));
vi.mock('../sockets/processes.js', () => ({ registerProcessHandlers: processHandlers.register }));
// logAction appends to the real history file — mock it or this suite writes to data/.
vi.mock('./history.js', () => ({ logAction: vi.fn(async () => {}) }));
vi.mock('../lib/errorHandler.js', async (importOriginal) => ({
  ...(await importOriginal()),
  errorEvents: { on: vi.fn((...args) => queueListeners.errors.push(args)) },
}));
vi.mock('./autoFixer.js', () => ({ handleErrorRecovery: vi.fn() }));
vi.mock('./pm2Standardizer.js', () => ({ analyzeApp: vi.fn(), createGitBackup: vi.fn(), applyStandardization: vi.fn(), runStandardizeFlow: vi.fn(), standardizeRefusalFor: vi.fn(() => null) }));
vi.mock('./socket/notificationEvents.js', () => ({ notificationEvents: { on: vi.fn() } }));
vi.mock('./notifications.js', () => ({ notificationEvents: { on: vi.fn() }, getNotifications: vi.fn(async () => []) }));
vi.mock('./socket/updateEvents.js', () => ({ updateEvents: { on: vi.fn() } }));
// Pin the bundle hash so the assertion does not depend on whether a dist
// happens to exist in the checkout the suite runs from.
vi.mock('../lib/buildId.js', () => ({ getBuildId: vi.fn(() => 'test-build-id') }));
vi.mock('./digitalTwin/digitalTwinEvents.js', () => ({ digitalTwinEvents: { on: vi.fn((...args) => queueListeners.twin.push(args)) } }));
vi.mock('./brain/brainEvents.js', () => ({ BRAIN_ENTITY_TYPES: ['links', 'inbox', 'memories'], brainEvents: { on: vi.fn((...args) => queueListeners.brain.push(args)) } }));
vi.mock('./instanceEvents.js', async () => ({ instanceEvents: new (await import('node:events')).EventEmitter() }));
vi.mock('./auth.js', async (importActual) => ({
  ...(await importActual()),
  isAuthEnabled: vi.fn(async () => false),
  verifyRequestSession: vi.fn(async () => false),
}));
vi.mock('./authGate.js', async (importActual) => ({ ...(await importActual()), verifyPeerToken: vi.fn(async () => null) }));
vi.mock('./tailcatPeer.js', () => ({ attachTailcatForwardsToPeers: vi.fn(async (peers) => peers) }));
vi.mock('./reviewEvents.js', () => ({ reviewEvents: { on: vi.fn((...args) => queueListeners.review.push(args)), emit: vi.fn() } }));
vi.mock('./socket/loopEvents.js', () => ({ loopEvents: { on: vi.fn() } }));
vi.mock('./shell.js', () => ({
  createShellSession: vi.fn(),
  submitToSession: vi.fn(),
  attachSession: vi.fn(),
  subscribeSessionList: vi.fn(),
  listAllSessions: vi.fn(() => []),
  writeToSession: vi.fn(),
  changeSessionDirectory: vi.fn(() => true),
  getSession: vi.fn(() => null),
  resizeSession: vi.fn(),
  killSession: vi.fn(),
  unsubscribeSessionList: vi.fn(),
  detachSocketSessions: vi.fn(() => 0)
}));
// The shell:start provider-launch path resolves a stored provider. Mock the
// service (not lib/tuiShellLaunch.js) so the REAL command+env resolution runs.
vi.mock('./provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../lib/socketValidation.js', async (importOriginal) => {
  const actual = await importOriginal();
  const boundedEvents = new Set(['detect:start', 'logs:subscribe', 'logs:unsubscribe', 'error:recover']);
  return {
    ...actual,
    validateSocketData: vi.fn((schema, data, socket, event) =>
      boundedEvents.has(event) ? actual.validateSocketData(schema, data, socket, event) : data),
  };
});
vi.mock('./appUpdater.js', () => ({ updateApp: vi.fn() }));
vi.mock('./eidoverse/eidoverseResidentOwnerGrant.js', () => ({
  reconcileResidentIfEnabled: vi.fn(async () => ({ enrollment: { status: 'already' }, grant: { status: 'granted' } })),
}));
vi.mock('./appDeployer.js', () => ({ hasDeployScript: vi.fn(), deployApp: vi.fn(), runDeployFlow: vi.fn(), cancelDeploy: vi.fn() }));
vi.mock('../sockets/voice.js', () => ({ registerVoiceHandlers: vi.fn() }));

import { initSocket } from './socket.js';
import { lazySocketRegistrars } from './socket/lazySocketRegistrars.js';
import { spawnPm2 } from './pm2.js';
import { getAppById, notifyAppsChanged } from './apps.js';
import { resolvePm2HomeForProcess } from './appProcessStatus.js';
import { logAction } from './history.js';
import { detachSocketSessions } from './shell.js';
import * as shellService from './shell.js';
import { getProviderById } from './provider/providers.js';
import { updateApp as runAppUpdate } from './appUpdater.js';
import { reconcileResidentIfEnabled } from './eidoverse/eidoverseResidentOwnerGrant.js';
import { analyzeApp, standardizeRefusalFor } from './pm2Standardizer.js';
import { registerVoiceHandlers } from '../sockets/voice.js';

// Build a minimal fake socket with per-event handler capture
function makeSocket(id = 'sock-1') {
  const handlers = {};
  const emitted = [];
  return {
    id,
    connected: true,
    handlers,
    emitted,
    on(event, fn) { handlers[event] = fn; },
    emit(event, ...args) { emitted.push([event, ...args]); },
    removeAllListeners: vi.fn(),
    setMaxListeners: vi.fn(),
    join(room) { this.rooms.add(room); },
    rooms: new Set(),
    // A local operator socket as socketAuthGate marks it.
    data: { portosOperator: true },
    handshake: { headers: {} }
  };
}

// Build a minimal fake io that captures the connection handler. Broadcasts
// honor `to`/`except` room selection like Socket.IO.
function makeIo({ deliverBroadcasts = false } = {}) {
  let connectionHandler = null;
  const emitted = [];
  const targeted = [];
  const sockets = [];
  const select = (rooms, excluded) => ({
    to: (room) => select([...rooms, room], excluded),
    except: (room) => select(rooms, [...excluded, room]),
    emit(event, ...args) {
      for (const room of rooms) targeted.push([event, room]);
      emitted.push([event, ...args]);
      for (const socket of sockets) {
        const included = rooms.length === 0 || rooms.some(room => socket.rooms.has(room));
        if (included && !excluded.some(room => socket.rooms.has(room))) socket.emit(event, ...args);
      }
    },
  });
  return {
    connectionHandler: () => connectionHandler,
    emit: (event, ...args) => select([], []).emit(event, ...args),
    to: (room) => select([room], []),
    except: (room) => select([], [room]),
    targeted,
    emitted,
    on(event, fn) {
      if (event === 'connection') connectionHandler = fn;
    },
    connect(socket) {
      if (deliverBroadcasts) sockets.push(socket);
      if (connectionHandler) connectionHandler(socket);
    }
  };
}


describe('socket.js — initSocket', () => {

  let io;

  // These suites drive the per-feature handlers directly on a fake socket, so load the lazy registrars once;
  // lazySocketRegistrars.test.js covers the first-event path.
  beforeAll(() => Promise.all(lazySocketRegistrars.map((registrar) => registrar.preload())));
  const createdSockets = [];

  afterEach(() => {
    for (const s of createdSockets) {
      if (s.handlers['disconnect']) s.handlers['disconnect']();
    }
    createdSockets.length = 0;
    authEvents.removeAllListeners('sessions:revoked-all');
    authEvents.removeAllListeners('sessions:revoked');
  });




  beforeEach(() => {
    vi.mocked(detachSocketSessions).mockClear();
    vi.mocked(registerVoiceHandlers).mockClear();
    io = makeIo();
    initSocket(io);
  });




  // ===========================================================================
  // logs:subscribe — PM2_HOME resolution (issue #2991)
  //
  // An app running in its OWN PM2 instance keeps its logs in a separate home.
  // Spawning `pm2 logs` against the default home would tail nothing at all, so
  // the desktop launch-progress panel would sit empty while the game builds —
  // exactly the "reads as hung" failure the panel exists to prevent.
  // ===========================================================================
  describe('logs:subscribe PM2_HOME resolution', () => {
    beforeEach(() => {
      vi.mocked(spawnPm2).mockClear();
      vi.mocked(getAppById).mockReset();
      vi.mocked(resolvePm2HomeForProcess).mockReset();
      vi.mocked(resolvePm2HomeForProcess).mockResolvedValue(null);
    });

    it('streams from the default home when the process resolver finds no custom home', async () => {
      const socket = makeSocket('logs-default');
      io.connect(socket);
      vi.mocked(resolvePm2HomeForProcess).mockResolvedValue(null);

      await socket.handlers['logs:subscribe']({ processName: 'portos-server', lines: 100 });

      expect(getAppById).not.toHaveBeenCalled();
      expect(resolvePm2HomeForProcess).toHaveBeenCalledWith('portos-server');
      // buildEnv(null) is the default-home env — no PM2_HOME override.
      const [, opts] = vi.mocked(spawnPm2).mock.calls[0];
      expect(opts.env.PM2_HOME).toBeUndefined();
    });

    it('uses the process resolver for a custom home when no appId is supplied', async () => {
      const socket = makeSocket('logs-resolved-home');
      io.connect(socket);
      vi.mocked(resolvePm2HomeForProcess).mockResolvedValue('/tmp/example-pm2');

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 200 });

      expect(getAppById).not.toHaveBeenCalled();
      expect(resolvePm2HomeForProcess).toHaveBeenCalledWith('game');
      const [, opts] = vi.mocked(spawnPm2).mock.calls[0];
      expect(opts.env.PM2_HOME).toBe('/tmp/example-pm2');
    });

    it("streams from the app's custom PM2_HOME when it has one", async () => {
      const socket = makeSocket('logs-custom-home');
      io.connect(socket);
      vi.mocked(getAppById).mockResolvedValue({ id: 'app-1', pm2Home: '/opt/example/.pm2' });

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 200, appId: 'app-1' });

      expect(getAppById).toHaveBeenCalledWith('app-1');
      expect(resolvePm2HomeForProcess).not.toHaveBeenCalled();
      const [args, opts] = vi.mocked(spawnPm2).mock.calls[0];
      expect(args).toEqual(['logs', 'game', '--raw', '--lines', '200']);
      expect(opts.env.PM2_HOME).toBe('/opt/example/.pm2');
    });

    // The handler's try/catch exists so a synchronous throw can't become a
    // process-killing unhandled rejection. But the client's logs:error
    // listener (client/src/hooks/useProcessLogs.js) drops any event whose
    // processName doesn't match the panel's, so an error emitted without it
    // is invisible and the panel just hangs — the failure the catch was
    // added to prevent, in a quieter form.
    it('reports the failing process name when the log stream throws', async () => {
      const socket = makeSocket('logs-spawn-throws');
      io.connect(socket);
      vi.mocked(spawnPm2).mockImplementationOnce(() => { throw new Error('pm2 missing'); });

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 100 });

      const err = socket.emitted.find(([event]) => event === 'logs:error');
      expect(err).toBeDefined();
      expect(err[1]).toEqual({ error: 'pm2 missing', processName: 'game' });
    });

    it('falls back to the default home for an app with no custom home', async () => {
      const socket = makeSocket('logs-no-custom-home');
      io.connect(socket);
      vi.mocked(getAppById).mockResolvedValue({ id: 'app-1', pm2Home: null });

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 200, appId: 'app-1' });

      const [, opts] = vi.mocked(spawnPm2).mock.calls[0];
      expect(opts.env.PM2_HOME).toBeUndefined();
    });

    it('rejects the subscription when the app lookup fails rather than guessing a home', async () => {
      const socket = makeSocket('logs-lookup-fails');
      io.connect(socket);
      vi.mocked(getAppById).mockRejectedValue(new Error('registry unreadable'));

      // Runs outside the Express lifecycle — an unhandled rejection here would
      // take the process down, so the handler reports a correlated error.
      await expect(
        socket.handlers['logs:subscribe']({ processName: 'game', lines: 200, appId: 'app-1' })
      ).resolves.toBeUndefined();

      expect(socket.emitted).toContainEqual([
        'logs:error',
        { error: 'Unable to resolve PM2 home for game', processName: 'game' },
      ]);
      expect(vi.mocked(spawnPm2)).not.toHaveBeenCalled();
    });

    it('does not spawn an orphan stream when the socket disconnected mid-lookup', async () => {
      const socket = makeSocket('logs-disconnected');
      io.connect(socket);
      vi.mocked(getAppById).mockImplementation(async () => {
        // The socket drops while the registry read is in flight.
        socket.disconnected = true;
        return { id: 'app-1', pm2Home: '/opt/example/.pm2' };
      });

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 200, appId: 'app-1' });

      expect(vi.mocked(spawnPm2)).not.toHaveBeenCalled();
    });

    it('does not spawn an orphan stream when unsubscribe lands mid-lookup', async () => {
      // The cancellation case an `activeStreams.has()` check gets exactly wrong:
      // the unsubscribe's cleanupStream leaves the slot EMPTY, so an occupancy
      // check reads "free" and the stale handler spawns a `pm2 logs` that no
      // later cleanup will ever find to kill.
      const socket = makeSocket('logs-unsub-midlookup');
      io.connect(socket);
      vi.mocked(getAppById).mockImplementation(async () => {
        socket.handlers['logs:unsubscribe']({ processName: 'game' });
        return { id: 'app-1', pm2Home: '/opt/example/.pm2' };
      });

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 200, appId: 'app-1' });

      expect(vi.mocked(spawnPm2)).not.toHaveBeenCalled();
    });

    it('lets the NEWER of two overlapping subscribes for the same process win', async () => {
      // The opposite failure of the same check: with two subscribes in flight the
      // older one can fill the slot first, so an occupancy check makes the NEWER
      // one bail — and its client never gets `logs:subscribed`, leaving the panel
      // stuck on "Connecting to log stream…" forever.
      const socket = makeSocket('logs-overlapping');
      io.connect(socket);
      const gates = [];
      vi.mocked(getAppById).mockImplementation(
        () => new Promise(resolve => gates.push(() => resolve({ id: 'app-1', pm2Home: null })))
      );

      const first = socket.handlers['logs:subscribe']({ processName: 'game', lines: 100, appId: 'app-1' });
      const second = socket.handlers['logs:subscribe']({ processName: 'game', lines: 100, appId: 'app-1' });
      // Resolve them out of order: the older lookup finishes last.
      gates[1]();
      gates[0]();
      await Promise.all([first, second]);

      expect(vi.mocked(spawnPm2)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(spawnPm2).mock.calls[0][0]).toEqual(['logs', 'game', '--raw', '--lines', '100']);
      const subscribed = socket.emitted.filter(([ev]) => ev === 'logs:subscribed');
      expect(subscribed).toHaveLength(1);
      expect(subscribed[0][1].processName).toBe('game');
    });

    it('keeps different process streams active and unsubscribes only the named process', async () => {
      const socket = makeSocket('logs-multiplexed');
      io.connect(socket);

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 100 });
      await socket.handlers['logs:subscribe']({ processName: 'portos-server', lines: 100 });

      const gameStream = vi.mocked(spawnPm2).mock.results[0].value;
      const serverStream = vi.mocked(spawnPm2).mock.results[1].value;
      expect(vi.mocked(spawnPm2)).toHaveBeenCalledTimes(2);
      expect(gameStream.kill).not.toHaveBeenCalled();

      socket.handlers['logs:unsubscribe']({ processName: 'game' });

      expect(gameStream.kill).toHaveBeenCalledWith('SIGTERM');
      expect(serverStream.kill).not.toHaveBeenCalled();
      expect(socket.emitted).toContainEqual(['logs:unsubscribed', { processName: 'game' }]);
    });

    it('keeps a replacement registered when its predecessor closes asynchronously', async () => {
      const socket = makeSocket('logs-stale-close');
      io.connect(socket);

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 100 });
      const predecessor = vi.mocked(spawnPm2).mock.results[0].value;
      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 100 });
      const replacement = vi.mocked(spawnPm2).mock.results[1].value;
      const onClose = predecessor.on.mock.calls.find(([event]) => event === 'close')[1];

      onClose(0);
      socket.handlers['logs:unsubscribe']({ processName: 'game' });

      expect(predecessor.kill).toHaveBeenCalledWith('SIGTERM');
      expect(replacement.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('reaps every process stream when its socket disconnects', async () => {
      const socket = makeSocket('logs-disconnect-sweep');
      io.connect(socket);

      await socket.handlers['logs:subscribe']({ processName: 'game', lines: 100 });
      await socket.handlers['logs:subscribe']({ processName: 'portos-server', lines: 100 });
      const gameStream = vi.mocked(spawnPm2).mock.results[0].value;
      const serverStream = vi.mocked(spawnPm2).mock.results[1].value;

      socket.handlers.disconnect();

      expect(gameStream.kill).toHaveBeenCalledWith('SIGTERM');
      expect(serverStream.kill).toHaveBeenCalledWith('SIGTERM');
    });
  });

  // ===========================================================================
  // app:update — server-held in-flight set (#3435)
  // ===========================================================================
  describe('app operations in-flight set', () => {
    const APP = { id: 'app-1', name: 'Example App', repoPath: '/srv/example-app' };
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    beforeEach(() => {
      vi.mocked(getAppById).mockResolvedValue(APP);
    });

    it.each([
      ['https://portos.example', 'same-origin', true],
      ['https://other.example', 'cross-site', false],
      ['https://other.example', 'same-origin', false],
    ])('uses a Worlds cookie only from the same-origin handshake (%s)', async (origin, fetchSite, accepted) => {
      vi.mocked(getAppById).mockResolvedValue({ ...APP, pm2ProcessNames: ['eidoverse-worlds'] });
      const socket = makeSocket('world-owner-update');
      const worldSession = 'a'.repeat(64);
      Object.assign(socket.handshake.headers, { origin, host: 'portos.example', 'sec-fetch-site': fetchSite, cookie: `ew_sess=${worldSession}` });
      io.connect(socket);
      vi.mocked(runAppUpdate).mockResolvedValueOnce({ success: true, steps: [] });
      await socket.handlers['app:update']({ appId: APP.id, eidoverseSession: 'b'.repeat(64) });
      expect(vi.mocked(runAppUpdate).mock.calls.at(-1)[2].eidoverseSession).toBe(accepted ? worldSession : undefined);
      expect(JSON.stringify(io.emitted)).not.toContain(worldSession);
    });

    it('sets up the resident after a successful Eidoverse update, and never on a mere connect', async () => {
      vi.mocked(getAppById).mockResolvedValue({ ...APP, pm2ProcessNames: ['eidoverse-worlds'] });
      vi.mocked(reconcileResidentIfEnabled).mockClear();
      const socket = makeSocket('eidoverse-update-no-session');
      vi.mocked(runAppUpdate).mockResolvedValueOnce({ success: true, steps: [] });
      Object.assign(socket.handshake.headers, { origin: 'https://portos.example', host: 'portos.example', cookie: `ew_sess=${'a'.repeat(64)}` });
      io.connect(socket);
      await flush();
      expect(reconcileResidentIfEnabled).not.toHaveBeenCalled();
      await socket.handlers['app:update']({ appId: APP.id });
      await flush();
      expect(reconcileResidentIfEnabled).toHaveBeenCalledExactlyOnceWith({ waitMs: 30_000 });
    });

    it('does not set up the resident after a failed or unrelated update', async () => {
      vi.mocked(reconcileResidentIfEnabled).mockClear();
      const socket = makeSocket('unrelated-update');
      io.connect(socket);
      vi.mocked(runAppUpdate).mockResolvedValueOnce({ success: true, steps: [] });
      await socket.handlers['app:update']({ appId: APP.id });
      vi.mocked(getAppById).mockResolvedValue({ ...APP, pm2ProcessNames: ['eidoverse-worlds'] });
      vi.mocked(runAppUpdate).mockResolvedValueOnce({ success: false, steps: [{ step: 'git-pull', success: false }] });
      await socket.handlers['app:update']({ appId: APP.id });
      await flush();
      expect(reconcileResidentIfEnabled).not.toHaveBeenCalled();
    });

    it('rejects a second app:update for an app already updating, then frees the slot when it finishes', async () => {
      const socket = makeSocket('app-op-guard');
      io.connect(socket);

      let finishUpdate;
      vi.mocked(runAppUpdate).mockReturnValueOnce(new Promise(resolve => { finishUpdate = resolve; }));

      const running = socket.handlers['app:update']({ appId: APP.id });
      await flush();
      expect(vi.mocked(runAppUpdate)).toHaveBeenCalledTimes(1);

      // Second dispatch for the same app while the first is still running.
      await socket.handlers['app:update']({ appId: APP.id });
      const rejections = socket.emitted.filter(([ev, payload]) => ev === 'app:update:error' && /already running/.test(payload.message));
      expect(rejections).toHaveLength(1);
      expect(rejections[0][1].appId).toBe(APP.id);
      // Flagged as a refused dispatch, not a failure of the run in flight.
      expect(rejections[0][1].duplicate).toBe(true);
      // The first run is untouched — no second updateApp call.
      expect(vi.mocked(runAppUpdate)).toHaveBeenCalledTimes(1);

      finishUpdate({ success: true, steps: [] });
      await running;
      await flush();

      // Slot released: the completion broadcast is followed by an empty set.
      expect(io.emitted.some(([ev, payload]) => ev === 'app:update:complete' && payload.appId === APP.id)).toBe(true);
      const activeBroadcasts = io.emitted.filter(([ev]) => ev === 'app:operations:active');
      expect(activeBroadcasts.at(-1)[1].operations).toEqual([]);

      // …and a fresh dispatch is accepted again.
      vi.mocked(runAppUpdate).mockResolvedValueOnce({ success: true, steps: [] });
      await socket.handlers['app:update']({ appId: APP.id, syncFork: true });
      await flush();
      expect(vi.mocked(runAppUpdate)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(runAppUpdate).mock.calls.at(-1)[2]).toEqual({
        syncFork: true, acknowledgeFork: false, acknowledgePersistentMindImageBackup: false,
      });
    });

    // The HTTP route that used to own these two calls is gone; the socket is the
    // only update path, so it has to write the ledger row and fan out the
    // apps-changed broadcast itself.
    it('records a successful update in the action ledger and notifies apps-changed', async () => {
      const socket = makeSocket('app-op-ledger');
      io.connect(socket);

      vi.mocked(runAppUpdate).mockResolvedValueOnce({ success: true, steps: [{ step: 'pull' }] });
      await socket.handlers['app:update']({ appId: APP.id });
      await flush();

      expect(vi.mocked(logAction)).toHaveBeenCalledWith(
        'update', APP.id, APP.name, { steps: [{ step: 'pull' }] }, true, null,
      );
      expect(vi.mocked(notifyAppsChanged)).toHaveBeenCalledWith('update', APP.id);
    });

    it('still writes a ledger row when the update throws, flagged unsuccessful', async () => {
      const socket = makeSocket('app-op-ledger-fail');
      io.connect(socket);

      vi.mocked(runAppUpdate).mockRejectedValueOnce(new Error('pull failed'));
      await socket.handlers['app:update']({ appId: APP.id });
      await flush();

      expect(vi.mocked(logAction)).toHaveBeenCalledWith(
        'update', APP.id, APP.name, { steps: [] }, false, 'pull failed',
      );
    });

    it('records a failed restart without logging update completion', async () => {
      const socket = makeSocket('app-op-restart-fail');
      io.connect(socket);
      const steps = [{ step: 'restart', success: false, message: 'example-api: PM2 reports errored. Last PM2 error: missing dependency' }];
      vi.mocked(runAppUpdate).mockResolvedValueOnce({ success: false, steps });
      const log = vi.spyOn(console, 'log');
      try {
        await socket.handlers['app:update']({ appId: APP.id });
        await flush();

        expect(vi.mocked(logAction)).toHaveBeenCalledWith('update', APP.id, APP.name, { steps }, false, steps[0].message);
        expect(log).not.toHaveBeenCalledWith(`✅ Update complete for ${APP.name}`);
      } finally {
        log.mockRestore();
      }
    });

    it('blocks a second app record that points at the same checkout', async () => {
      const socket = makeSocket('app-op-alias');
      io.connect(socket);

      let finishUpdate;
      vi.mocked(runAppUpdate).mockReturnValueOnce(new Promise(resolve => { finishUpdate = resolve; }));
      const running = socket.handlers['app:update']({ appId: APP.id });
      await flush();

      // A different app id, same repoPath — the resource being rebuilt is shared.
      vi.mocked(getAppById).mockResolvedValueOnce({ id: 'app-2', name: 'Alias App', repoPath: APP.repoPath });
      await socket.handlers['app:standardize']({ appId: 'app-2' });

      expect(socket.emitted.some(([ev, payload]) => (
        ev === 'app:standardize:error' && payload.duplicate === true && payload.message.includes(APP.name)
      ))).toBe(true);

      finishUpdate({ success: true, steps: [] });
      await running;
      await flush();
    });

    it('refuses to standardize an app the standardizer rejects, before any analysis runs', async () => {
      // Standardizing rewrites the target repo (writes ecosystem.config.cjs), so
      // the precondition is enforced here — not left to the button being hidden.
      const socket = makeSocket('app-op-refusal');
      io.connect(socket);

      vi.mocked(getAppById).mockResolvedValueOnce({ id: 'app-ios', name: 'iOS App', type: 'ios-native', repoPath: '/srv/ios-app' });
      vi.mocked(standardizeRefusalFor).mockReturnValueOnce('ios-native apps are not run under PM2');

      await socket.handlers['app:standardize']({ appId: 'app-ios' });
      await flush();

      expect(socket.emitted.some(([ev, payload]) => (
        ev === 'app:standardize:error' && payload.message.includes('not run under PM2')
      ))).toBe(true);
      expect(vi.mocked(analyzeApp)).not.toHaveBeenCalled();
    });

    it('buffers steps so a client that connects mid-operation rehydrates the log', async () => {
      const socket = makeSocket('app-op-buffer');
      io.connect(socket);

      let finishUpdate;
      vi.mocked(runAppUpdate).mockImplementationOnce((_app, emit) => new Promise(resolve => {
        emit('pull', 'running', 'Pulling latest…');
        finishUpdate = resolve;
      }));

      const running = socket.handlers['app:update']({ appId: APP.id });
      await flush();

      const latecomer = makeSocket('app-op-latecomer');
      io.connect(latecomer);
      const pushed = latecomer.emitted.filter(([ev]) => ev === 'app:operations:active').at(-1)[1];
      expect(pushed.operations).toHaveLength(1);
      expect(pushed.operations[0]).toMatchObject({ appId: APP.id, appName: APP.name, type: 'update' });
      // The wire payload names the run; the checkout path stays server-side.
      expect(pushed.operations[0].repoPath).toBeUndefined();
      expect(pushed.operations[0].steps).toEqual([
        expect.objectContaining({ appId: APP.id, step: 'pull', status: 'running' })
      ]);

      // The same set is available on demand for a page that mounts later.
      latecomer.emitted.length = 0;
      latecomer.handlers['app:operations:list']();
      expect(latecomer.emitted.at(-1)[1].operations).toHaveLength(1);

      finishUpdate({ success: true, steps: [] });
      await running;
      await flush();
    });
  });
  // ===========================================================================
  // shell:start — the AI Providers "Launch in Shell" path
  //
  // The client sends only a provider ID. The server resolves the command AND
  // the provider's env, because a TUI provider's backend lives in `envVars`:
  // a session started from a bare command line runs the right binary against
  // the vendor cloud instead of the local daemon the user configured. Those
  // values are secret besides, so they can never round-trip through the client.
  // ===========================================================================
  describe('shell:start provider launch', () => {
    const OLLAMA_TUI = {
      id: 'claude-ollama-tui',
      name: 'Claude Ollama TUI',
      type: 'tui',
      command: 'claude',
      args: [],
      ollamaBacked: true,
      defaultModel: 'qwen3:32b',
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
    };

    const start = async (payload) => {
      const socket = makeSocket('shell-launch');
      createdSockets.push(socket);
      io.connect(socket);
      await socket.handlers['shell:start'](payload);
      return socket;
    };

    beforeEach(() => {
      vi.mocked(shellService.createShellSession).mockClear().mockReturnValue('sess-1');
      vi.mocked(getProviderById).mockReset();
    });

    it('spawns the PTY with the provider env and types the resolved command', async () => {
      vi.mocked(getProviderById).mockResolvedValue(OLLAMA_TUI);

      const socket = await start({ providerId: 'claude-ollama-tui' });

      expect(socket.emitted).toContainEqual(['shell:started', { sessionId: 'sess-1' }]);
      const [, opts] = vi.mocked(shellService.createShellSession).mock.calls.at(-1);
      expect(opts.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:11434');
      expect(opts.initialCommand).toMatch(process.platform === 'win32' ? /^& 'claude' / : /^claude\b/);
      expect(opts.waitForPromptReady).toBe(true);
    });

    it('ignores a client-supplied command for a provider launch — the server owns it', async () => {
      vi.mocked(getProviderById).mockResolvedValue(OLLAMA_TUI);

      await start({ providerId: 'claude-ollama-tui', initialCommand: 'rm -rf /' });

      const [, opts] = vi.mocked(shellService.createShellSession).mock.calls.at(-1);
      expect(opts.initialCommand).not.toContain('rm -rf');
      expect(opts.initialCommand).toMatch(process.platform === 'win32' ? /^& 'claude' / : /^claude\b/);
      expect(opts.waitForPromptReady).toBe(true);
      expect(opts).not.toHaveProperty('exitWithCommand');
    });

    it('refuses a provider that is not a launchable TUI rather than opening a bare shell', async () => {
      vi.mocked(getProviderById).mockResolvedValue({ ...OLLAMA_TUI, type: 'api' });

      const socket = await start({ providerId: 'claude-ollama-tui' });

      expect(socket.emitted.some(([ev]) => ev === 'shell:error')).toBe(true);
      expect(shellService.createShellSession).not.toHaveBeenCalled();
    });

    it('refuses an unknown provider id', async () => {
      vi.mocked(getProviderById).mockResolvedValue(null);

      const socket = await start({ providerId: 'nope' });

      expect(socket.emitted.some(([ev]) => ev === 'shell:error')).toBe(true);
      expect(shellService.createShellSession).not.toHaveBeenCalled();
    });

    it('still supports a plain cwd/command start with no provider', async () => {
      await start({ cwd: '/tmp/app', initialCommand: 'claude' });

      expect(getProviderById).not.toHaveBeenCalled();
      const [, opts] = vi.mocked(shellService.createShellSession).mock.calls.at(-1);
      expect(opts.cwd).toBe('/tmp/app');
      expect(opts.env).toBeUndefined();
      expect(opts.initialCommand).toBe('claude');
      expect(opts.waitForPromptReady).toBe(true);
    });
  });

});
