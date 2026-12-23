import { jevEvents } from './jevEvents.js';
import { modelLifecycleEvents } from './modelLifecycleEvents.js';
import { meatspaceEvents, invalidateMeatspace } from './meatspace/meatspaceEvents.js';
import { dashboardEvents } from './dashboardEvents.js';
import { settingsEvents } from './settings.js';
import { emitRecordUpdated, emitRecordDeleted, emitRecordInvalidated } from './sharing/recordEvents.js';
import { writeOriginScope } from '../lib/writeOrigin.js';
import { fableLoomRunEvents } from './fableLoom/runEvents.js';
import { authEvents, } from './auth.js';
import { usageBackfillEvents } from './usage/usageBackfillEvents.js';
import { eidoverseWorldEvents } from './eidoverse/eidoverseWorldEvents.js';
import { layaMlxEvents } from './layaMlxEvents.js';
import { guardCandidateEvents } from './modelAbuseGuardCandidateEvents.js';
import { providerQuotaEvents } from './provider/providerQuotaEvents.js';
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
import { instanceEvents } from './instanceEvents.js';
vi.mock('./auth.js', async (importActual) => ({
  ...(await importActual()),
  isAuthEnabled: vi.fn(async () => false),
  verifyRequestSession: vi.fn(async () => false),
}));
vi.mock('./authGate.js', async (importActual) => ({ ...(await importActual()), verifyPeerToken: vi.fn(async () => null) }));
vi.mock('./tailcatPeer.js', () => ({ attachTailcatForwardsToPeers: vi.fn(async (peers) => peers) }));
import { attachTailcatForwardsToPeers } from './tailcatPeer.js';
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

