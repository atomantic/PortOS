/**
 * GET /api/brain/links — the paginated read path (issue #3509).
 *
 * The route used to pull EVERY link record through `getLinks()`, then filter,
 * sort, and slice in memory: page cost scaled with the size of the whole
 * collection. These tests pin the replacement contract — the route hands the
 * filters and the window to `getLinksPage` and returns what it gets, and never
 * reaches for the whole collection.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';

vi.mock('../services/brain/brainStorage.js', async (importOriginal) => ({
  ...await importOriginal(),
  getLinks: vi.fn(),
  getLinksPage: vi.fn(),
  listLinkIds: vi.fn(),
  getLinkById: vi.fn(),
  getLinkByUrl: vi.fn(),
  updateLink: vi.fn(),
  updateLinkWith: vi.fn(),
  reorderLinks: vi.fn(),
  deleteLink: vi.fn(),
  getBuckets: vi.fn(),
  getBucketById: vi.fn(),
  updateBucket: vi.fn(),
  reorderBuckets: vi.fn()
}));
vi.mock('../services/brain/brainLinks.js', () => ({
  createLinkFromUrl: vi.fn(),
  cloneRepoInBackground: vi.fn(),
  createBucketAppended: vi.fn(),
  deleteBucketAndUnlinkChildren: vi.fn()
}));

vi.mock('../services/repoCloner.js', async () => {
  const actual = await vi.importActual('../services/repoCloner.js');
  return { isDerivedClonePath: vi.fn(actual.isDerivedClonePath), pullRepo: vi.fn(actual.pullRepo) };
});

vi.mock('../lib/bufferedSpawn.js', async (importOriginal) => ({
  ...await importOriginal(),
  bufferedSpawn: vi.fn(),
}));

vi.mock('../services/cos/cosTaskStore.js', () => ({ addTask: vi.fn() }));

vi.mock('../services/repoIntake.js', () => ({
  queueMalwareScan: vi.fn(),
  restudyRepoLink: vi.fn(),
}));

vi.mock('../services/malwareScanReports.js', () => ({
  prepareScanReportDirectory: vi.fn(),
  reportPathForId: vi.fn(() => '/tmp/report.md'),
  getScanReport: vi.fn(),
}));

vi.mock('../lib/openFolder.js', () => ({ openFolderInSystemExplorer: vi.fn() }));

import * as brainStorage from '../services/brain/brainStorage.js';
import * as brainLinks from '../services/brain/brainLinks.js';
import { queueMalwareScan, restudyRepoLink } from '../services/repoIntake.js';
import { isDerivedClonePath } from '../services/repoCloner.js';
import { bufferedSpawn } from '../lib/bufferedSpawn.js';
import { startRepoScanForApp } from '../services/managedUntrusted.js';
import linkRoutes from './brainLinks.js';

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/brain', linkRoutes);
  app.use(errorMiddleware);
  return app;
};

const app = buildApp();

const link = (id, extra = {}) => ({ id, url: `https://example.com/${id}`, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  brainStorage.getLinksPage.mockResolvedValue({ links: [], total: 0 });
});

describe('GET /api/brain/links', () => {
  it('returns the service page verbatim alongside the echoed window', async () => {
    brainStorage.getLinksPage.mockResolvedValue({ links: [link('a'), link('b')], total: 137 });

    const res = await request(app).get('/api/brain/links?limit=2&offset=10');

    expect(res.status).toBe(200);
    expect(res.body.links.map(l => l.id)).toEqual(['a', 'b']);
    // `total` is the count of everything MATCHING the filters, not the page size.
    expect(res.body).toMatchObject({ total: 137, limit: 2, offset: 10 });
  });

  it('delegates filtering, ordering, and pagination to getLinksPage', async () => {
    await request(app).get('/api/brain/links?linkType=repo&isRepo=true&limit=25&offset=50');

    expect(brainStorage.getLinksPage).toHaveBeenCalledTimes(1);
    expect(brainStorage.getLinksPage).toHaveBeenCalledWith({
      linkType: 'repo',
      isRepo: true,
      limit: 25,
      offset: 50,
    });
  });

  it('never pulls the whole collection to answer a page', async () => {
    brainStorage.getLinksPage.mockResolvedValue({ links: [link('a')], total: 5000 });

    const res = await request(app).get('/api/brain/links?limit=1');

    expect(res.status).toBe(200);
    expect(res.body.links).toHaveLength(1);
    // The O(N) read path is gone — this is the regression guard for #3509.
    expect(brainStorage.getLinks).not.toHaveBeenCalled();
  });

  it('applies the schema defaults when no window is given', async () => {
    await request(app).get('/api/brain/links');

    expect(brainStorage.getLinksPage).toHaveBeenCalledWith({
      linkType: undefined,
      isRepo: undefined,
      limit: 50,
      offset: 0,
    });
  });

  it('passes isRepo=false through as a boolean, not a truthy string', async () => {
    await request(app).get('/api/brain/links?isRepo=false');

    expect(brainStorage.getLinksPage).toHaveBeenCalledWith(
      expect.objectContaining({ isRepo: false }),
    );
  });

  it('maps the legacy isGitHubRepo query name to the host-neutral filter', async () => {
    await request(app).get('/api/brain/links?isGitHubRepo=true');

    expect(brainStorage.getLinksPage).toHaveBeenCalledWith(
      expect.objectContaining({ isRepo: true }),
    );
  });

  it('rejects an out-of-range limit before touching the service', async () => {
    const res = await request(app).get('/api/brain/links?limit=999999');

    expect(res.status).toBe(400);
    expect(brainStorage.getLinksPage).not.toHaveBeenCalled();
  });
});

describe('POST /api/brain/links/reorder', () => {
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const bucket = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('checks batch membership from the id listing, not the full records', async () => {
    const updates = [{ id: idA, bucketId: bucket, bucketOrder: 0 }];
    brainStorage.listLinkIds.mockResolvedValue([idA, idB]);
    brainStorage.reorderLinks.mockResolvedValue(updates);

    const res = await request(app).post('/api/brain/links/reorder').send({ updates });

    expect(res.status).toBe(200);
    expect(brainStorage.getLinks).not.toHaveBeenCalled();
    expect(brainStorage.reorderLinks).toHaveBeenCalledWith(updates);
  });

  it('still rejects the whole batch when an id is unknown', async () => {
    brainStorage.listLinkIds.mockResolvedValue([idA]);

    const res = await request(app).post('/api/brain/links/reorder').send({
      updates: [
        { id: idA, bucketId: bucket, bucketOrder: 0 },
        { id: idB, bucketId: bucket, bucketOrder: 1 },
      ],
    });

    expect(res.status).toBe(404);
    expect(brainStorage.reorderLinks).not.toHaveBeenCalled();
  });
});

describe('POST /api/brain/links/:id/clone', () => {
  const repoLink = (cloneStatus) => ({
    id: 'repo-link',
    url: 'https://github.com/acme/widgets',
    isRepo: true,
    cloneStatus,
  });

  it('starts a new clone for a link boot recovery reset to failed', async () => {
    brainStorage.getLinkById.mockResolvedValue(repoLink('failed'));
    brainLinks.cloneRepoInBackground.mockResolvedValue(repoLink('cloning'));

    const res = await request(app).post('/api/brain/links/repo-link/clone');

    expect(res.status).toBe(200);
    expect(brainLinks.cloneRepoInBackground).toHaveBeenCalledWith(
      'repo-link',
      'https://github.com/acme/widgets',
    );
  });

  it('surfaces the 409 from the locked claim when a concurrent start won', async () => {
    // Both requests read `failed` before either claimed; the claim inside the
    // link's write queue is the authority (#15155).
    brainStorage.getLinkById.mockResolvedValue(repoLink('failed'));
    brainLinks.cloneRepoInBackground.mockRejectedValue(
      new ServerError('Clone already in progress', { status: 409, code: 'CLONE_IN_PROGRESS' })
    );

    const res = await request(app).post('/api/brain/links/repo-link/clone');

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CLONE_IN_PROGRESS');
  });

  it('answers 404 when the link was deleted before the claim', async () => {
    brainStorage.getLinkById.mockResolvedValue(repoLink('none'));
    brainLinks.cloneRepoInBackground.mockResolvedValue(null);

    const res = await request(app).post('/api/brain/links/repo-link/clone');

    expect(res.status).toBe(404);
  });
});

describe('POST /api/brain/links/:id/pull', () => {
  let checkout;
  beforeAll(async () => {
    checkout = await mkdtemp(join(tmpdir(), 'portos-pull-'));
  });
  afterAll(() => rm(checkout, { recursive: true, force: true }));

  const pull = async ({ cloned = true, git } = {}) => {
    if (cloned) await mkdir(join(checkout, '.git'), { recursive: true });
    else await rm(join(checkout, '.git'), { recursive: true, force: true });
    brainStorage.getLinkById.mockResolvedValue({ id: 'repo-link', isRepo: true, localPath: checkout });
    isDerivedClonePath.mockReturnValueOnce(true);
    bufferedSpawn.mockResolvedValue(git);
    return request(app).post('/api/brain/links/repo-link/pull').send({});
  };

  it.each([
    ['a missing checkout', { cloned: false }, 409, 'NOT_CLONED'],
    ['a pull that runs out of time', { git: { success: false, timedOut: true, stdout: '', stderr: '' } }, 504, 'GIT_TIMEOUT'],
    ['a refused pull', { git: { success: false, code: 128, stdout: '', stderr: 'fatal: Not possible to fast-forward, aborting.' } }, 409, 'GIT_PULL_FAILED'],
  ])('answers %s with a typed status', async (_name, options, status, code) => {
    const res = await pull(options);

    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code);
  });

  it('redacts credentials in the refusal it passes on', async () => {
    const stderr = "fatal: unable to access 'https://user:example-secret@example.com/r.git/'";
    const res = await pull({ git: { success: false, code: 128, stdout: '', stderr } });

    expect(res.body.error).toContain('example.com/r.git/');
    expect(res.body.error).not.toContain('example-secret');
  });
});

describe('POST /api/brain/links/:id/study', () => {
  const cloned = () => ({
    id: 'repo-link',
    url: 'https://gitlab.com/example-group/example-repo',
    isRepo: true,
    cloneStatus: 'cloned',
    localPath: join(PATHS.repos, 'gitlab.com', 'example-group', 'example-repo'),
  });

  beforeEach(() => {
    brainStorage.getLinkById.mockResolvedValue(cloned());
    brainStorage.updateLinkWith.mockImplementation(async (id, fn) => {
      const fresh = await brainStorage.getLinkById(id);
      const patch = fn(fresh);
      return patch ? { ...fresh, ...patch } : null;
    });
  });

  it('queues the study with the brief and persists the pending run on the link', async () => {
    restudyRepoLink.mockResolvedValue({
      queued: true,
      taskId: 'task-1',
      pulled: { ok: true },
      linkPatch: { repoStudy: { taskId: 'task-1' } },
    });

    const res = await request(app)
      .post('/api/brain/links/repo-link/study')
      .send({ studyContext: 'look at its offline sync', targetAppId: 'portos-default' });

    expect(res.status).toBe(200);
    expect(restudyRepoLink).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'repo-link' }),
      // `pull` defaults on, so the button refreshes the checkout unless told not to.
      expect.objectContaining({ pull: true, studyContext: 'look at its offline sync', targetAppId: 'portos-default' }),
    );
    expect(res.body).toMatchObject({ taskId: 'task-1', pulled: { ok: true }, link: { repoStudy: { taskId: 'task-1' } } });
  });

  it('does not record the study on a link whose URL changed while it pulled', async () => {
    const moved = { ...cloned(), url: 'https://gitlab.com/example-group/other-repo', localPath: null, cloneStatus: 'none' };
    restudyRepoLink.mockImplementation(async () => {
      brainStorage.getLinkById.mockResolvedValue(moved);
      return { queued: true, taskId: 'task-1', pulled: { ok: true }, linkPatch: { repoStudy: { taskId: 'task-1' } } };
    });

    const res = await request(app).post('/api/brain/links/repo-link/study').send({});

    expect(res.status).toBe(200);
    expect(res.body.link).toEqual(moved);
  });

  it('refuses a recorded localPath that is not the derived clone path for the link URL', async () => {
    brainStorage.getLinkById.mockResolvedValue({ ...cloned(), localPath: '/srv/elsewhere/example-repo' });

    const res = await request(app).post('/api/brain/links/repo-link/study').send({});

    expect(res.status).toBe(400);
    expect(restudyRepoLink).not.toHaveBeenCalled();
  });

  it('409s when a study for the repo is already in flight', async () => {
    restudyRepoLink.mockResolvedValue({ queued: false, reason: 'duplicate' });

    const res = await request(app).post('/api/brain/links/repo-link/study').send({});

    expect(res.status).toBe(409);
    expect(brainStorage.updateLinkWith).not.toHaveBeenCalled();
  });

  it('maps a missing target app and an unknown reason to distinct errors', async () => {
    restudyRepoLink.mockResolvedValue({ queued: false, reason: 'app-not-found' });
    const missingApp = await request(app).post('/api/brain/links/repo-link/study').send({});
    expect(missingApp.status).toBe(400);
    expect(missingApp.body.code).toBe('APP_NOT_FOUND');

    // Anything the table doesn't name falls back to the clone-gone error rather
    // than to whichever branch happened to be last.
    restudyRepoLink.mockResolvedValue({ queued: false, reason: 'not-cloned' });
    const gone = await request(app).post('/api/brain/links/repo-link/study').send({});
    expect(gone.status).toBe(400);
    expect(gone.body.code).toBe('PATH_NOT_FOUND');
    expect(brainStorage.updateLinkWith).not.toHaveBeenCalled();
  });

  it('rejects a link that has no clone to study', async () => {
    brainStorage.getLinkById.mockResolvedValue({ ...cloned(), cloneStatus: 'none', localPath: null });

    const res = await request(app).post('/api/brain/links/repo-link/study').send({});

    expect(res.status).toBe(400);
    expect(restudyRepoLink).not.toHaveBeenCalled();
  });
});

describe('PUT /api/brain/links/:id', () => {
  const OLD_URL = 'https://github.com/example/old-repo';
  const NEW_URL = 'https://github.com/example/new-repo';
  let stored;
  beforeEach(() => {
    stored = {
      id: 'repo-link', url: OLD_URL, isRepo: true, tags: [],
      localPath: '/example/old-repo', cloneStatus: 'cloned', cloneError: null,
      cloneAttempt: 'attempt-old', cloneInstanceId: 'example-instance', cloneInterrupted: true,
      malwareScan: { reportId: 'report-old', status: 'completed', verdict: 'CLEAN' },
      repoStudy: { taskId: 'study-old' },
      repoIntake: { malwareScan: true },
    };
    brainStorage.getLinkById.mockImplementation(async () => stored);
    brainStorage.getLinkByUrl.mockImplementation(async url => (stored.url === url ? stored : null));
    brainStorage.updateLink.mockImplementation(async (id, patch) => (stored = { ...stored, ...patch }));
  });

  it('drops what belongs to the old repository and keeps the requested intake', async () => {
    const res = await request(app).put('/api/brain/links/repo-link').send({ url: NEW_URL });

    expect(res.status).toBe(200);
    expect(stored).toMatchObject({
      url: NEW_URL, localPath: null, cloneStatus: 'none', cloneError: null,
      cloneAttempt: null, cloneInstanceId: null, cloneInterrupted: false,
      malwareScan: null, repoStudy: null, repoIntake: { malwareScan: true },
    });
  });

  it('leaves the repository state alone when the same URL is sent back', async () => {
    const before = stored;

    const res = await request(app).put('/api/brain/links/repo-link').send({ url: OLD_URL, title: 'Renamed' });

    expect(res.status).toBe(200);
    expect(stored).toEqual({ ...before, title: 'Renamed' });
  });

  it('makes a managed app scan the new repository instead of reporting it clean', async () => {
    await request(app).put('/api/brain/links/repo-link').send({ url: NEW_URL });
    // The new repository has been cloned since.
    stored = { ...stored, cloneStatus: 'cloned', localPath: '/example/new-repo' };
    queueMalwareScan.mockResolvedValue({ queued: false, reason: 'duplicate' });

    const status = await startRepoScanForApp({ appId: 'example-app', repoScan: true }, { url: NEW_URL });

    expect(queueMalwareScan).toHaveBeenCalledWith(expect.objectContaining({ url: NEW_URL }));
    expect(status).toMatchObject({ url: NEW_URL, verdict: null });
    expect(status.status).not.toBe('clean');
  });
});
