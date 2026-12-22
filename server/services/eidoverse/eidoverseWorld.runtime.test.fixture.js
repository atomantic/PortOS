import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, vi } from 'vitest';
import { cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { registerLateBoundService } from '../../lib/lateBoundServices.js';

registerLateBoundService('eidoverse', () => import('./eidoverse.js'));
registerLateBoundService('eidoverseWorld', () => import('./eidoverseWorld.js'));

const mocks = vi.hoisted(() => ({
  residentEnvPath: undefined,
  liveWsUrl: undefined,
  liveHttpOrigin: undefined,
  persistedState: null,
  mindName: null,
  writes: 0,
  afterStateWrite: null,
  worlds: new Map(),
  socketUrls: [],
  sockets: [],
  connectionError: null,
  joinRefusal: null,
  nextSeq: 0,
  sent: [],
  deferredVerbAcks: [],
  deferVerbAcks: 0,
  rejectVerb: null,
  rejectedVerb: false,
  rewriteVerb: null,
  rewriteArgs: null,
  appStatuses: [],
  appStatusReads: 0,
  featureEnabled: true,
  eidoverseStatus: {
    installed: true,
    runtimeStatus: 'online',
    appId: 'app-eidoverse',
    worldDataReady: true,
  },
  self: { instanceId: 'instance-example', name: 'Example PortOS' },
  worldStatePath: '/mock/data/eidoverse/portos-world.json',
}));

const DEFAULT_HUMAN_NAME = 'portos-8e9b660b05fb';
const loopbackFetch = globalThis.fetch;

// World sources summarize database tables; answer them as empty.
vi.mock('../../lib/db.js', async (load) => (await import('../../lib/mockPathsDataRoot.js')).mockEmptyDatabase(await load()));
// CoS config reads create their directories; keep them off the checkout's data/.
vi.mock('../../lib/paths.js', async (importActual) => {
  const { lazyTempDataRoot, makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importActual(), { dataRoot: () => lazyTempDataRoot('eidoverse-runtime-') });
});
afterAll(cleanupTempDataRoots);
vi.mock('../../lib/fileUtils.js', async (importActual) => {
  const actual = await importActual();
  const isWorldStatePath = (path) => String(path).replaceAll('\\', '/') === mocks.worldStatePath;
  return {
    ...actual,
    dataPath: (...segments) => `/mock/data/${segments.join('/')}`,
    ensureDir: vi.fn(async () => {}),
    readJSONFile: vi.fn(async (path, fallback) => structuredClone(
      isWorldStatePath(path) ? (mocks.persistedState ?? fallback) : fallback,
    )),
    atomicWrite: vi.fn(async (path, value) => {
      if (!isWorldStatePath(path)) return;
      mocks.persistedState = structuredClone(value);
      mocks.writes += 1;
      mocks.afterStateWrite?.();
    }),
  };
});

vi.mock('../../lib/eidoverse/eidoverseResidentCredentials.js', async (original) => {
  const { readEidoverseResidentCredential } = await original();
  // Never the real install's .env or enrolled resident: an enrolled
  // developer machine would otherwise switch every suite to the v4 path.
  const isolated = join(tmpdir(), 'portos-eidoverse-no-install', '.env');
  return { readEidoverseResidentCredential: (kind, env, path, worldName) => readEidoverseResidentCredential(kind, env, mocks.residentEnvPath ?? path ?? isolated, worldName) };
});

vi.mock('../persistent/persistentMindContext.js', () => ({ readPersistentMindName: vi.fn(async () => mocks.mindName) }));

vi.mock('../instances.js', () => ({
  getPeers: vi.fn(async () => []),
}));

vi.mock('../instanceIdentity.js', () => ({
  getSelf: vi.fn(async () => mocks.self),
  ensureSelf: vi.fn(async () => mocks.self),
  getInstanceId: vi.fn(async () => mocks.self?.instanceId ?? 'unknown-instance'),
}));

vi.mock('../apps.js', () => ({
  getAllApps: vi.fn(async () => []),
}));
vi.mock('../appProcessStatus.js', () => ({
  getAppStatuses: vi.fn(async () => {
    mocks.appStatusReads += 1;
    return mocks.appStatuses;
  }),
}));

vi.mock('./eidoverse.js', () => ({
  EIDOVERSE_PORT: 8940,
  getEidoverseStatus: vi.fn(async () => structuredClone(mocks.eidoverseStatus)),
}));

vi.mock('../instanceFeatures.js', () => ({
  getInstanceFeatures: vi.fn(async () => ({
    features: [{ id: 'eidoverse', enabled: mocks.featureEnabled }],
  })),
}));

vi.mock('./eidoverseWorldSources.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // Keep the disposable refresh independent of host health and activity.
    collectEidoverseWorldSources: (options) => mocks.liveWsUrl
      ? Promise.resolve({ apps: [], agents: [], tasks: [], features: [], health: { status: 'healthy' } })
      : actual.collectEidoverseWorldSources(options),
  };
});

