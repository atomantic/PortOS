import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import express from '../lib/http/index.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { PATHS } from '../lib/fileUtils.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { enqueueJob } from '../services/mediaJobQueue/index.js';
import { cdpRequest } from '../services/browserService.js';
import { renderComposition } from '../services/htmlComposition/index.js';
import router from './htmlComposition.js';

vi.mock('../lib/fileUtils.js', async original => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-launch-admission-'),
}));
vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob: vi.fn(async () => ({ jobId: 'example-job', status: 'queued' })),
  attachSseClient: vi.fn(), cancelJob: vi.fn(),
}));
vi.mock('../services/browserService.js', () => ({ cdpRequest: vi.fn() }));
vi.mock('../services/apps.js', () => ({
  getAppById: async id => id === 'example' ? { id, repoPath: join(PATHS.data, 'fixture-repo') } : null,
}));
const app = express();
app.use(express.json());
app.use('/api/html-composition', router);
app.use(errorMiddleware);
const storyboard = () => ({ posterSec: 5, scenes: [{ kind: 'brand', durationSec: 20,
  lines: [{ text: 'Plan your next great project', wordCount: 5, holdSec: 2 }],
}] });
let directory;
let runId;
const evidenceStoryboard = (path, encode = text => text) => {
  const plan = storyboard();
  plan.scenes[0].durationSec = 2;
  plan.scenes.unshift({ kind: 'ui', durationSec: 18, evidence: [path], lines: [] });
  return put('storyboard.json', encode(JSON.stringify(plan)));
};
const appLaunch = () => ({ launchVideo: { targetDurationSec: 20, appId: 'example', runId } });
const put = (name, text) => writeFile(join(PATHS.data, directory, name), text);
const submit = (extra = {}) => request(app).post('/api/html-composition/render').send({
  directory, launchVideo: { targetDurationSec: 20 }, ...extra,
});
beforeEach(async () => {
  vi.clearAllMocks();
  runId = randomUUID();
  directory = `launch-videos/example/${runId}/composition`;
  await mkdir(join(PATHS.data, directory), { recursive: true });
  await put('index.html', '<html><body>A fictional product demo</body></html>');
  await put('plan.md', '## Style sheet\nShow entry, action, then result with fictional stand-ins.');
  await put('caption.txt', 'Turn a project into a clear plan.');
  await put('storyboard.json', JSON.stringify(storyboard()));
});
afterAll(cleanupTempDataRoots);

