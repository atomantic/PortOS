import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import gitCheckoutsRoutes from './gitCheckouts.js';

vi.mock('../../services/apps.js', () => ({
  getAllApps: vi.fn(),
  getAppById: vi.fn(),
}));
vi.mock('../../services/appGitCheckouts.js', () => ({
  getAppGitCheckoutCached: vi.fn(),
}));

import * as appsService from '../../services/apps.js';
import { getAppGitCheckoutCached } from '../../services/appGitCheckouts.js';

const APPS = [
  { id: 'app-a', name: 'Alpha', repoPath: '/a' },
  { id: 'app-b', name: 'Beta', repoPath: '/b' },
  { id: 'app-c', name: 'Gamma' },
];

describe('cross-app git checkout routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/apps', gitCheckoutsRoutes);
    vi.clearAllMocks();
    appsService.getAllApps.mockResolvedValue(APPS);
    appsService.getAppById.mockImplementation(async (id) => APPS.find((candidate) => candidate.id === id) || null);
  });

  it('answers git checkouts per app id and isolates failures', async () => {
    getAppGitCheckoutCached.mockImplementation(async (candidate) => {
      if (candidate.id === 'app-b') throw new Error('git unavailable');
      if (candidate.id === 'app-c') return { appId: 'app-c', appName: 'Gamma', reason: 'no-repo-path', isRepo: false };
      return { appId: 'app-a', appName: 'Alpha', reason: 'ok', isRepo: true };
    });

    const response = await request(app).get('/api/apps/git-checkouts');

    expect(response.status).toBe(200);
    expect(appsService.getAllApps).toHaveBeenCalledWith({ includeArchived: false });
    expect(response.body.results['app-a']).toMatchObject({ appId: 'app-a', reason: 'ok', isRepo: true });
    expect(response.body.results['app-c']).toMatchObject({ appId: 'app-c', reason: 'no-repo-path', isRepo: false });
    expect(response.body.errors).toEqual({ 'app-b': 'git unavailable' });
    expect(getAppGitCheckoutCached).toHaveBeenCalledWith(APPS[0], { refresh: false });
  });

  it('supports ?ids and ?refresh=1 on the batch endpoint', async () => {
    getAppGitCheckoutCached.mockResolvedValue({ appId: 'app-b', appName: 'Beta', reason: 'ok', isRepo: true });

    const response = await request(app).get('/api/apps/git-checkouts?ids=app-b&refresh=1');

    expect(response.status).toBe(200);
    expect(Object.keys(response.body.results)).toEqual(['app-b']);
    expect(getAppGitCheckoutCached).toHaveBeenCalledTimes(1);
    expect(getAppGitCheckoutCached).toHaveBeenCalledWith(APPS[1], { refresh: true });
  });

  it('returns one app checkout and forwards refresh=1', async () => {
    getAppGitCheckoutCached.mockResolvedValue({ appId: 'app-a', appName: 'Alpha', reason: 'ok', isRepo: true });

    const response = await request(app).get('/api/apps/app-a/git-checkout?refresh=1');

    expect(response.status).toBe(200);
    expect(getAppGitCheckoutCached).toHaveBeenCalledWith(APPS[0], { refresh: true });
    expect(response.body).toMatchObject({ appId: 'app-a', isRepo: true });
  });

  it('404s when requesting a missing app checkout', async () => {
    const response = await request(app).get('/api/apps/missing/git-checkout');

    expect(response.status).toBe(404);
    expect(getAppGitCheckoutCached).not.toHaveBeenCalled();
  });
});
