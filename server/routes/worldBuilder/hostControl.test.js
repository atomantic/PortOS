import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const auth = vi.hoisted(() => ({ enabled: false }));
const effects = vi.hoisted(() => ({
  streamAssetPack: vi.fn(async (_id, res) => {
    res.set('Content-Type', 'application/zip');
    res.status(200).send('zip');
  }),
  listProjects: vi.fn(async () => []),
  getScene: vi.fn(async () => ({ scene: null })),
}));

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-world-builder-authority-') }));
afterAll(cleanupTempDataRoots);

vi.mock('../../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
  verifyPassword: vi.fn(async () => true),
}));
vi.mock('../../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../../services/instanceIdentity.js', () => ({
  loadData: vi.fn(async () => ({
    peers: [{ id: 'example-peer', instanceId: 'example-instance', enabled: true, syncSecret: 'a'.repeat(32) }],
  })),
}));
vi.mock('../../services/worldBuilder/assetPack.js', () => ({
  streamWorldAssetPack: (...args) => effects.streamAssetPack(...args),
}));
vi.mock('../../services/worldBuilder/store.js', () => ({
  listWorldProjects: (...args) => effects.listProjects(...args),
}));
vi.mock('../../services/worldBuilder/sceneAssembly.js', () => ({
  getWorldScene: (...args) => effects.getScene(...args),
}));

import worldBuilderRoutes from './projects.js';

const mounts = [['/api/world-builder', worldBuilderRoutes]];
const assetPackPath = '/api/world-builder/projects/probe-world/scene/asset-pack';

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('World Builder asset pack export behind host control', () => {
  it('refuses remote password-free GET and HEAD before staging or streaming an asset pack', async () => {
    await expectRemoteRefusal(mounts, ['get', assetPackPath, undefined, effects.streamAssetPack]);
    const head = await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['head', assetPackPath]);
    expect(head.status).toBe(403);
    expect(effects.streamAssetPack).not.toHaveBeenCalled();
  });

  it('refuses managed-app credentials on asset pack export', async () => {
    const response = await callRoute(
      await hostControlApp('127.0.0.1', mounts),
      ['get', assetPackPath],
      { Authorization: 'Bearer mu1_example' },
    );
    expect([response.status, response.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(effects.streamAssetPack).not.toHaveBeenCalled();
  });

  it('allows local operators, signed-in operators, and delegated agent sessions to export asset packs', async () => {
    await expectAuthorizedWorkflows({
      auth,
      mounts,
      workflows: [['get', assetPackPath, undefined, effects.streamAssetPack, 200]],
    });

    const { createSession } = await import('../../services/auth.js');
    auth.enabled = true;
    const operator = await createSession();
    const response = await callRoute(
      await hostControlApp(REMOTE_ADDRESS, mounts),
      ['get', assetPackPath],
      { Authorization: `Bearer ${operator.token}` },
    );
    expect(response.status).toBe(200);
    expect(effects.streamAssetPack).toHaveBeenCalledTimes(3);
  });

  it('keeps sibling World Builder reads open to remote callers', async () => {
    const app = await hostControlApp(REMOTE_ADDRESS, mounts);
    const listRes = await callRoute(app, ['get', '/api/world-builder/projects']);
    expect(listRes.status).toBe(200);
    expect(effects.listProjects).toHaveBeenCalledTimes(1);

    const sceneRes = await callRoute(app, ['get', '/api/world-builder/projects/probe-world/scene']);
    expect(sceneRes.status).toBe(200);
    expect(effects.getScene).toHaveBeenCalledTimes(1);
  });
});
