import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import express from '../lib/http/index.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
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

// Text only an operator may read, behind the real routers (#26188).
const privateText = vi.hoisted(() => {
  const mind = {
    persistentMindPrompt: { instructions: 'EXAMPLE-MIND-INSTRUCTIONS' },
    persistentMindPlaybook: { notes: ['EXAMPLE-MIND-NOTE'] },
    persistentMindCapabilities: { allowedAppIds: ['EXAMPLE-MIND-APP'] },
    // A setting that no list names.
    persistentMindExample: 'EXAMPLE-MIND-NEW-SETTING',
  };
  return { mind, config: { maxConcurrentAgents: 3, domainAutonomy: { cos: 'off' }, ...mind } };
});
vi.mock('../services/character.js', () => ({
  getCharacter: vi.fn(async () => ({
    name: 'Example', ageYears: 40.123456,
    events: [{ description: 'Task: EXAMPLE-TASK-TEXT' }, { description: 'JIRA EX-1: EXAMPLE-TICKET-SUMMARY' }],
  })),
}));
vi.mock('../services/cos/cosState.js', () => ({ getConfig: vi.fn(async () => privateText.config) }));
vi.mock('../services/cos/cos.js', () => ({
  getStatus: vi.fn(async () => ({ running: true, paused: false, config: privateText.config })),
  pause: vi.fn(), resume: vi.fn(), start: vi.fn(), stop: vi.fn(), updateConfig: vi.fn(),
}));
vi.mock('../services/domainUsage.js', () => ({ getAllDomainUsageToday: vi.fn(async () => ({})) }));
vi.mock('../services/memory/memoryEmbeddings.js', () => ({ reinitialize: vi.fn() }));
vi.mock('../services/autonomousJobs.js', () => ({
  getJob: vi.fn(async () => ({ id: 'job-example', name: 'Example job' })),
}));
vi.mock('../services/taskSchedule.js', () => ({
  getTaskPromptDetail: vi.fn(async () => ({ prompt: 'EXAMPLE-TASK-PROMPT', hasCustomPrompt: true })),
}));
vi.mock('../services/maintenanceRun.js', () => ({
  setMaintenanceRunArchived: vi.fn(), listMaintenanceRuns: vi.fn(), startMaintenanceRun: vi.fn(), stopMaintenanceRun: vi.fn(),
}));
vi.mock('../services/userActionScheduleLog.js', () => ({ logCosScheduleUpdate: vi.fn() }));

const effect = vi.fn();
const stub = (...paths) => {
  const router = express.Router();
  for (const path of paths) router.get(path, (_req, res) => { effect(); res.json({ ok: true }); });
  return router;
};

const mounts = [
  ['/api/cos', stub('/mind/recipes', '/mind/recipes/:recipeId', '/tasks', '/tasks/user', '/tasks/internal', '/tasks/:id',
    '/jobs/:id/notepad', '/jobs/:id/notepad/:key',
    '/agents/completed', '/agents/:id/stats', '/jobs', '/jobs/:id', '/actionable-insights',
    '/recent-tasks', '/activity/today', '/activity/while-away', '/templates/popular')],
  ['/api/apps', stub('/:id/agents', '/:id/task-types')],
  ['/api/conflict-journal', stub('/', '/:id')],
  ['/api/agents/activity', stub('/run-events/stats', '/run-events/run/:id')],
  ['/api/loops', stub('/', '/:id')],
  ['/api/notifications', stub('/')],
  ['/api/providers', stub('/bootstraps', '/services/:slug/credential-pool')],
];