import { COS_SOCKET_CONTRACTS } from '../lib/socketContracts/cos.js';
import { broadcastToCommandSubscribers, initSocket } from './socket.js';
import { lazySocketRegistrars } from './socket/lazySocketRegistrars.js';
import { spawnPm2 } from './pm2.js';
import { streamDetection } from './streamingDetect.js';
import { detachSocketSessions } from './shell.js';
import { handleErrorRecovery } from './autoFixer.js';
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


  it('coalesces environment changes into payload-free Mind visibility invalidations for subscribers', () => {
    vi.useFakeTimers();
    const subscriber = makeSocket('mind-subscriber');
    const outsider = makeSocket('mind-outsider');
    createdSockets.push(subscriber, outsider);
    io.connect(subscriber);
    io.connect(outsider);
    subscriber.handlers['cos:subscribe']();
    try {
      for (const name of ['config:changed', 'agent:spawned', 'agent:completed', 'health:check']) {
        queueListeners.cos.filter(([event]) => event === name).forEach(([, handler]) => handler({ privateContent: 'example private record' }));
      }
      vi.advanceTimersByTime(249);
      expect(subscriber.emitted.filter(([name]) => name === 'cos:mind:visibility')).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(subscriber.emitted.filter(([name]) => name === 'cos:mind:visibility')).toEqual([
        ['cos:mind:visibility', { invalidated: true }],
      ]);
      expect(outsider.emitted.filter(([name]) => name === 'cos:mind:visibility')).toEqual([]);
      subscriber.handlers['cos:unsubscribe']();
      queueListeners.cos.filter(([event]) => event === 'health:check').forEach(([, handler]) => handler({}));
      vi.advanceTimersByTime(60_000);
      expect(subscriber.emitted.filter(([name]) => name === 'cos:mind:visibility')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates peer sockets from operator cos events and global operator broadcasts', async () => {
    const operator = makeSocket('operator');
    const peer = makeSocket('peer');
    peer.data.portosAuthMethod = 'peer';
    createdSockets.push(operator, peer);
    io.connect(operator);
    io.connect(peer);
    operator.handlers['cos:subscribe']();
    peer.handlers['cos:subscribe']();
    expect(peer.rooms).toContain('peer-sockets');
    expect(peer.rooms).not.toContain('operator-sockets');
    expect(operator.rooms).toContain('operator-sockets');
    expect(operator.rooms).not.toContain('peer-sockets');
    io.emitted.length = 0;
    const emitCos = (name, payload) =>
      queueListeners.cos.filter(([event]) => event === name).forEach(([, handler]) => handler(payload));
    emitCos('memory:created', { id: 'example-memory' });
    emitCos('agent:spawned', { id: 'example-agent', metadata: {} });
    emitCos('agent:output', { agentId: 'example-agent', line: 'x' });
    await Promise.resolve();
    expect(operator.emitted.map(([n]) => n)).toEqual(expect.arrayContaining(['cos:memory:created', 'cos:agent:output']));
    expect(peer.emitted.map(([n]) => n).filter((n) => n.startsWith('cos:') && !n.endsWith(':subscribed')))
      .toEqual(['cos:agent:spawned', 'cos:agent:output']);
    queueListeners.brain.filter(([event]) => event === 'classified').forEach(([, handler]) => handler({ entryId: 'example' }));
    expect(io.emitted).toContainEqual(['brain:classified', { entryId: 'example' }]);
    expect(io.targeted).toContainEqual(['brain:classified', 'operator-sockets']);
  });

  it('delivers error recovery requests to operators while excluding paired peers', async () => {
    const deliveryIo = makeIo({ deliverBroadcasts: true });
    initSocket(deliveryIo);
    const operator = makeSocket('operator');
    const peer = makeSocket('peer');
    peer.data.portosAuthMethod = 'peer';
    createdSockets.push(operator, peer);
    deliveryIo.connect(operator);
    deliveryIo.connect(peer);
    expect(operator.emitted).toContainEqual(['app:operations:active', { operations: [] }]);
    expect(peer.emitted.some(([event]) => event === 'app:operations:active')).toBe(false);
    handleErrorRecovery.mockResolvedValueOnce({ id: 'example-task' });

    const request = { code: 'EXAMPLE_ERROR', context: { source: 'Example app' } };
    await operator.handlers['error:recover'](request);

    expect(operator.emitted).toContainEqual(['error:recover:requested', {
      ...request, taskId: 'example-task', timestamp: expect.any(Number),
    }]);
    expect(peer.emitted.some(([event]) => event === 'error:recover:requested')).toBe(false);
  });

  it.each([
    ['error:recover', { code: 'x'.repeat(201) }, 'error:recover:error'],
    ['error:recover', { code: 'EXAMPLE_ERROR', context: { note: 'é'.repeat(8192) } }, 'error:recover:error'],
    ['logs:subscribe', { processName: 'x'.repeat(201) }, 'logs:error'],
    ['logs:unsubscribe', { processName: 'x'.repeat(201) }, 'logs:error'],
    ['detect:start', { path: 'x'.repeat(4097) }, 'detect:complete'],
  ])('refuses over-limit %s input before any side effects', async (event, payload, errorEvent) => {
    const socket = makeSocket('operator');
    createdSockets.push(socket);
    io.connect(socket);
    vi.mocked(handleErrorRecovery).mockClear();
    vi.mocked(spawnPm2).mockClear();
    vi.mocked(streamDetection).mockClear();

    await socket.handlers[event](payload);

    const details = errorEvent === 'logs:error' ? { processName: '' } : {};
    expect(socket.emitted).toContainEqual([errorEvent, expect.objectContaining({ code: 'VALIDATION_ERROR', ...details })]);
    expect(handleErrorRecovery).not.toHaveBeenCalled();
    expect(spawnPm2).not.toHaveBeenCalled();
    expect(streamDetection).not.toHaveBeenCalled();
    expect(io.emitted.some(([name]) => name === 'error:recover:requested')).toBe(false);
  });

  it('invalidates active memories after approval/rejection only for CoS subscribers', () => {
    const subscriber = makeSocket('memory-subscriber');
    const outsider = makeSocket('memory-outsider');
    createdSockets.push(subscriber, outsider);
    io.connect(subscriber);
    io.connect(outsider);
    subscriber.handlers['cos:subscribe']();
    for (const event of ['memory:approved', 'memory:rejected']) {
      queueListeners.cos.filter(([name]) => name === event).forEach(([, handler]) =>
        handler({ id: 'example-memory', memory: { content: 'Example record body' } }));
    }
    expect(subscriber.emitted.filter(([name]) => name === 'cos:memory:updated')).toEqual([
      ['cos:memory:updated', { id: 'example-memory' }],
      ['cos:memory:updated', { id: 'example-memory' }],
    ]);
    expect(outsider.emitted.filter(([name]) => name === 'cos:memory:updated')).toEqual([]);
  });

  it('forwards model identity invalidations through the existing socket transport', () => {
    io.emitted.length = 0;
    modelLifecycleEvents.emit('image-to-3d:changed', { id: 'example-image-model' });
    modelLifecycleEvents.emit('threejs-model:changed', { id: 'example-procedural-model' });
    expect(io.emitted).toEqual([
      ['image-to-3d:changed', { id: 'example-image-model' }],
      ['threejs-model:changed', { id: 'example-procedural-model' }],
    ]);
  });

  it('forwards Tailcat status invalidation without its serve capability', () => {
    io.emitted.length = 0;
    instanceEvents.emit('tailcat:serve:changed', { tcAddress: 'tcEXAMPLE-private', lastError: 'Example diagnostic' });
    expect(io.emitted).toEqual([['tailcat:serve:changed', {}]]);
  });

  it('forwards historical usage progress without worker details', () => {
    io.emitted.length = 0;
    usageBackfillEvents.emit('updated', { metadataPath: '/example/private-run.json' });
    expect(io.emitted).toEqual([['usage-backfill:updated', {}]]);
  });

  it('forwards quota burn changes without run data', async () => {
    const { quotaBurnEvents } = await import('./provider/quotaBurnEvents.js');
    io.emitted.length = 0;
    quotaBurnEvents.emit('changed', { runs: ['example'] });
    expect(io.emitted).toEqual([['quota-burn:changed', {}]]);
  });

  it('invalidates Jev policy and memory status after an unreadable settings restore without forwarding content', () => {
    io.emitted.length = 0;
    settingsEvents.emit('settings:invalidated', { privateContent: 'Example settings' });
    expect(io.emitted).toEqual([['memory:models:changed', {}], ['jev:policy', {}]]);
  });

  it('invalidates Eidoverse projection progress without world content', () => {
    io.emitted.length = 0;
    eidoverseWorldEvents.emit('updated', { world: 'Example private world' });
    expect(io.emitted).toEqual([['eidoverse:projection', {}]]);
  });

  it('forwards JEV resource invalidations without private scorer data', () => {
    io.emitted.length = 0;
    for (const resource of ['status', 'stats', 'heads', 'examples']) {
      jevEvents.emit(resource, { premise: 'Example private input', corpus: ['Example row'] });
    }
    expect(io.emitted).toEqual([['jev:status', {}], ['jev:stats', {}], ['jev:heads', {}], ['jev:examples', {}]]);
  });

  it('forwards Laya status without scoring content', () => {
    io.emitted.length = 0;
    layaMlxEvents.emit('updated', { premise: 'Example private premise' });
    expect(io.emitted).toEqual([['laya:status', {}]]);
  });

  it('forwards shadow guard candidate invalidations without content, source or verdict', () => {
    io.emitted.length = 0;
    guardCandidateEvents.emit('status', { content: 'Example private content' });
    guardCandidateEvents.emit('agreement', { source: 'email', cell: 'onlyCandidateBlocks' });
    expect(io.emitted).toEqual([['guard-candidate:status', {}], ['guard-candidate:agreement', {}]]);
  });

  it('forwards quota completion without leaking source data', () => {
    io.emitted.length = 0;
    providerQuotaEvents.emit('updated', { privateContent: 'example account detail' });
    expect(io.emitted).toEqual([['provider-quota:updated', {}]]);
  });

  it('forwards fleet billing invalidation without billing or quota data', () => {
    io.emitted.length = 0;
    settingsEvents.emit('usage:fleet-billing-updated', { privateContent: 'synthetic account detail' });
    expect(io.emitted).toEqual([['usage:fleet-billing-updated', {}]]);
  });

  it('forwards death-clock invalidations without personal data', () => {
    io.emitted.length = 0;
    meatspaceEvents.emit('death-clock:changed', {});
    expect(io.emitted).toEqual([['meatspace:death-clock:changed', {}]]);
  });

  it('delivers operator command output only to command subscribers, never to every socket (#12019)', () => {
    const subscriber = makeSocket('command-subscriber');
    const cosOnly = makeSocket('cos-only-relay');
    const bystander = makeSocket('bystander');
    io.connect(subscriber);
    io.connect(cosOnly);
    io.connect(bystander);
    createdSockets.push(subscriber, cosOnly, bystander);
    subscriber.handlers['command:subscribe']();
    // A peer relay is limited to cos:subscribe by PEER_RELAY_ALLOWED_EVENTS.
    cosOnly.handlers['cos:subscribe']();
    io.emitted.length = 0;

    broadcastToCommandSubscribers('command:example-id:data', { data: 'TOKEN=[REDACTED]', stream: 'stdout' });
    broadcastToCommandSubscribers('command:example-id:complete', { success: true, exitCode: 0 });

    expect(subscriber.emitted).toContainEqual(['command:example-id:data', { data: 'TOKEN=[REDACTED]', stream: 'stdout' }]);
    expect(subscriber.emitted).toContainEqual(['command:example-id:complete', { success: true, exitCode: 0 }]);
    expect(cosOnly.emitted.some(([event]) => event.startsWith('command:'))).toBe(false);
    expect(bystander.emitted.some(([event]) => event.startsWith('command:'))).toBe(false);
    expect(io.emitted).toEqual([]);

    subscriber.handlers['command:unsubscribe']();
    subscriber.emitted.length = 0;
    broadcastToCommandSubscribers('command:example-id:data', { data: 'after', stream: 'stdout' });
    expect(subscriber.emitted.some(([event]) => event.startsWith('command:'))).toBe(false);
  });

  it('forwards dashboard invalidations without source records and gates CoS events on subscription', () => {
    const subscriber = makeSocket('dashboard-subscriber');
    const other = makeSocket('dashboard-other');
    io.connect(subscriber);
    io.connect(other);
    createdSockets.push(subscriber, other);
    subscriber.handlers['cos:subscribe']();
    for (const [source, target] of [
      ['scheduler:scheduled', 'cos:scheduler:changed'],
      ['scheduler:ran', 'cos:scheduler:changed'], ['scheduler:cancelled', 'cos:scheduler:changed'],
      ['agents:changed', 'cos:agents:changed'], ['learning:changed', 'cos:learning:changed'],
    ]) {
      queueListeners.cos.find(([event]) => event === source)[1]({ privateContent: 'Example private record' });
      expect(subscriber.emitted).toContainEqual([target, {}]);
      expect(other.emitted.some(([event]) => event === target)).toBe(false);
    }
    dashboardEvents.emit('cos:insights:changed', { privateContent: 'Example private record' });
    expect(subscriber.emitted).toContainEqual(['cos:insights:changed', {}]);
    expect(other.emitted.some(([event]) => event === 'cos:insights:changed')).toBe(false);
    dashboardEvents.emit('cos:day:changed');
    expect(subscriber.emitted).toContainEqual(['cos:day:changed', {}]);
    expect(other.emitted.some(([event]) => event === 'cos:day:changed')).toBe(false);
    queueListeners.cos.find(([event]) => event === 'scheduler:ran')[1]({ id: 'cos-pending-merge-sweep', privateContent: 'Example private record' });
    expect(subscriber.emitted).toContainEqual(['cos:scheduler:changed', { id: 'cos-pending-merge-sweep' }]);
    const declared = Object.keys(COS_SOCKET_CONTRACTS['cos:scheduler:changed'].payloadSchema.properties);
    const frame = subscriber.emitted.findLast(([event]) => event === 'cos:scheduler:changed')[1];
    expect(declared).toEqual(expect.arrayContaining(Object.keys(frame)));
    dashboardEvents.emit('cos:decisions:changed');
    expect(subscriber.emitted).toContainEqual(['cos:decisions:changed', {}]);
    expect(other.emitted.some(([event]) => event === 'cos:decisions:changed')).toBe(false);
    dashboardEvents.emit('cos:schedule:changed');
    expect(subscriber.emitted).toContainEqual(['cos:schedule:changed', {}]);
    expect(other.emitted.some(([event]) => event === 'cos:schedule:changed')).toBe(false);
    io.emitted.length = 0;
    dashboardEvents.emit('goals:changed', { privateContent: 'Example goal' });
    dashboardEvents.emit('backup:changed', { destPath: '/private/example' });
    dashboardEvents.emit('data:overview:changed', { privateContent: 'Example measurement' });
    expect(io.emitted).toEqual([['goals:changed', {}], ['backup:changed', {}], ['data:overview:changed', {}]]);
  });

  it('retains one CoS/dashboard/settings subscription and forwards through the latest IO after reinitialization', () => {
    const previousIo = io;
    const settingsCount = settingsEvents.listenerCount('settings:updated');
    const dashboardCounts = dashboardEvents.eventNames().map(event => [event, dashboardEvents.listenerCount(event)]);
    const cosCount = queueListeners.cos.length;
    // Every real emitter setupEventForwarding bridges, plus the mocked queues.
    const emitters = [meatspaceEvents, modelLifecycleEvents, eidoverseWorldEvents, layaMlxEvents, jevEvents, providerQuotaEvents, usageBackfillEvents, instanceEvents];
    const snapshot = () => [
      emitters.map(emitter => emitter.eventNames().map(event => [event, emitter.listenerCount(event)])),
      Object.entries(queueListeners).map(([name, list]) => [name, list.length]),
    ];
    const before = snapshot();
    io = makeIo();
    initSocket(io);
    initSocket(io);
    expect(snapshot()).toEqual(before);
    io.emitted.length = 0;
    jevEvents.emit('status');
    meatspaceEvents.emit('changed', { resources: ['body'] });
    expect(io.emitted).toEqual([['jev:status', {}], ['meatspace:changed', { resources: ['body'] }]]);
    io.emitted.length = 0;
    expect(settingsEvents.listenerCount('settings:updated')).toBe(settingsCount);
    expect(dashboardEvents.eventNames().map(event => [event, dashboardEvents.listenerCount(event)])).toEqual(dashboardCounts);
    expect(queueListeners.cos).toHaveLength(cosCount);

    const subscriber = makeSocket('reinitialized-cos');
    createdSockets.push(subscriber);
    io.connect(subscriber);
    subscriber.handlers['cos:subscribe']();
    subscriber.emitted.length = 0;
    previousIo.emitted.length = 0;
    io.emitted.length = 0;
    const memoryClassifier = { providerId: 'ollama', model: 'qwen3:8b' };
    settingsEvents.emit('settings:updated', { memoryClassifier, privateContent: 'Example settings' });
    expect(io.emitted).toEqual([['memory:models:changed', {}], ['backup:changed', {}], ['jev:policy', {}]]);
    expect(io.targeted).toContainEqual(['memory:models:changed', 'operator-sockets']);
    io.emitted.length = 0;
    settingsEvents.emit('settings:updated', { memoryClassifier, privateContent: 'Unrelated settings edit' });
    expect(io.emitted).toEqual([['backup:changed', {}], ['jev:policy', {}]]);
    dashboardEvents.emit('goals:changed', { privateContent: 'Example goal' });
    dashboardEvents.emit('cos:day:changed', { privateContent: 'Example day' });
    const taskChange = { action: 'updated', task: { id: 'example-task', status: 'pending' } };
    queueListeners.cos.filter(([event]) => event === 'tasks:changed').forEach(([, handler]) => handler(taskChange));
    expect(io.emitted).toEqual([['backup:changed', {}], ['jev:policy', {}], ['goals:changed', {}], ['review:queue:changed']]);
    expect(previousIo.emitted).toEqual([]);
    expect(subscriber.emitted).toEqual([
      ['cos:day:changed', {}],
      ['cos:tasks:changed', taskChange],
    ]);
  });

  it('forwards Digital Twin changes without leaking source records', () => {
    io.emitted.length = 0;
    for (const event of ['meta:changed', 'sync:completed', 'traits:updated', 'taste:profile-updated', 'interview:analyzed', 'feedback:submitted', 'feedback:weights-recalculated']) {
      const handler = queueListeners.twin.find(([name]) => name === event)?.[1];
      expect(handler).toBeTypeOf('function');
      handler({ privateContent: 'example private record' });
    }
    expect(io.emitted).toEqual(Array.from({ length: 7 }, () => ['digital-twin:changed', {}]));
  });

  it('forwards bounded MeatSpace invalidations once after repeated initialization', () => {
    initSocket(io);
    io.emitted.length = 0;
    invalidateMeatspace(['body', 'blood']);
    expect(io.emitted).toEqual([['meatspace:changed', { resources: ['body', 'blood'] }]]);
  });

  it('forwards source-watch invalidations without forwarding fetched content', async () => {
    const { sourceWatchEvents } = await import('../lib/sourceWatchEvents.js');
    io.emitted.length = 0;
    sourceWatchEvents.emit('changed', {
      sourceType: 'link', sourceId: 'example-link', alertsChanged: true, text: 'Fetched source data',
    });
    expect(io.emitted).toEqual([['brain:watches:changed', { sourceType: 'link', sourceId: 'example-link' }]]);
    const { reviewEvents } = await import('./reviewEvents.js');
    expect(reviewEvents.emit).toHaveBeenCalledWith('queue:changed');
  });

  it('forwards Brain record invalidations and publishes only schedule status from metadata', () => {
    const dispatch = (event, payload) => {
      const listener = queueListeners.brain.find(([name]) => name === event)?.[1];
      expect(listener).toBeTypeOf('function');
      listener(payload);
    };
    io.emitted.length = 0;
    dispatch('links:upserted', { id: 'example-link', record: { localPath: '/private/example', malwareScan: { status: 'completed' } } });
    expect(io.emitted).toEqual([
      ['brain:changed', { type: 'links', id: 'example-link' }],
      ['brain:links:changed', { id: 'example-link' }]
    ]);
    io.emitted.length = 0;
    dispatch('record:changed', { type: 'links', id: 'remote-link' });
    dispatch('meta:changed', { defaultProvider: 'example' });
    expect(io.emitted).toContainEqual(['brain:links:changed', { id: 'remote-link' }]);
    expect(io.emitted).toContainEqual(['brain:changed', { type: 'meta' }]);
  });

  it('keeps Brain thread, classification and Review Hub bodies behind their HTTP reads (#23736)', () => {
    const dispatch = (listeners, event, payload) => listeners.find(([name]) => name === event)[1](payload);
    io.emitted.length = 0;
    dispatch(queueListeners.brain, 'threads:upserted', { id: 'example-thread', record: { id: 'example-thread', title: 'Private thread' } });
    dispatch(queueListeners.brain, 'threads:deleted', { id: 'example-thread' });
    dispatch(queueListeners.brain, 'classified', { entryId: 'example-entry', status: 'filed', destination: 'ideas', title: 'Private capture title' });
    for (const event of ['item:created', 'item:updated', 'item:deleted']) {
      dispatch(queueListeners.review, event, { id: 'example-item', title: 'Private finding', metadata: { privateSecurity: false } });
    }
    expect(io.emitted).toEqual([
      ['brain:threads:changed', { id: 'example-thread' }],
      ['brain:threads:changed', { id: 'example-thread' }],
      ['brain:classified', { entryId: 'example-entry', status: 'filed', destination: 'ideas' }],
      ['review:item:created', { id: 'example-item' }],
      ['review:item:updated', { id: 'example-item' }],
      ['review:item:deleted', { id: 'example-item' }],
    ]);
  });

  beforeEach(() => {
    vi.mocked(detachSocketSessions).mockClear();
    vi.mocked(registerVoiceHandlers).mockClear();
    io = makeIo();
    initSocket(io);
  });

  it.each(['success', 'failure'])('discards obsolete peer enrichment after a newer removal (%s)', async (outcome) => {
    const subscriber = makeSocket('peer-subscriber');
    createdSockets.push(subscriber);
    io.connect(subscriber);
    subscriber.handlers['instances:subscribe']();
    let resolveFirst;
    let rejectFirst;
    vi.mocked(attachTailcatForwardsToPeers).mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = reject;
    }));
    const oldPeers = [{ id: 'example-removed-peer', transport: 'tailcat' }];
    instanceEvents.emit('peers:updated', oldPeers);
    instanceEvents.emit('peers:updated', []);
    await new Promise(setImmediate);
    expect(subscriber.emitted.filter(([name]) => name === 'instances:peers:updated')).toEqual([
      ['instances:peers:updated', []],
    ]);
    if (outcome === 'success') resolveFirst(oldPeers);
    else rejectFirst(new Error('Example forward metadata failure'));
    await new Promise(setImmediate);
    expect(subscriber.emitted.filter(([name]) => name === 'instances:peers:updated')).toEqual([
      ['instances:peers:updated', []],
    ]);
  });

  it('delivers ordinary enriched peer updates and sanitizes the newest enrichment failure', async () => {
    const subscriber = makeSocket('peer-subscriber');
    const outsider = makeSocket('peer-outsider');
    createdSockets.push(subscriber, outsider);
    io.connect(subscriber);
    io.connect(outsider);
    subscriber.handlers['instances:subscribe']();
    const peers = [{ id: 'example-peer', transport: 'tailcat', auth: { username: 'example', password: 'synthetic-secret' }, syncSecret: 'synthetic-sync-secret', tcAddress: 'tcEXAMPLE' }];
    vi.mocked(attachTailcatForwardsToPeers).mockImplementationOnce(async (sanitized) =>
      sanitized.map((peer) => ({ ...peer, tailcatForward: { id: 'example-forward' } })));
    instanceEvents.emit('peers:updated', peers);
    await new Promise(setImmediate);
    const [sanitized] = vi.mocked(attachTailcatForwardsToPeers).mock.calls.at(-1)[0];
    expect(sanitized.auth).toEqual({ username: 'example', hasPassword: true });
    expect(sanitized).not.toHaveProperty('syncSecret');
    expect(sanitized).not.toHaveProperty('tcAddress');
    expect(subscriber.emitted.filter(([name]) => name === 'instances:peers:updated')).toEqual([
      ['instances:peers:updated', [{ ...sanitized, tailcatForward: { id: 'example-forward' } }]],
    ]);
    vi.mocked(attachTailcatForwardsToPeers).mockRejectedValueOnce(new Error('Example forward metadata failure'));
    instanceEvents.emit('peers:updated', peers);
    await new Promise(setImmediate);
    expect(subscriber.emitted.filter(([name]) => name === 'instances:peers:updated').at(-1)).toEqual([
      'instances:peers:updated', [sanitized],
    ]);
    expect(outsider.emitted.some(([name]) => name === 'instances:peers:updated')).toBe(false);
    expect(peers[0].auth.password).toBe('synthetic-secret');
  });

  it('forwards bounded project, commission, storyboard and sidebar-record invalidations from structural and local-only writes', () => {
    emitRecordUpdated('creativeDirectorProject', 'cd-example');
    emitRecordDeleted('creativeDirectorProject', 'cd-example');
    emitRecordInvalidated('creativeDirectorProject', 'cd-example');
    emitRecordInvalidated('creativeCommission', 'cc-example');
    emitRecordUpdated('storyboard', 'sb-example');
    emitRecordDeleted('storyboard', 'sb-example');
    emitRecordInvalidated('storyboard', 'sb-example');
    emitRecordUpdated('series', 'series-example');
    emitRecordDeleted('universe', 'universe-example');
    emitRecordUpdated('musicVideoProject', 'mv-example');
    // A write made for a tab's request names that tab's socket, so it can skip refetching its own change.
    writeOriginScope({ get: () => 'socket-example' }, {}, () => emitRecordUpdated('musicVideoProject', 'mv-own'));
    writeOriginScope({ get: () => 'not a socket id!' }, {}, () => emitRecordUpdated('musicVideoProject', 'mv-unlabeled'));
    emitRecordUpdated('deck', 'deck-example');
    emitRecordInvalidated('deck', 'deck-invalidated');
    emitRecordDeleted('moodBoard', 'board-example');
    emitRecordUpdated('fableLoom', 'loom-example');
    emitRecordInvalidated('storySession', 'stb-example');
    emitRecordInvalidated('dawSession', 'daw-example');
    // Kinds with a documented reason for no client channel are not forwarded.
    emitRecordUpdated('commissionFeedback', 'fb-example');
    expect(io.emitted.some(([, payload]) => payload?.id === 'fb-example')).toBe(false);
    expect(io.emitted.filter(([name]) => name === 'fableloom:changed')).toEqual([['fableloom:changed', { id: 'loom-example' }]]);
    expect(io.emitted.filter(([name]) => name === 'story-builder:changed')).toEqual([['story-builder:changed', { id: 'stb-example' }]]);
    expect(io.emitted.filter(([name]) => name === 'pipeline-series:changed')).toEqual([
      ['pipeline-series:changed', { id: 'series-example' }],
    ]);
    expect(io.emitted.filter(([name]) => name === 'deck:changed')).toEqual([
      ['deck:changed', { id: 'deck-example' }],
      ['deck:changed', { id: 'deck-invalidated' }],
    ]);
    expect(io.emitted.filter(([name]) => name === 'mood-board:changed')).toEqual([['mood-board:changed', { id: 'board-example' }]]);
    expect(io.emitted.filter(([name]) => name === 'universe:changed')).toEqual([
      ['universe:changed', { id: 'universe-example' }],
    ]);
    expect(io.emitted.filter(([name]) => name === 'music-video:project:changed')).toEqual([
      ['music-video:project:changed', { id: 'mv-example' }],
      ['music-video:project:changed', { id: 'mv-own', origin: 'socket-example' }],
      ['music-video:project:changed', { id: 'mv-unlabeled' }],
    ]);
    expect(io.emitted.filter(([name]) => name === 'creative-director:project:changed')).toEqual(
      Array.from({ length: 3 }, () => ['creative-director:project:changed', { id: 'cd-example' }]),
    );
    expect(io.emitted.filter(([name]) => name === 'commission:changed')).toEqual([
      ['commission:changed', { id: 'cc-example' }],
    ]);
    expect(io.emitted.filter(([name]) => name === 'storyboard:changed')).toEqual(
      Array.from({ length: 3 }, () => ['storyboard:changed', { id: 'sb-example' }]),
    );
  });

  it('delivers FableLoom snapshots only to subscribed operator views', () => {
    const viewer = makeSocket('loom-viewer');
    const peer = makeSocket('peer-relay');
    createdSockets.push(viewer, peer);
    io.connect(viewer); io.connect(peer);
    viewer.handlers['fableloom:subscribe']();
    const run = { id: 'run-example', loomId: 'loom-example', revision: 1 };
    fableLoomRunEvents.emit('editorial', run);
    fableLoomRunEvents.emit('production', run);
    fableLoomRunEvents.emit('shots', run);
    fableLoomRunEvents.emit('export', run);
    expect(viewer.emitted).toContainEqual(['fableloom:editorial:run', run]);
    expect(viewer.emitted).toContainEqual(['fableloom:production:run', run]);
    expect(viewer.emitted).toContainEqual(['fableloom:shots:run', run]);
    expect(viewer.emitted).toContainEqual(['fableloom:export:job', run]);
    expect(peer.emitted.some(([name]) => name.startsWith('fableloom:'))).toBe(false);
    expect(io.emitted.some(([name]) => name.startsWith('fableloom:'))).toBe(false);
    viewer.handlers['fableloom:unsubscribe']();
    const count = viewer.emitted.length;
    fableLoomRunEvents.emit('editorial', run);
    expect(viewer.emitted).toHaveLength(count);
  });

  it('sends compact task invalidations to opted-in pages while preserving legacy subscribers', () => {
    const compact = makeSocket('compact-cos');
    const legacy = makeSocket('legacy-cos');
    createdSockets.push(compact, legacy);
    io.connect(compact); io.connect(legacy);
    compact.handlers['cos:subscribe']({ taskLists: 'invalidate' });
    compact.handlers['cos:subscribe'](); // another shared consumer must not widen it
    legacy.handlers['cos:subscribe']();
    const payload = { task: { id: 'example', status: 'in_progress', metadata: { prompt: 'large private prompt' } } };
    const forwardChange = queueListeners.cos.find(([event]) => event === 'tasks:changed')[1];
    forwardChange(payload);
    expect(compact.emitted).toContainEqual(['cos:tasks:changed', { invalidated: true }]);
    expect(legacy.emitted).toContainEqual(['cos:tasks:changed', payload]);
    forwardChange({ task: { id: 'done', status: 'completed' } });
    expect(compact.emitted).toContainEqual(['cos:tasks:changed', { invalidated: true, completedChanged: true }]);
    forwardChange({ task: { id: 'live', status: 'in_progress' } });
    expect(compact.emitted.at(-1)).toEqual(['cos:tasks:changed', { invalidated: true }]);
    forwardChange({ activityOnly: 'preflight', task: { id: 'preflight-1', preflightActive: true, metadata: { prompt: 'private' } } });
    expect(compact.emitted.at(-1)).toEqual(['cos:tasks:changed', { invalidated: true, task: { id: 'preflight-1', preflightActive: true } }]);
  });

  it('composes every per-feature handler registrar for a connected socket', () => {
    const socket = makeSocket('registrars');
    createdSockets.push(socket);
    io.connect(socket);

    expect(registerVoiceHandlers).toHaveBeenCalledWith(socket, io);
    expect(Object.keys(socket.handlers)).toEqual(expect.arrayContaining([
      'importer:progress:replay',
      'detect:start',
      'standardize:start',
      'logs:subscribe',
      'logs:unsubscribe',
      'cos:subscribe',
      'cos:unsubscribe',
      'errors:subscribe',
      'errors:unsubscribe',
      'notifications:subscribe',
      'notifications:unsubscribe',
      'instances:subscribe',
      'instances:unsubscribe',
      'loops:subscribe',
      'loops:unsubscribe',
      'media-jobs:subscribe',
      'media-jobs:unsubscribe',
      'error:recover',
      'app:update',
      'app:standardize',
      'app:operations:list',
      'app:deploy',
      'shell:start',
      'shell:attach',
      'shell:list',
      'shell:input',
      'shell:cd',
      'shell:resize',
      'shell:stop',
      'shell:release-views',
      'disconnect'
    ]));
  });


});
