import { afterAll, beforeEach, describe, it, vi } from 'vitest';
import { expectAuthorizedWorkflows, expectRemoteRefusal } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-mv-shot-code-host-') }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-mv-shot-code-host-') }));
afterAll(cleanupTempDataRoots);

// The code behind a shot is run with host access. Real router behind the real gates; every route that writes or
// removes what will run, or runs it, is a spy, so an unauthorized caller that reaches one is visible.
const state = vi.hoisted(() => ({ enabled: false }));
const store = vi.hoisted(() => ({
  writeShotCodeText: vi.fn(async () => ({ path: 'draw.py' })),
  deleteShotCode: vi.fn(async () => ({ keptUnlisted: 0 })),
}));
const versions = vi.hoisted(() => {
  const answer = async () => ({ scene: { sceneId: 'mvs-example' }, edit: null, copied: [] });
  return {
    forkShotCodeVersion: vi.fn(answer),
    switchShotCodeVersion: vi.fn(answer),
    copyIntoShotCodeVersion: vi.fn(answer),
    deleteShotCodeVersion: vi.fn(answer),
  };
});
const render = vi.hoisted(() => ({
  startShotCodeRender: vi.fn(async () => ({ job: { id: 'scr-example' } })),
  cancelShotCodeRender: vi.fn(() => true),
  shotCodeRenderLog: vi.fn(() => null),
}));

vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => state.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  getSettings: vi.fn(async () => ({})),
  updateSettingsWith: vi.fn(async (mutate) => mutate({})),
}));
vi.mock('../services/musicVideo/requireProject.js', () => ({ requireProject: vi.fn(async (id) => ({ id, scenes: [] })) }));
vi.mock('../services/musicVideo/shotCodeStore.js', async (importOriginal) => ({ ...await importOriginal(), ...store }));
vi.mock('../services/musicVideo/shotCodeVersions.js', () => versions);
vi.mock('../services/musicVideo/shotCodeRender.js', async (importOriginal) => ({ ...await importOriginal(), ...render }));

import shotCodeRoutes from './musicVideoShotCode.js';

const PROJECT = '/api/music-video/example-project';
const CODE = `${PROJECT}/scenes/mvs-example/code`;
const mounts = [['/api/music-video', shotCodeRoutes]];
const renderWorkflow = ['post', `${CODE}/render`, { run: 'node draw.mjs {out}' }, render.startShotCodeRender, 202];
const workflows = [
  ['put', `${PROJECT}/shot-code/file`, { path: 'draw.py', content: 'print("example")\n' }, store.writeShotCodeText, 200],
  ['delete', `${PROJECT}/shot-code?path=draw.py`, undefined, store.deleteShotCode, 200],
  ['post', `${CODE}/versions`, {}, versions.forkShotCodeVersion, 201],
  ['post', `${CODE}/versions/fork-v2-ab12/use`, undefined, versions.switchShotCodeVersion, 200],
  ['post', `${CODE}/versions/fork-v2-ab12/files`, { path: 'draw.py' }, versions.copyIntoShotCodeVersion, 201],
  ['delete', `${CODE}/versions/fork-v2-ab12`, undefined, versions.deleteShotCodeVersion, 200],
  renderWorkflow,
  ['post', `${PROJECT}/shot-code/jobs/scr-example/cancel`, undefined, render.cancelShotCodeRender, 200],
];

beforeEach(() => {
  vi.clearAllMocks();
  state.enabled = false;
});

describe('the code of Music Video shots behind the default-deny gate', () => {
  it('refuses a remote caller before a source write, a render log read, or a process', async () => {
    await expectRemoteRefusal(mounts, workflows[0]);
    await expectRemoteRefusal(mounts, renderWorkflow);
    await expectRemoteRefusal(mounts, ['get', `${PROJECT}/shot-code/jobs/scr-example/log`, undefined, render.shotCodeRenderLog]);
  });

  it('still writes, versions and draws for a local connection and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth: state, mounts, workflows });
  });
});