const paths = [
  '/api/cos/mind/recipes', '/api/cos/mind/recipes/example', '/api/cos/tasks', '/api/cos/tasks/user',
  '/api/cos/tasks/internal', '/api/cos/tasks/example', '/api/cos/jobs/example/notepad', '/api/cos/jobs/example/notepad/key',
  '/api/cos/agents/completed', '/api/cos/agents/example/stats', '/api/cos/jobs',
  '/api/cos/actionable-insights', '/api/cos/recent-tasks', '/api/cos/activity/today',
  '/api/cos/activity/while-away', '/api/cos/templates/popular',
  '/api/apps/example/agents', '/api/apps/example/task-types', '/api/conflict-journal', '/api/conflict-journal/example',
  '/api/agents/activity/run-events/stats', '/api/agents/activity/run-events/run/example',
  '/api/loops', '/api/loops/example', '/api/notifications', '/api/providers/bootstraps',
  '/api/providers/services/example/credential-pool',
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

  it('refuses managed-app credentials and serves signed-in operator sessions on credential-pool reads', async () => {
    const path = '/api/providers/services/example/credential-pool';
    const managed = await callRoute(
      await hostControlApp('127.0.0.1', mounts),
      ['get', path],
      { Authorization: 'Bearer mu1_example' },
    );
    expect([managed.status, managed.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(effect).not.toHaveBeenCalled();

    const { createSession } = await import('../services/auth.js');
    auth.enabled = true;
    const operator = await createSession();
    const res = await callRoute(
      await hostControlApp(REMOTE_ADDRESS, mounts),
      ['get', path],
      { Authorization: `Bearer ${operator.token}` },
    );
    expect(res.status).toBe(200);
    expect(effect).toHaveBeenCalledTimes(1);
  });
});

describe('private text in character, CoS config and prompt reads (#26188)', () => {
  const textMounts = async () => [
    ['/api/character', (await import('./character.js')).default],
    ['/api/cos', (await import('./cosStatusRoutes.js')).default],
    ['/api/cos', (await import('./cosScheduleRoutes.js')).default],
    ['/api/prompts', (await import('./prompts.js')).createPortOSPromptsRoutes({ services: { prompts: {} } })],
  ];
  const REFUSED = {
    '/api/character': ['EXAMPLE-TASK-TEXT', 'EXAMPLE-TICKET-SUMMARY', '40.123456'],
    '/api/cos/schedule/task/example/prompt': ['EXAMPLE-TASK-PROMPT'],
  };
  const TRIMMED = ['/api/cos', '/api/cos/config'];
  const read = async (address, path, headers) => callRoute(await hostControlApp(address, await textMounts()), ['get', path], headers);

  it.each(Object.keys(REFUSED))('refuses remote password-free GET %s', async (path) => {
    const response = await read(REMOTE_ADDRESS, path);
    expect([response.status, response.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(JSON.stringify(response.body)).not.toMatch(/EXAMPLE-|40\.123/);
  });

  it.each(TRIMMED)('leaves every Persistent Mind setting out of remote password-free GET %s', async (path) => {
    const response = await read(REMOTE_ADDRESS, path);
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toMatch(/persistentMind|EXAMPLE-/);
    expect(response.body.config ?? response.body).toEqual({ maxConcurrentAgents: 3, domainAutonomy: { cos: 'off' } });
  });

  it('serves the full reads to a local caller, a signed-in operator and a delegated agent session', async () => {
    const { createSession } = await import('../services/auth.js');
    const bearer = async (options) => ({ Authorization: `Bearer ${(await createSession(options)).token}` });
    const callers = [[false, '127.0.0.1', {}], [true, REMOTE_ADDRESS, await bearer()], [true, REMOTE_ADDRESS, await bearer({ label: 'agent' })]];
    for (const [enabled, address, headers] of callers) {
      auth.enabled = enabled;
      for (const [path, texts] of Object.entries(REFUSED)) {
        const response = await read(address, path, headers);
        expect(response.status, path).toBe(200);
        for (const text of texts) expect(JSON.stringify(response.body), path).toContain(text);
      }
      for (const path of TRIMMED) {
        const { body } = await read(address, path, headers);
        expect(body.config ?? body, path).toEqual(privateText.config);
      }
    }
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

// Saved texts and feed subscriptions are operator reads (#27449). The stand-ins
// keep the gate's decision on method and path, which is all these mounts need.
describe('rapid reader shelf and feed reads behind the host-control gate (#27449)', () => {
  const readMounts = [
    ['/api/rapid-reader', stub('/accelerando', '/library', '/library/:id')],
    ['/api/feeds', stub('/', '/items', '/stats')],
  ];
  const readPaths = [
    '/api/rapid-reader/accelerando', '/api/rapid-reader/library', '/api/rapid-reader/library/example',
    '/api/feeds', '/api/feeds/items', '/api/feeds/stats',
  ];

  it.each(readPaths)('refuses remote password-free GET %s', async (path) => {
    await expectRemoteRefusal(readMounts, ['get', path, undefined, effect]);
  });

  it('serves the same reads to a local caller and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({
      auth, mounts: readMounts, workflows: readPaths.map((path) => ['get', path, undefined, effect, 200]),
    });
  });
});

describe('uncached PDF export GET routes behind the host-control gate', () => {
  const pdfMounts = [
    ['/api/decks', stub('/:id/print.pdf')],
    ['/api/tabletop', stub('/:id/print.pdf')],
    ['/api/pipeline', stub('/series/:id/seasons/:seasonId/volume.pdf', '/issues/:id/comic.pdf', '/series/:id/export/interior.pdf')],
  ];
  const pdfPaths = [
    '/api/decks/00000000-0000-4000-8000-000000000001/print.pdf',
    '/api/tabletop/00000000-0000-4000-8000-000000000001/print.pdf',
    '/api/pipeline/series/00000000-0000-4000-8000-000000000001/seasons/00000000-0000-4000-8000-000000000002/volume.pdf',
    '/api/pipeline/issues/00000000-0000-4000-8000-000000000001/comic.pdf',
    '/api/pipeline/series/00000000-0000-4000-8000-000000000001/export/interior.pdf',
  ];

  it.each(pdfPaths)('refuses remote password-free GET %s', async (path) => {
    await expectRemoteRefusal(pdfMounts, ['get', path, undefined, effect]);
  });

  it('serves all five PDF export routes to local callers, authenticated operator sessions, and delegated agent sessions', async () => {
    await expectAuthorizedWorkflows({
      auth, mounts: pdfMounts, workflows: pdfPaths.map((path) => ['get', path, undefined, effect, 200]),
    });

    const { createSession } = await import('../services/auth.js');
    auth.enabled = true;
    const operator = await createSession();
    for (const path of pdfPaths) {
      const before = effect.mock.calls.length;
      const res = await callRoute(
        await hostControlApp(REMOTE_ADDRESS, pdfMounts),
        ['get', path],
        { Authorization: `Bearer ${operator.token}` },
      );
      expect(res.status, path).toBe(200);
      expect(effect, path).toHaveBeenCalledTimes(before + 1);
    }
  });
});