describe('launch-video render admission', () => {
  it('requires the style sheet as the opening section of a new plan, and admits a legacy revision', async () => {
    await put('plan.md', 'Legacy plan with a mention of ## Style sheet.');
    const refused = await submit();
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      error: 'plan.md must include a "## Style sheet" section',
      code: 'LAUNCH_VIDEO_INVALID',
    });
    expect(enqueueJob).not.toHaveBeenCalled();
    const legacy = storyboard();
    delete legacy.scenes[0].kind;
    await put('storyboard.json', JSON.stringify(legacy));
    expect((await submit({ launchVideo: { ...appLaunch().launchVideo, sourceVideoId: 'legacy-take' } })).status).toBe(202);
    await put('storyboard.json', JSON.stringify(storyboard()));
    await put('plan.md', '## Style sheet\nMeasured pacing and precise UI motion.');
    expect((await submit()).status).toBe(202);
  });
  it.each([
    ['index.html', 'alice@example.com', 'email-address'],
    ['caption.txt', `ghp_${'a'.repeat(25)}`, 'secret-token'],
    ['plan.md', 'host-example.local', 'network-host'],
    ['notes.txt', '192.0.2.10', 'ip-literal'],
  ])('refuses detected private text in %s without echoing it, and accepts correction', async (file, value, code) => {
    await put(file, value);
    const denied = await submit();
    expect(denied.status).toBe(400);
    expect(JSON.stringify(denied.body)).toContain(`${code} in /${file}`);
    expect(JSON.stringify(denied.body)).not.toContain(value);
    expect(enqueueJob).not.toHaveBeenCalled();
    await put(file, file === 'plan.md' ? '## Style sheet\nFictional product content' : 'Fictional product content');
    expect((await submit()).status).toBe(202);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });
  it('rejects the five-word 0.9s line and a fabricated word count', async () => {
    const plan = storyboard();
    plan.scenes[0].lines[0].holdSec = 0.9;
    await put('storyboard.json', JSON.stringify(plan));
    const denied = await submit();
    expect(denied.status).toBe(400);
    expect(JSON.stringify(denied.body)).toContain('scene 1 line 1');
    plan.scenes[0].lines[0].wordCount = 1;
    await put('storyboard.json', JSON.stringify(plan));
    expect(JSON.stringify((await submit()).body)).toContain('wordCount');
    expect(enqueueJob).not.toHaveBeenCalled();
  });
  it.each([
    plan => { plan.scenes[0].durationSec = 14; },
    plan => { plan.scenes[0].durationSec = 23; },
    plan => { plan.posterSec = 20; },
    plan => { plan.scenes[0].lines[0].holdSec = 21; },
  ])('refuses invalid timeline bounds', async change => {
    const plan = storyboard();
    change(plan);
    await put('storyboard.json', JSON.stringify(plan));
    expect((await submit()).status).toBe(400);
    expect(enqueueJob).not.toHaveBeenCalled();
  });
  it('admits a two-minute storyboard while retaining target matching', async () => {
    const plan = storyboard();
    plan.scenes[0].durationSec = 120;
    await put('storyboard.json', JSON.stringify(plan));
    expect((await submit({ launchVideo: { targetDurationSec: 120 } })).status).toBe(202);
    expect((await submit({ launchVideo: { targetDurationSec: 60 } })).status).toBe(400);
  });
  it('cannot omit the gate for a launch-videos directory', async () => {
    expect((await submit({ launchVideo: undefined })).status).toBe(400);
    // A proof checks one framing; several formats belong only to the final render.
    expect((await submit({ formats: ['landscape', 'vertical'], proof: { everySec: 1 } })).status).toBe(400);
    expect(enqueueJob).not.toHaveBeenCalled();
  });
  it('fails closed on uninspectable raster assets', async () => {
    await put('screen.png', Buffer.from([0, 1, 2]));
    expect((await submit()).status).toBe(400);
    expect(enqueueJob).not.toHaveBeenCalled();
  });
  it('requires evidence to resolve to a regular, non-credential file within the app repository', async () => {
    const repo = join(PATHS.data, 'fixture-repo');
    const outside = join(PATHS.data, 'fixture-repo-sibling');
    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, 'private.js'), 'Private fixture.');
    await writeFile(join(repo, '.env.example'), 'Example credential settings.');
    await writeFile(join(repo, 'src', 'view.js'), 'Example view.');
    await symlink(outside, join(repo, 'external'), 'junction');
    if (process.platform !== 'win32') await symlink('.env.example', join(repo, 'view.js'));

    for (const path of ['src/missing.js', 'external/private.js', '../outside.js', 'src', '.env.example',
      ...(process.platform === 'win32' ? [] : ['view.js'])]) {
      await evidenceStoryboard(path);
      const response = await submit(appLaunch());
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        error: expect.stringContaining(`storyboard.json scene 1 evidence "${path}"`),
        code: 'LAUNCH_VIDEO_INVALID',
      });
    }
    expect(enqueueJob).not.toHaveBeenCalled();

    await evidenceStoryboard('src/view.js');
    expect((await submit(appLaunch())).status).toBe(202);
    const { params } = enqueueJob.mock.calls[0][0];
    await rm(join(repo, 'src', 'view.js'));
    await expect(renderComposition({ ...params, jobId: randomUUID() })).rejects.toThrow('scene 1 evidence "src/view.js"');
    expect(cdpRequest).not.toHaveBeenCalled();
  });
  it('refuses and redacts a private evidence path even when JSON escapes hide it', async () => {
    await evidenceStoryboard('src/alice@example.com', text => text.replace('@', '\\u0040'));
    const response = await submit(appLaunch());
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('storyboard.json scene 1 evidence "src/<email>": private paths cannot be cited');
    expect(enqueueJob).not.toHaveBeenCalled();
  });
  it('rechecks the style sheet in the frozen assets before opening the browser', async () => {
    expect((await submit()).status).toBe(202);
    const { params } = enqueueJob.mock.calls[0][0];
    await put('plan.md', 'The style sheet was removed after admission.');
    await expect(renderComposition({ ...params, jobId: randomUUID() })).rejects.toThrow('plan.md must include a "## Style sheet" section');
    expect(cdpRequest).not.toHaveBeenCalled();
  });
  it('rechecks files changed after admission before opening the browser', async () => {
    expect((await submit()).status).toBe(202);
    const { params } = enqueueJob.mock.calls[0][0];
    await put('caption.txt', 'alice@example.com');
    await expect(renderComposition({ ...params, jobId: randomUUID() })).rejects.toThrow('email-address in /caption.txt');
    expect(cdpRequest).not.toHaveBeenCalled();
  });
});