// Exercise the public semantic dispatcher with the REAL world adapter; these
// unrelated adapters must never reach live instance data. All-schema grants
// bypass lease bookkeeping for these calls.
vi.mock('../voice/tools.js', () => ({ getToolSpecs: () => [], getToolSpecsForIntent: () => ({ specs: [] }), dispatchTool: vi.fn() }));
vi.mock('../persistent/persistentMindTaskCapability.js', () => ({ executePersistentMindTaskRequests: vi.fn() }));
vi.mock('../persistent/persistentMindMaintenance.js', () => ({ cleanupPersistentMind: vi.fn() }));

vi.mock('ws', async (importOriginal) => {
  const { WebSocket } = await importOriginal();
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;

    constructor(url) {
      if (String(url) === mocks.liveWsUrl) return new WebSocket(url);
      this.readyState = 0;
      this.listeners = new Map();
      this.identity = null;
      this.world = null;
      mocks.socketUrls.push(String(url));
      mocks.sockets.push(this);
      queueMicrotask(() => {
        if (mocks.connectionError) {
          this.emit('error', mocks.connectionError);
          this.close();
          return;
        }
        this.readyState = FakeWebSocket.OPEN;
        this.emit('open');
      });
    }

    on(event, listener) {
      const listeners = this.listeners.get(event) || [];
      listeners.push(listener);
      this.listeners.set(event, listeners);
      return this;
    }

    emit(event, ...values) {
      for (const listener of this.listeners.get(event) || []) listener(...values);
    }

    send(raw, callback) {
      const message = JSON.parse(String(raw));
      if (message.type === 'join' && mocks.joinRefusal) {
        queueMicrotask(() => {
          callback?.(null);
          if (mocks.joinRefusal.frame) this.emit('message', JSON.stringify(mocks.joinRefusal.frame));
          queueMicrotask(() => {
            this.readyState = FakeWebSocket.CLOSED;
            const { close = [4005, Buffer.from('update-required')] } = mocks.joinRefusal;
            this.emit('close', ...close);
          });
        });
        return;
      }
      if (message.type === 'join') {
        this.identity = message.id;
        this.world = message.world;
        const state = mocks.worlds.get(message.world) || { roles: {}, entities: {} };
        if (!Object.keys(state.roles).length) state.roles[message.id] = { role: 'owner' };
        else state.roles[message.id] ||= { role: 'visitor' };
        mocks.worlds.set(message.world, state);
        mocks.sent.push({ type: 'join', world: message.world, actor: message.id, agent: message.agent, guest: message.guest });
        queueMicrotask(() => {
          callback?.(null);
          this.emit('message', JSON.stringify({
            type: 'snapshot',
            throughSeq: mocks.nextSeq - 1, entries: [],
            yourRights: { role: state.roles[message.id].role, gen: false },
            state: structuredClone(state),
          }));
        });
        return;
      }
      if (message.type === 'verb') {
        const state = mocks.worlds.get(this.world);
        if (message.verb === 'grant' && message.args.role === null) {
          delete state.roles[message.args.id];
        } else if (message.verb === 'grant') {
          state.roles[message.args.id] = {
            ...(state.roles[message.args.id] || {}),
            ...(message.args.role ? { role: message.args.role } : {}),
            ...(message.args.gen !== undefined ? { gen: message.args.gen } : {}),
          };
        }
        mocks.sent.push({
          type: 'verb',
          world: this.world,
          actor: this.identity,
          verb: message.verb,
          args: structuredClone(message.args),
          sentAt: Date.now(),
        });
        queueMicrotask(() => callback?.(null));
        if (message.verb === mocks.rejectVerb && !mocks.rejectedVerb) {
          mocks.rejectedVerb = true;
          queueMicrotask(() => this.emit('message', JSON.stringify({
            type: 'error',
            error: 'synthetic projection rejection',
          })));
          return;
        }
        const acknowledge = () => {
          if (this.readyState !== FakeWebSocket.OPEN) return;
          // Simulates the world accepting a verb but landing it with
          // different args than proposed (e.g. a server-side clamp).
          const ackArgs = message.verb === mocks.rewriteVerb
            ? { ...message.args, ...mocks.rewriteArgs } : message.args;
          const log = JSON.stringify({ type: 'log', entry: { seq: mocks.nextSeq++, actor: this.identity, verb: message.verb, args: ackArgs } });
          if (message.verb === 'say') {
            for (const fakeSocket of mocks.sockets) {
              if (fakeSocket.world === this.world && fakeSocket.readyState === FakeWebSocket.OPEN) fakeSocket.emit('message', log);
            }
          } else this.emit('message', log);
        };
        if (mocks.deferVerbAcks > 0) {
          mocks.deferVerbAcks -= 1;
          mocks.deferredVerbAcks.push(acknowledge);
        } else {
          queueMicrotask(acknowledge);
        }
      }
    }

    close() {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      queueMicrotask(() => this.emit('close'));
    }

    terminate() {
      this.close();
    }
  }

  return { WebSocket: FakeWebSocket };
});

