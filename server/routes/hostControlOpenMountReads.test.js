import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import express from '../lib/http/index.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-private-reads-') }));
afterAll(cleanupTempDataRoots);

// Private operator reads under otherwise-open mounts (#23737). The routers are
// stand-ins because the gate decides on method and path alone, before any handler.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(), isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));

const download = { id: 'dl-1', source: 'download', filename: 'dl-1.mp4', filePath: '/example/videos/dl-1.mp4' };
vi.mock('../services/videoDownload.js', () => ({
  listDownloads: vi.fn(async () => [download]),
  attachDownloadSseClient: vi.fn(() => true),
}));

const effect = vi.fn();
const stub = (...paths) => {
  const router = express.Router();
  for (const path of paths) router.get(path, (_req, res) => { effect(); res.json({ ok: true }); });
  return router;
};

const mounts = [
  ['/api/cos', stub('/mind/recipes', '/mind/recipes/:recipeId', '/tasks', '/tasks/user', '/tasks/internal', '/tasks/:id',
    '/briefings', '/briefings/latest', '/briefings/:date', '/jobs/:id/notepad', '/jobs/:id/notepad/:key',
    '/agents/completed', '/agents/feedback/pending', '/agents/:id/stats', '/jobs', '/jobs/:id', '/actionable-insights',
    '/recent-tasks', '/activity/today', '/activity/while-away', '/claude-changelog')],
  ['/api/apps', stub('/:id/agents')],
  ['/api/agents/activity', stub('/run-events/stats', '/run-events/run/:id')],
  ['/api/loops', stub('/', '/:id')],
  ['/api/notifications', stub('/')],
];

const paths = [
  '/api/cos/mind/recipes', '/api/cos/mind/recipes/example', '/api/cos/tasks', '/api/cos/tasks/user',
  '/api/cos/tasks/internal', '/api/cos/tasks/example', '/api/cos/briefings', '/api/cos/briefings/latest',
  '/api/cos/briefings/2026-01-01', '/api/cos/jobs/example/notepad', '/api/cos/jobs/example/notepad/key',
  '/api/cos/agents/completed', '/api/cos/agents/feedback/pending', '/api/cos/agents/example/stats', '/api/cos/jobs',
  '/api/cos/jobs/example', '/api/cos/actionable-insights', '/api/cos/recent-tasks', '/api/cos/activity/today',
  '/api/cos/activity/while-away', '/api/cos/claude-changelog', '/api/apps/example/agents',
  '/api/agents/activity/run-events/stats', '/api/agents/activity/run-events/run/example',
  '/api/loops', '/api/loops/example', '/api/notifications',
];

beforeEach(() => {
  effect.mockClear();
  auth.enabled = false;
});

describe('private operator reads behind the host-control gate (#23737)', () => {
  it.each(paths)('refuses remote password-free GET %s', async (path) => {
    await expectRemoteRefusal(mounts, ['get', path, undefined, effect]);
  });

  it('serves the same reads to a local caller and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({
      auth, mounts, workflows: paths.map((path) => ['get', path, undefined, effect, 200]),
    });
  });
});

describe('video download listing and progress stream (#23737)', () => {
  const videoMounts = async () => [['/api/devtools/video-download', (await import('./videoDownload.js')).default]];

  it('omits the host file path for a remote password-free caller and keeps it locally', async () => {
    const mounts = await videoMounts();
    const remote = await callRoute(await hostControlApp('192.0.2.10', mounts), ['get', '/api/devtools/video-download/downloads']);
    expect(remote.status).toBe(200);
    expect(remote.body).toEqual([{ id: 'dl-1', source: 'download', filename: 'dl-1.mp4' }]);
    const local = await callRoute(await hostControlApp('127.0.0.1', mounts), ['get', '/api/devtools/video-download/downloads']);
    expect(local.body).toEqual([download]);
  });

  it('refuses the progress stream to a remote password-free caller', async () => {
    const { attachDownloadSseClient } = await import('../services/videoDownload.js');
    await expectRemoteRefusal(await videoMounts(), ['get', '/api/devtools/video-download/job-1/events', undefined, attachDownloadSseClient]);
  });
});
