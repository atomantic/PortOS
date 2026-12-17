import { afterAll, beforeEach, describe, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import express from '../lib/http/index.js';
import { expectAuthorizedWorkflows, expectRemoteRefusal } from '../test/helpers/hostControlTestHarness.js';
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

const effect = vi.fn();
const stub = (...paths) => {
  const router = express.Router();
  for (const path of paths) router.get(path, (_req, res) => { effect(); res.json({ ok: true }); });
  return router;
};

const mounts = [
  ['/api/cos', stub('/mind/recipes', '/mind/recipes/:recipeId', '/tasks', '/tasks/user', '/tasks/internal', '/tasks/:id',
    '/briefings', '/briefings/latest', '/briefings/:date', '/jobs/:id/notepad', '/jobs/:id/notepad/:key')],
  ['/api/loops', stub('/', '/:id')],
  ['/api/notifications', stub('/')],
];

const paths = [
  '/api/cos/mind/recipes', '/api/cos/mind/recipes/example', '/api/cos/tasks', '/api/cos/tasks/user',
  '/api/cos/tasks/internal', '/api/cos/tasks/example', '/api/cos/briefings', '/api/cos/briefings/latest',
  '/api/cos/briefings/2026-01-01', '/api/cos/jobs/example/notepad', '/api/cos/jobs/example/notepad/key',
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