const rawWorld = await import('./eidoverseWorld.js');

beforeEach(async () => {
  vi.unstubAllEnvs();
  await rawWorld.__resetEidoverseWorldForTests();
  mocks.persistedState = null;
  mocks.mindName = null;
  mocks.writes = 0;
  mocks.afterStateWrite = null;
  mocks.worlds.clear();
  mocks.socketUrls.length = 0;
  mocks.sockets.length = 0;
  mocks.connectionError = null;
  mocks.joinRefusal = null;
  mocks.nextSeq = 0;
  mocks.sent.length = 0;
  mocks.deferredVerbAcks.length = 0;
  mocks.deferVerbAcks = 0;
  mocks.rejectVerb = null;
  mocks.rejectedVerb = false;
  mocks.rewriteVerb = null;
  mocks.rewriteArgs = null;
  mocks.appStatuses = [];
  mocks.appStatusReads = 0;
  mocks.featureEnabled = true;
  mocks.eidoverseStatus = {
    installed: true,
    runtimeStatus: 'online',
    appId: 'app-eidoverse',
    worldDataReady: true,
  };
  const libraryFiles = Object.values(rawWorld.DEFAULT_EIDOVERSE_PROJECTION_RECIPE.assetRecipe.slots)
    .flatMap((slot) => [
      { path: slot.preferredPaths[0], size: Math.min(slot.maxBytes, 1_000_000) },
      { path: slot.fallback, size: 1_000_000 },
    ]);
  const uploadedAssets = new Set();
  vi.stubGlobal('fetch', vi.fn(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith('/api/eidoverse/world/')
      || url.origin === mocks.liveHttpOrigin) return loopbackFetch(input, init);
    if (url.pathname === '/version') return Response.json({ sha: 'example-build', commitTime: '2026-01-01T00:00:00.000Z' });
    if (url.pathname === '/library-list') return Response.json(libraryFiles);
    if (url.pathname === '/library-models') return Response.json([]);
    if (url.pathname === '/geom') return Response.json({ bbox: { min: [-1, 0, -1], max: [1, 2, 1] } });
    if (url.pathname === '/upload') {
      const path = `store/${createHash('sha256').update(init.body).digest('hex').slice(0, 16)}.glb`;
      uploadedAssets.add(`/library/${path}`);
      return Response.json({ path });
    }
    if (/^\/library\/store\/[0-9a-f]{16}\.glb$/.test(url.pathname) && !uploadedAssets.has(url.pathname)) return new Response(null, { status: 404 });
    if (url.pathname.startsWith('/library/')) return new Response(init?.method === 'HEAD' ? null : '', { status: 200 });
    return new Response(null, { status: 404 });
  }));
});

export { DEFAULT_HUMAN_NAME, mocks, rawWorld };
