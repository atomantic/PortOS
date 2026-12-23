// Shared mocks for the socket.*.test.js suites. Importing this module registers
// the module mocks, so each suite imports it first, before any mocked module.
import { vi } from 'vitest';

// Preserve installed once-only listeners across Vitest's per-test mock-call
// clearing, just as the process-wide event buses retain their subscriptions.
const queueListeners = vi.hoisted(() => ({ cos: [], review: [], brain: [], twin: [], errors: [] }));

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

// Build a minimal fake socket with per-event handler capture
export function makeSocket(id = 'sock-1') {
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
export function makeIo({ deliverBroadcasts = false } = {}) {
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

export { queueListeners, processHandlers };
