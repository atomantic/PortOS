/**
 * Postgres-backed proof that a saved post's video download is recorded as
 * pending when the downloader accepts it and settles on the same action entry
 * from the downloader's terminal outcome, through the real video downloader.
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`.
 * yt-dlp, ffmpeg, the public post fetch and the CoS queue are mocked and the
 * video library is in memory; fixtures use placeholder handles and post ids.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkHealth, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../integrations/x/index.js', () => ({ executeXBrowserRead: vi.fn() }));
const net = vi.hoisted(() => ({ fetchPublicText: vi.fn() }));
vi.mock('../lib/safeUrlFetch.js', async (importOriginal) => ({ ...await importOriginal(), fetchPublicText: net.fetchPublicText }));
const cos = vi.hoisted(() => ({ addTask: vi.fn(), getTaskById: vi.fn() }));
vi.mock('./cos/cosTaskStore.js', () => cos);
vi.mock('./untrustedContent.js', () => ({ screenUntrustedContent: vi.fn(async () => ({ ok: true, safe: true })) }));

// The library: an in-memory video history whose publication a test can watch.
const library = vi.hoisted(() => ({ items: [], beforePublish: null }));
vi.mock('./videoGen/history.js', () => ({
  loadHistory: vi.fn(async () => library.items),
  mutateVideoHistory: vi.fn(async (mutate) => {
    await library.beforePublish?.();
    library.items = mutate(library.items);
  }),
}));
vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-x-saved-download-'),
}));
vi.mock('../lib/ytdlp.js', () => ({ findYtDlp: vi.fn(async () => 'yt-dlp') }));
vi.mock('../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  findFfmpeg: vi.fn(async () => 'ffmpeg'),
  generateThumbnail: vi.fn(async () => 'thumb.jpg'),
  probeVideoDuration: vi.fn(async () => 12),
}));
vi.mock('./ytdlpVideoImport.js', async (importOriginal) => ({ ...await importOriginal(), downloadVideoToDir: vi.fn() }));
vi.mock('./externalMediaCollection.js', () => ({ fileExternalMedia: vi.fn(async () => {}) }));
vi.mock('./mediaRemoteDelete.js', () => ({ deleteMediaAnywhere: vi.fn() }));
vi.mock('./videoGen/events.js', () => ({ videoGenEvents: { emit: vi.fn() } }));

const xSaved = await import('./xSaved.js');
const { downloadVideoToDir } = await import('./ytdlpVideoImport.js');
const { loadHistory } = await import('./videoGen/history.js');

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  else {
    await ensureSchema().catch(() => {});
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('services/xSavedDownloads.db.test', dbReady, skipReason);

const accountId = randomUUID();
const handle = `exd${Date.now().toString(36)}`.slice(0, 15);
const videoPost = { text: 'a short film', video: { variants: [] }, user: { screen_name: 'example_author' }, entities: { urls: [] } };
const complete = (videoId) => ({ outcome: 'complete', filename: `downloaded-${videoId}.mp4`, title: 'Example clip' });

const addPost = (remoteId) => xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
const downloadsOf = async (remoteId) => {
  const [post] = await xSaved.listSavedPosts(accountId, { remoteId });
  return post.actions.filter((entry) => entry.action === 'download-video');
};
const startDownload = async (remoteId) => (await xSaved.runSavedPostAction(accountId, remoteId, { action: 'download-video' })).result;
const settled = (remoteId) => vi.waitFor(async () => {
  const entries = await downloadsOf(remoteId);
  expect(entries.at(-1).status).not.toBe('pending');
  return entries;
});

afterAll(async () => {
  cleanupTempDataRoots();
  if (dbReady) await query('DELETE FROM x_accounts WHERE id = $1', [accountId]).catch(() => {});
});

describe.skipIf(!runDb)('saved X post video downloads', () => {
  beforeAll(async () => {
    await query(`INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)`, [accountId, handle]);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    library.items = [];
    library.beforePublish = null;
    net.fetchPublicText.mockResolvedValue(JSON.stringify(videoPost));
    cos.addTask.mockResolvedValue({ id: 'task-style-1' });
  });

  it('stays pending until the library entry exists, then reads done, and only then counts for a style study', async () => {
    await addPost('700');
    let finish;
    downloadVideoToDir.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const result = await startDownload('700');
    expect(result).toMatchObject({ action: 'download-video', status: 'pending', ref: { videoId: expect.any(String) } });
    const { videoId } = result.ref;
    expect((await downloadsOf('700')).map((entry) => entry.status)).toEqual(['pending']);

    // A study queued now is told the download is pending, not handed a file.
    await xSaved.runSavedPostAction(accountId, '700', { action: 'study-video-style' });
    expect(cos.addTask.mock.calls[0][0].description).toContain(`"downloadedVideoId":null,"pendingDownloadVideoId":"${videoId}"`);

    const atPublication = [];
    library.beforePublish = async () => { atPublication.push((await downloadsOf('700')).at(-1).status); };
    finish(complete(videoId));
    const [entry] = await settled('700');
    expect(atPublication).toEqual(['pending']);
    expect(entry).toMatchObject({ status: 'done', ref: { videoId }, settledAt: expect.any(String) });
    expect(library.items.map((item) => item.id)).toEqual([videoId]);

    // One study runs per post at a time: the first one blocked waiting on the
    // download, which frees the post for a new attempt now the file exists.
    const firstStudy = (await xSaved.listSavedPosts(accountId, { remoteId: '700' }))[0].actions
      .find((action) => action.action === 'study-video-style').ref;
    await xSaved.settleXSavedTaskChange({ action: 'updated', task: {
      id: firstStudy.taskId, status: 'blocked',
      metadata: { blockedReason: 'Waiting for the download', xSaved: { accountId, action: 'study-video-style', remoteIds: ['700'], studyId: firstStudy.studyId } },
    } });
    await xSaved.runSavedPostAction(accountId, '700', { action: 'study-video-style' });
    expect(cos.addTask.mock.calls[1][0].description).toContain(`"downloadedVideoId":"${videoId}"}`);
  });

  it("settles a failed download with the downloader's error, and a same-post retry keeps that history", async () => {
    await addPost('701');
    downloadVideoToDir.mockResolvedValueOnce({ outcome: 'failed', reason: 'ERROR: [twitter] 701: No video could be found in this post' });
    await startDownload('701');
    const [failed] = await settled('701');
    expect(failed).toMatchObject({ status: 'failed', error: 'ERROR: [twitter] 701: No video could be found in this post' });

    // A failed download is not an artifact a study may use.
    await xSaved.runSavedPostAction(accountId, '701', { action: 'study-video-style' });
    expect(cos.addTask.mock.calls[0][0].description).toContain('"downloadedVideoId":null}');

    downloadVideoToDir.mockImplementationOnce(async ({ filePrefix }) => complete(filePrefix.replace('downloaded-', '')));
    const retry = await startDownload('701');
    const entries = await settled('701');
    expect(entries.map((entry) => entry.status)).toEqual(['failed', 'done']);
    expect(entries[0]).toEqual(failed);
    expect(entries[1].ref.videoId).toBe(retry.ref.videoId);
  });

  it('settles a canceled download with a retry hint', async () => {
    await addPost('702');
    downloadVideoToDir.mockResolvedValueOnce({ outcome: 'canceled' });
    await startDownload('702');
    const [canceled] = await settled('702');
    expect(canceled).toMatchObject({ status: 'failed', error: expect.stringMatching(/canceled.*Run Download video again/) });
  });

  it('reconciles an interrupted pending download from the active jobs and library, keeping older entries readable', async () => {
    await addPost('703');
    const legacy = { action: 'just-liked', actor: 'operator', at: '2026-01-01T00:00:00.000Z', note: '', ref: {}, status: 'done' };
    const pending = (videoId) => ({ action: 'download-video', actor: 'agent', at: '2026-01-01T00:01:00.000Z', note: '', ref: { videoId }, status: 'pending' });
    await query('UPDATE x_saved_posts SET actions = $3 WHERE account_id = $1 AND remote_id = $2',
      [accountId, '703', JSON.stringify([legacy, pending('lost-job'), pending('published-job')])]);
    library.items = [{ id: 'published-job', source: 'download', filename: 'downloaded-published-job.mp4' }];

    // An unreadable library leaves the downloads pending: unknown is not failed.
    loadHistory.mockRejectedValueOnce(new Error('history unreadable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await downloadsOf('703')).map((entry) => entry.status)).toEqual(['pending', 'pending']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('history unreadable'));
    warn.mockRestore();

    const [post] = await xSaved.listSavedPosts(accountId, { remoteId: '703' });
    expect(post.actions[0]).toEqual(legacy);
    expect(post.actions[1]).toMatchObject({ status: 'failed', ref: { videoId: 'lost-job' }, error: expect.stringMatching(/stopped before.*Run Download video again/) });
    expect(post.actions[2]).toMatchObject({ status: 'done', ref: { videoId: 'published-job' } });
  });
});
