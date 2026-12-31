import { beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { ServerError } from '../lib/http/serverError.js';
import { request } from '../lib/testHelper.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import * as automation from '../services/stitchBrowser/automation.js';
import routes from './stitchBrowser.js';

vi.mock('../services/stitchBrowser/automation.js', () => ({
  discoverStitchBrowserRoster: vi.fn(async () => ({ workspaces: [] })),
  discoverStitchBrowserApp: vi.fn(async () => ({ workspaces: [] })),
  findStitchBrowserWorkspaceUrl: vi.fn(async () => ({ url: 'https://stitch.google.com/loop/example/repo/loops' })),
  switchStitchBrowserNativeMode: vi.fn(async () => ({ nativeMode: 'CREATE_SUGGESTIONS' })),
  getStitchBrowserStatus: vi.fn(async () => ({ entries: [], featureEnabled: false })),
  saveStitchBrowserLoop: vi.fn(async () => ({ entries: [] })),
  deleteStitchBrowserLoop: vi.fn(async () => ({ entries: [] })),
  runStitchBrowserLoop: vi.fn(async () => ({ entries: [] })),
}));
const app = express(); app.use(express.json()); app.use('/api/stitch-browser', routes); app.use(errorMiddleware);
const url = '/api/stitch-browser/apps/app-1/loops/loop-1';
beforeEach(() => vi.clearAllMocks());
it('requires operator access for all endpoints and validates query and bodies', async () => {
  for (const [verb, path] of [['GET', '/api/stitch-browser'], ['PUT', url], ['DELETE', url], ['POST', `${url}/run`], ['POST', '/api/stitch-browser/apps/app-1/discover'], ['POST', '/api/stitch-browser/discover'], ['POST', '/api/stitch-browser/apps/app-1/workspaces/w/find-url'], ['POST', `${url}/native-suggestions`]]) expect(isHostControlRoute(verb, path)).toBe(true);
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
  expect((await request(app).post('/api/stitch-browser/apps/app-1/workspaces/w/find-url').send({})).status).toBe(200);
  expect(automation.findStitchBrowserWorkspaceUrl).toHaveBeenCalledWith({ appId: 'app-1', workspaceId: 'w' });
  const change = { workspaceId: 'w', loopName: 'Q', expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: '2026-01-01T00:01:00Z', confirmed: true };
  for (const bad of [{ ...change, confirmed: false }, { ...change, expectedMode: 'CREATE_SUGGESTIONS' }, { ...change, autonomyLevel: 'SUBMIT_ASSETS' }]) {
    expect((await request(app).post(`${url}/native-suggestions`).send(bad)).status).toBe(400);
  }
  expect(automation.switchStitchBrowserNativeMode).not.toHaveBeenCalled();
  expect((await request(app).post(`${url}/native-suggestions`).send(change)).status).toBe(200);
  expect(automation.switchStitchBrowserNativeMode).toHaveBeenCalledWith({ appId: 'app-1', loopId: 'loop-1' }, change);
  expect((await request(app).delete(`${url}?unexpected=1`)).status).toBe(400);
  expect((await request(app).delete('/api/stitch-browser/apps/bad..id/loops/loop-1')).status).toBe(400);
  expect((await request(app).delete(url)).status).toBe(200);
  expect(automation.deleteStitchBrowserLoop).toHaveBeenCalledWith({ appId: 'app-1', loopId: 'loop-1' });
  automation.deleteStitchBrowserLoop.mockRejectedValueOnce(new ServerError('This loop has a pending Start awaiting Stitch confirmation and cannot be removed yet.', { code: 'STITCH_BROWSER_BLOCKED', status: 409 }));
  const blocked = await request(app).delete(url);
  expect(blocked.status).toBe(409);
  expect(blocked.body.error).toMatch(/pending Start/i);
});
