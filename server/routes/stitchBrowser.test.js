import { beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import * as automation from '../services/stitchBrowser/automation.js';
import routes from './stitchBrowser.js';

vi.mock('../services/stitchBrowser/automation.js', () => ({
  discoverStitchBrowserRoster: vi.fn(async () => ({ workspaces: [] })),
  discoverStitchBrowserApp: vi.fn(async () => ({ workspaces: [] })),
  getStitchBrowserStatus: vi.fn(async () => ({ entries: [], featureEnabled: false })),
  saveStitchBrowserLoop: vi.fn(async () => ({ entries: [] })),
  runStitchBrowserLoop: vi.fn(async () => ({ entries: [] })),
}));
const app = express(); app.use(express.json()); app.use('/api/stitch-browser', routes); app.use(errorMiddleware);
const url = '/api/stitch-browser/apps/app-1/loops/loop-1';
beforeEach(() => vi.clearAllMocks());
it('requires operator access for all endpoints and validates query and bodies', async () => {
  for (const [verb, path] of [['GET', '/api/stitch-browser'], ['PUT', url], ['POST', `${url}/run`], ['POST', '/api/stitch-browser/apps/app-1/discover'], ['POST', '/api/stitch-browser/discover']]) expect(isHostControlRoute(verb, path)).toBe(true);
  expect((await request(app).get('/api/stitch-browser')).status).toBe(200);
  expect((await request(app).get('/api/stitch-browser?unexpected=1')).status).toBe(400);
  expect((await request(app).put(url).send({ workspaceId: 'w', workspaceSlug: '../evil', loopName: 'Q' })).status).toBe(400);
  expect((await request(app).put(url).send({ workspaceId: 'w', workspaceSlug: 'slug', loopName: 'Q' })).status).toBe(200);
  expect(automation.saveStitchBrowserLoop).toHaveBeenCalledWith({ appId: 'app-1', loopId: 'loop-1' }, { workspaceId: 'w', workspaceSlug: 'slug', loopName: 'Q', enabled: false, dryRun: true, intervalMinutes: 120 });
  expect((await request(app).post(`${url}/run`).send({ dryRun: 'false' })).status).toBe(400);
  expect((await request(app).post(`${url}/run`).send({})).status).toBe(202);
  expect(automation.runStitchBrowserLoop).toHaveBeenCalledWith({ appId: 'app-1', loopId: 'loop-1' }, { dryRun: true });
  expect((await request(app).post('/api/stitch-browser/apps/app-1/discover').send({})).status).toBe(200);
  expect(automation.discoverStitchBrowserApp).toHaveBeenCalledWith({ appId: 'app-1' });
  expect((await request(app).post('/api/stitch-browser/discover').send({ appId: 'fake' })).status).toBe(400);
  expect((await request(app).post('/api/stitch-browser/discover').send({})).status).toBe(200);
  expect(automation.discoverStitchBrowserRoster).toHaveBeenCalledTimes(1);
});
