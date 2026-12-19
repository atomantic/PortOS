import { EventEmitter } from 'node:events';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { callRoute, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } from '../lib/peer/peerHttpClient.js';

const auth = vi.hoisted(() => ({ enabled: false }));
const peer = vi.hoisted(() => ({
  id: 'example-peer',
  instanceId: 'example-instance',
  syncSecret: 'example-pair-secret-0123456789-abcdef',
  syncCategories: { memory: true },
}));
const reads = vi.hoisted(() => ({
  getDaySummary: vi.fn(async () => ({ date: '2026-01-01', events: [] })),
  searchEvents: vi.fn(async () => ({ events: [], total: 0 })),
  listSourceCounts: vi.fn(async () => []),
  listRuns: vi.fn(async () => ({ runs: [], total: 0 })),
  getRun: vi.fn(async () => ({ id: 'example-run', status: 'completed' })),
  isRunActive: vi.fn(async () => false),
  getRunPrompt: vi.fn(async () => 'Example prompt'),
  getRunOutput: vi.fn(async () => 'Example output'),
  getReviewItems: vi.fn(async () => ({ items: [], total: 0 })),
  getReviewCounts: vi.fn(async () => ({ total: 0 })),
  buildQueue: vi.fn(async () => ({ items: [], nextCursor: null })),
  listConversations: vi.fn(async () => []),
  getConversation: vi.fn(async () => ({ id: 'ask_000000001_a1b2c3d4', turns: [] })),
  getPeople: vi.fn(async () => []),
  getMemories: vi.fn(async () => ({ memories: [], total: 0 })),
  getGraphData: vi.fn(async () => ({ nodes: [], edges: [] })),
  getMemorySyncChanges: vi.fn(async () => ({ changes: [], maxSequence: 0 })),
  authorizePeerPull: vi.fn(async () => ({ peer })),
  getAlcoholSummary: vi.fn(async () => ({ drinks: [] })),
  getNicotineSummary: vi.fn(async () => ({ entries: [] })),
  getPostConfig: vi.fn(async () => ({ enabled: true })),
}));

const dataRoot = () => lazyTempDataRoot('portos-private-operator-reads-');
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
  verifyPassword: vi.fn(async (password) => password === 'example-password'),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../services/instanceIdentity.js', () => ({
  loadData: vi.fn(async () => ({ peers: [peer] })),
}));
vi.mock('../services/humanActivity.js', () => ({
  getDaySummary: reads.getDaySummary,
  searchEvents: reads.searchEvents,
  listSourceCounts: reads.listSourceCounts,
}));
vi.mock('../services/review.js', () => ({
  reviewEvents: { emit: vi.fn() },
  getItems: reads.getReviewItems,
  getPendingCounts: reads.getReviewCounts,
}));
vi.mock('../services/reviewQueue.js', () => ({
  buildQueue: reads.buildQueue,
  MAX_REVIEW_QUEUE_SNOOZE_MS: 30 * 24 * 60 * 60 * 1000,
}));
vi.mock('../services/askConversations.js', () => ({
  listConversations: reads.listConversations,
  getConversation: reads.getConversation,
}));
vi.mock('../services/askService.js', () => ({
  resolveAskProvider: vi.fn(),
  runAsk: vi.fn(),
}));
vi.mock('../services/askPromote.js', () => ({ promoteTurnById: vi.fn() }));
vi.mock('../services/brain/brainStorage.js', async (importOriginal) => ({
  ...await importOriginal(),
  getPeople: reads.getPeople,
}));
vi.mock('../services/memory/memoryBackend.js', () => ({
  ensureBackend: vi.fn(async () => 'postgres'),
  getMemories: reads.getMemories,
  getGraphData: reads.getGraphData,
}));
vi.mock('../services/memory/memorySync.js', () => ({
  getChangesSince: reads.getMemorySyncChanges,
}));
vi.mock('../services/sharing/peerPullAuthorization.js', () => ({
  authorizePeerPull: reads.authorizePeerPull,
}));
vi.mock('../services/meatspace/meatspaceAlcohol.js', () => ({
  getAlcoholSummary: reads.getAlcoholSummary,
  getDailyAlcohol: vi.fn(async () => []),
  logDrink: vi.fn(),
  updateDrink: vi.fn(),
  removeDrink: vi.fn(),
  getCustomDrinks: vi.fn(async () => []),
  addCustomDrink: vi.fn(),
  updateCustomDrink: vi.fn(),
  removeCustomDrink: vi.fn(),
}));
vi.mock('../services/meatspace/meatspaceNicotine.js', () => ({
  getNicotineSummary: reads.getNicotineSummary,
  getDailyNicotine: vi.fn(async () => []),
  logNicotine: vi.fn(),
  updateNicotine: vi.fn(),
  removeNicotine: vi.fn(),
  getCustomProducts: vi.fn(async () => []),
  addCustomProduct: vi.fn(),
  updateCustomProduct: vi.fn(),
  removeCustomProduct: vi.fn(),
}));
vi.mock('../services/meatspace/meatspacePost.js', () => ({
  getPostConfig: reads.getPostConfig,
}));
vi.mock('../services/meatspace/meatspacePostLlm.js', () => ({}));
vi.mock('../services/meatspace/meatspacePostMemory.js', () => ({}));
vi.mock('../services/meatspace/meatspacePostTraining.js', () => ({}));
vi.mock('../services/meatspace/meatspacePostMorse.js', () => ({}));

const { createRunsRoutes } = await import('../lib/aiToolkit/routes/runs.js');
const mounts = [
  ['/api/timeline', (await import('./timeline.js')).default],
  ['/api/runs', createRunsRoutes({
    listRuns: reads.listRuns,
    getRun: reads.getRun,
    isRunActive: reads.isRunActive,
    getRunPrompt: reads.getRunPrompt,
    getRunOutput: reads.getRunOutput,
  }, { Router, asyncHandler, ServerError })],
  ['/api/review', (await import('./review.js')).default],
  ['/api/ask', (await import('./ask.js')).default],
  ['/api/brain', (await import('./brainCrud.js')).default],
  ['/api/memory', (await import('./memory.js')).default],
  ['/api/meatspace/alcohol', (await import('./meatspaceAlcoholRoutes.js')).default],
  ['/api/meatspace/nicotine', (await import('./meatspaceNicotineRoutes.js')).default],
  ['/api/meatspace', (await import('./meatspacePostRoutes.js')).default],
];

const routes = [
  ['/api/timeline/day', reads.getDaySummary],
  ['/api/timeline/search?q=example', reads.searchEvents],
  ['/api/timeline/sources', reads.listSourceCounts],
  ['/api/runs', reads.listRuns],
  ['/api/runs/example-run', reads.getRun],
  ['/api/runs/example-run/prompt', reads.getRunPrompt],
  ['/api/runs/example-run/output', reads.getRunOutput],
  ['/api/review/items', reads.getReviewItems],
  ['/api/review/counts', reads.getReviewCounts],
  ['/api/review/queue', reads.buildQueue],
  ['/api/ask', reads.listConversations],
  ['/api/ask/ask_000000001_a1b2c3d4', reads.getConversation],
  ['/api/brain/people', reads.getPeople],
  ['/api/memory', reads.getMemories],
  ['/api/memory/graph', reads.getGraphData],
  ['/api/meatspace/alcohol', reads.getAlcoholSummary],
  ['/api/meatspace/nicotine', reads.getNicotineSummary],
  ['/api/meatspace/post/config', reads.getPostConfig],
];

const peerHeaders = () => ({
  [PEER_INSTANCE_HEADER]: peer.instanceId,
  [PEER_AUTH_HEADER]: derivePeerAuthToken(peer.syncSecret, peer.instanceId),
});

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});
afterAll(cleanupTempDataRoots);

describe('host control for private operator read routes (#23349)', () => {
  it.each([
    { caller: 'remote password-free', enabled: false, headers: {}, code: 'HOST_CONTROL_FORBIDDEN' },
    { caller: 'legacy Basic peer', enabled: true, headers: { Authorization: `Basic ${Buffer.from(':example-password').toString('base64')}` }, code: 'HOST_CONTROL_FORBIDDEN' },
    { caller: 'scoped peer', enabled: true, headers: peerHeaders(), code: 'PEER_SCOPE_FORBIDDEN' },
  ])('refuses GET and HEAD for $caller before reading private data', async ({ enabled, headers, code }) => {
    auth.enabled = enabled;
    const app = await hostControlApp(REMOTE_ADDRESS, mounts);
    for (const [path, read] of routes) {
      const get = await callRoute(app, ['get', path], headers);
      expect([get.status, get.body.code], path).toEqual([403, code]);
      const head = await callRoute(app, ['head', path], headers);
      expect(head.status, path).toBe(403);
      expect(read, path).not.toHaveBeenCalled();
    }
  });

  it.each(['loopback', 'human session', 'agent session'])('allows GET and HEAD for %s', async (caller) => {
    const { buildSessionCookie, createSession } = await import('../services/auth.js');
    auth.enabled = caller !== 'loopback';
    const headers = {};
    if (caller === 'human session') {
      const { token } = await createSession();
      headers.Cookie = buildSessionCookie(token);
    } else if (caller === 'agent session') {
      const { token } = await createSession({ label: 'agent' });
      headers.Authorization = `Bearer ${token}`;
    }
    const app = await hostControlApp(auth.enabled ? REMOTE_ADDRESS : '127.0.0.1', mounts);
    for (const [path, read] of routes) {
      const before = read.mock.calls.length;
      for (const method of ['get', 'head']) {
        const response = await callRoute(app, [method, path], headers);
        expect(response.status, `${method} ${path}`).toBe(200);
      }
      expect(read, path).toHaveBeenCalledTimes(before + 2);
    }
  });

  it('validates run status and forwards the filters for a delegated agent session', async () => {
    const { createSession } = await import('../services/auth.js');
    auth.enabled = true;
    const { token } = await createSession({ label: 'agent' });
    const headers = { Authorization: `Bearer ${token}` };
    const app = await hostControlApp(REMOTE_ADDRESS, mounts);
    const response = await callRoute(app, ['get', '/api/runs?limit=25&offset=100&source=cos-agent&status=failed'], headers);
    expect(response.status).toBe(200);
    expect(reads.listRuns).toHaveBeenCalledExactlyOnceWith(25, 100, 'cos-agent', 'failed');

    const invalid = await callRoute(app, ['get', '/api/runs?status=unknown'], headers);
    expect(invalid.status).toBe(400);
    expect(reads.listRuns).toHaveBeenCalledTimes(1);
  });

  it('keeps GET /api/memory/sync on PEER_API_SURFACE so peer pull authorization runs instead of host-control refusal', async () => {
    auth.enabled = true;
    const app = await hostControlApp(REMOTE_ADDRESS, mounts);
    const response = await callRoute(app, ['get', '/api/memory/sync'], peerHeaders());
    expect(response.status).toBe(200);
    expect(reads.authorizePeerPull).toHaveBeenCalledTimes(1);
    expect(reads.authorizePeerPull).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ syncCategory: 'memory', alwaysEnforce: true, allowOperator: true }),
    );
    expect(reads.getMemorySyncChanges).toHaveBeenCalledTimes(1);
  });
});
