/**
 * Postgres-backed proof of the saved-post (likes and bookmarks) watch: the first
 * check records a baseline, later checks queue one triage task for new posts, and
 * actions record their outcome on the post.
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`.
 * The browser read, public post fetch and CoS queue are mocked; fixtures use
 * placeholder handles and a per-run account id.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkHealth, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const browser = vi.hoisted(() => ({ executeXBrowserRead: vi.fn() }));
vi.mock('../integrations/x/index.js', () => browser);
const net = vi.hoisted(() => ({ fetchPublicText: vi.fn() }));
vi.mock('../lib/safeUrlFetch.js', async (importOriginal) => ({ ...await importOriginal(), fetchPublicText: net.fetchPublicText }));
const cos = vi.hoisted(() => ({ addTask: vi.fn(), getTaskById: vi.fn() }));
vi.mock('./cos/cosTaskStore.js', () => cos);
const downloads = vi.hoisted(() => ({ startVideoDownload: vi.fn() }));
vi.mock('./videoDownload.js', () => downloads);

const mind = vi.hoisted(() => ({
  getPersistentMindState: vi.fn(async () => ({ enabled: true, started: true, status: 'idle' })),
  wakePersistentMind: vi.fn(async () => ({})),
}));
vi.mock('./persistent/persistentMindSupervisor.js', () => mind);
const cosState = vi.hoisted(() => ({ loadState: vi.fn(async () => ({ config: {} })) }));
vi.mock('./cos/cosState.js', () => cosState);

const xSaved = await import('./xSaved.js');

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
const runDb = requireDbOrSkip('services/xSaved.db.test', dbReady, skipReason);

const accountId = randomUUID();
const handle = `ex${Date.now().toString(36)}`.slice(0, 15);
const post = (remoteId) => ({ remoteId, authorHandle: 'example_author', body: 'placeholder', remoteCreatedAt: null, sourceUrl: '' });
const videoPost = { text: 'a short film', video: { variants: [] }, user: { screen_name: 'example_author' }, entities: { urls: [] } };

afterAll(async () => {
  if (dbReady) await query('DELETE FROM x_accounts WHERE id = $1', [accountId]).catch(() => {});
});

describe.skipIf(!runDb)('saved X post watch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    net.fetchPublicText.mockResolvedValue(JSON.stringify(videoPost));
    cos.addTask.mockResolvedValue({ id: 'task-x-saved-1' });
    cos.getTaskById.mockResolvedValue({ id: 'task-x-saved-1', status: 'pending' });
  });

  it('records a baseline first, then queues one triage task for newly saved posts', async () => {
    await query(`INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)`, [accountId, handle]);
    await xSaved.updateSavedWatch(accountId, { enabled: true, sources: ['like'], triage: 'agent' });

    browser.executeXBrowserRead.mockResolvedValue({ posts: [post('100'), post('101')] });
    const first = await xSaved.checkSavedPosts(accountId);
    expect(first).toMatchObject({ added: 0, baseline: 2 });
    expect(cos.addTask).not.toHaveBeenCalled();
    expect((await xSaved.listSavedPosts(accountId, { state: 'baseline' })).map((p) => p.remoteId).sort()).toEqual(['100', '101']);

    browser.executeXBrowserRead.mockResolvedValue({ posts: [post('102'), post('100')] });
    const second = await xSaved.checkSavedPosts(accountId);
    expect(second).toMatchObject({ added: 1, baseline: 0, triage: { mode: 'agent', queued: 1, taskId: 'task-x-saved-1' } });
    expect(cos.addTask).toHaveBeenCalledTimes(1);
    expect(cos.addTask.mock.calls[0][0]).toMatchObject({ noCodeOutput: true, metadata: { xSaved: { accountId, action: 'triage', remoteIds: ['102'] } } });
    const [triaging] = await xSaved.listSavedPosts(accountId, { state: 'triaging' });
    expect(triaging).toMatchObject({ remoteId: '102', triageTaskId: 'task-x-saved-1', signals: { readable: true, hasVideo: true } });
    expect(triaging.suggestions.map((s) => s.action)).toEqual(['download-video', 'study-video-style']);
  });

  it('joins an overlapping check instead of reading the pages again', async () => {
    browser.executeXBrowserRead.mockResolvedValue({ posts: [post('100')] });
    const [a, b] = await Promise.all([xSaved.checkSavedPosts(accountId), xSaved.checkSavedPosts(accountId, { trigger: 'schedule' })]);
    expect(b).toBe(a);
    expect(browser.executeXBrowserRead).toHaveBeenCalledTimes(1);
  });

  it('baselines each source on its own first successful read', async () => {
    const other = randomUUID();
    await query(`INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example two', $2)`, [other, `${handle}b`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like', 'bookmark'], triage: 'agent' });
      browser.executeXBrowserRead.mockImplementation(async (_name, { kind }) => {
        if (kind === 'bookmark') throw new Error('Sign in to X in the PortOS browser');
        return { posts: [post('200')] };
      });
      await expect(xSaved.checkSavedPosts(other)).resolves.toMatchObject({ added: 0, baseline: 1 });

      // Bookmarks recover with historical saves: recorded, not triaged.
      browser.executeXBrowserRead.mockImplementation(async (_name, { kind }) => ({ posts: kind === 'bookmark' ? [post('300'), post('301')] : [post('200')] }));
      await expect(xSaved.checkSavedPosts(other)).resolves.toMatchObject({ added: 0, baseline: 2 });
      expect(cos.addTask).not.toHaveBeenCalled();
      expect((await xSaved.listSavedPosts(other, { state: 'baseline' })).map((p) => p.remoteId).sort()).toEqual(['200', '300', '301']);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('drains a batch larger than the cap over later checks with no new saves', async () => {
    const other = randomUUID();
    await query(`INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example three', $2)`, [other, `${handle}c`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'agent', ignoreOwnReplyLikes: false });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      const many = Array.from({ length: 39 }, (_, i) => post(String(1000 + i)));
      browser.executeXBrowserRead.mockResolvedValue({ posts: many });
      cos.addTask.mockResolvedValueOnce({ id: 'task-batch-1' }).mockResolvedValueOnce({ id: 'task-batch-2' });
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 39, triage: { queued: 30, taskId: 'task-batch-1' } });

      // Same list again: nothing new, but the 9 still pending are queued.
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 0, triage: { queued: 9, taskId: 'task-batch-2' } });
      expect(await xSaved.listSavedPosts(other, { state: 'new' })).toEqual([]);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('releases posts a finished triage task left undecided without re-queuing them', async () => {
    cos.getTaskById.mockResolvedValue({ id: 'task-x-saved-1', status: 'completed' });
    browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
    await xSaved.checkSavedPosts(accountId);
    expect(cos.addTask).not.toHaveBeenCalled();
    const [released] = await xSaved.listSavedPosts(accountId, { remoteId: '102' });
    expect(released).toMatchObject({ state: 'new', triageTaskId: 'task-x-saved-1' });
  });

  it("queues undecided posts for the Persistent Mind only while it owns the account's triage", async () => {
    const mine = (result) => result.posts.filter((p) => p.accountId === accountId).map((p) => p.remoteId);
    expect(mine(await xSaved.listMindSavedPosts({ limit: 30 }))).toEqual([]);
    await xSaved.updateSavedWatch(accountId, { triage: 'mind' });
    const queue = await xSaved.listMindSavedPosts({ limit: 30 });
    expect(mine(queue)).toEqual(['102']);
    expect(queue.total).toBeGreaterThanOrEqual(1);
    await xSaved.updateSavedWatch(accountId, { triage: 'agent' });
  });

  it('wakes a running Mind for a fresh save only while its X signal is on, keeping the post queued either way', async () => {
    const other = randomUUID();
    await query(`INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)`, [other, `${handle}w`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'mind' });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [post('300')] });
      await xSaved.checkSavedPosts(other);

      cosState.loadState.mockResolvedValue({ config: { persistentMindWakeSignals: { signals: { 'x-saved': { enabled: false } } } } });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [post('301'), post('300')] });
      expect((await xSaved.checkSavedPosts(other)).triage).toMatchObject({ mode: 'mind', woke: false });
      expect(mind.wakePersistentMind).not.toHaveBeenCalled();

      cosState.loadState.mockResolvedValue({ config: {} });
      expect((await xSaved.listMindSavedPosts({ limit: 30 })).posts.map((p) => p.remoteId)).toContain('301');
      browser.executeXBrowserRead.mockResolvedValue({ posts: [post('302'), post('301'), post('300')] });
      expect((await xSaved.checkSavedPosts(other)).triage).toMatchObject({ mode: 'mind', woke: true });
      expect(mind.wakePersistentMind).toHaveBeenCalledTimes(1);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('records action outcomes and closes a post marked just liked', async () => {
    downloads.startVideoDownload.mockResolvedValue({ jobId: 'job-1' });
    const { result } = await xSaved.runSavedPostAction(accountId, '102', { action: 'download-video' }, { actor: 'agent' });
    expect(result).toMatchObject({ action: 'download-video', status: 'done', ref: { videoId: 'job-1' }, actor: 'agent' });
    expect(downloads.startVideoDownload).toHaveBeenCalledWith('https://x.com/example_author/status/102');

    downloads.startVideoDownload.mockRejectedValue(new Error('yt-dlp not found on PATH'));
    await expect(xSaved.runSavedPostAction(accountId, '102', { action: 'download-video' })).rejects.toThrow('yt-dlp');

    const { post: closed } = await xSaved.runSavedPostAction(accountId, '102', { action: 'just-liked', note: 'Liked for the joke' });
    expect(closed).toMatchObject({ state: 'done', note: 'Liked for the joke', decidedBy: 'operator' });
    expect(closed.actions.map((a) => a.status)).toEqual(['done', 'failed', 'done']);
  });

  it('adds a post by URL and puts a baseline post back in the queue', async () => {
    const added = await xSaved.addSavedPost(accountId, 'https://x.com/example_author/status/101?s=46');
    expect(added).toMatchObject({ remoteId: '101', state: 'new', triageTaskId: null });
    expect(added.sources).toEqual(['like', 'manual']);
  });

  it('stores immediate reply-parent context while keeping video eligibility scoped to the saved reply', async () => {
    net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({
      id_str: '402',
      text: 'Incredible animation',
      user: { screen_name: 'reply_author' },
      in_reply_to_status_id_str: '401',
      in_reply_to_screen_name: 'parent_author',
      parent: {
        id_str: '401',
        user: { screen_name: 'parent_author' },
        text: 'Original animation clip',
        video: { variants: [] },
        mediaDetails: [{ type: 'video' }],
      },
      entities: { urls: [] },
    }));
    const saved = await xSaved.addSavedPost(accountId, 'https://x.com/reply_author/status/402');
    expect(saved.signals).toMatchObject({
      readable: true,
      hasVideo: false,
      replyParent: {
        statusId: '401',
        url: 'https://x.com/i/status/401',
        authorHandle: 'parent_author',
        text: 'Original animation clip',
        hasVideo: true,
        imageCount: 0,
      },
    });
    expect(saved.suggestions.map((s) => s.action)).toEqual(['just-liked']);
    await expect(xSaved.runSavedPostAction(accountId, '402', { action: 'download-video' })).rejects.toThrow('This post has no video');
    expect(downloads.startVideoDownload).not.toHaveBeenCalled();
  });

  it('stores quotedPost context, keeps video eligibility on the saved post, and passes quoted repo provenance to research', async () => {
    net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({
      id_str: '502',
      text: 'This demo looks awesome',
      user: { screen_name: 'reactor_author' },
      quoted_tweet: {
        id_str: '501',
        user: { screen_name: 'builder_author' },
        text: 'Released our open-source CLI tool',
        video: { variants: [] },
        mediaDetails: [{ type: 'video' }],
        entities: { urls: [{ expanded_url: 'https://github.com/example-org/example-cli' }] },
      },
      entities: { urls: [] },
    }));
    const saved = await xSaved.addSavedPost(accountId, 'https://x.com/reactor_author/status/502');
    expect(saved.signals).toMatchObject({
      readable: true,
      hasVideo: false,
      software: false,
      repos: [],
      quotesPost: true,
      quotedPost: {
        statusId: '501',
        url: 'https://x.com/i/status/501',
        authorHandle: 'builder_author',
        text: 'Released our open-source CLI tool',
        hasVideo: true,
        imageCount: 0,
        repos: [{ forge: 'github', slug: 'example-org/example-cli' }],
        software: true,
      },
    });
    expect(saved.suggestions).toEqual([
      { action: 'research-software', reason: 'The quoted post links example-org/example-cli.' },
    ]);
    await expect(xSaved.runSavedPostAction(accountId, '502', { action: 'download-video' })).rejects.toThrow('This post has no video');
    expect(downloads.startVideoDownload).not.toHaveBeenCalled();

    await xSaved.runSavedPostAction(accountId, '502', { action: 'research-software' });
    expect(cos.addTask).toHaveBeenCalledTimes(1);
    expect(cos.addTask.mock.calls[0][0].description).toContain('"repositories":[]');
    expect(cos.addTask.mock.calls[0][0].description).toContain('"quotedPost":{"statusId":"501","url":"https://x.com/i/status/501","repositories":["example-org/example-cli"],"software":true}');
  });
  it('skips like-only replies to the watched account, and lets bookmarks and manual saves override', async () => {
    const other = randomUUID();
    const owner = 'example_owner';
    const ownReply = (id) => ({
      id_str: id, text: 'Reply text', in_reply_to_status_id_str: '950',
      in_reply_to_screen_name: 'EXAMPLE_OWNER', user: { screen_name: 'reply_author' }, entities: { urls: [] },
    });
    const liked = ['951', '952', '953', '954'];
    let bookmarks = [];
    let likes = [];
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)", [other, owner]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like', 'bookmark'], triage: 'mind' });
      expect((await xSaved.getSavedWatch(other)).ignoreOwnReplyLikes).toBe(true);
      browser.executeXBrowserRead.mockImplementation(async (_name, { kind }) => ({
        posts: (kind === 'like' ? likes : bookmarks).map(post),
      }));
      await xSaved.checkSavedPosts(other);
      likes = liked;
      net.fetchPublicText.mockImplementation(async (url) => {
        const id = new URL(url).searchParams.get('id');
        const data = ownReply(id);
        if (id === '954') delete data.in_reply_to_screen_name;
        return JSON.stringify(data);
      });

      const result = await xSaved.checkSavedPosts(other);
      // Unknown authors are not guessed. Only the confirmed parent match is hidden.
      expect(result).toMatchObject({ added: 1, triage: { mode: 'mind', woke: true } });
      const pending = async () => (await xSaved.listMindSavedPosts({ limit: 30 })).posts
        .filter(row => row.accountId === other).map(row => row.remoteId).sort();
      expect(await pending()).toEqual(['954']);
      expect((await xSaved.listSavedPosts(other, { state: 'new' })).map(row => row.remoteId)).toEqual(['954']);
      expect((await xSaved.listSavedPosts(other, { remoteId: '951' }))[0].sources).toEqual(['like']);

      bookmarks = ['951'];
      expect((await xSaved.checkSavedPosts(other)).added).toBe(1);
      expect(await pending()).toEqual(['951', '954']);
      await xSaved.addSavedPost(other, 'https://x.com/reply_author/status/952');
      expect(await pending()).toEqual(['951', '952', '954']);

      await xSaved.updateSavedWatch(other, { triage: 'agent' });
      await xSaved.checkSavedPosts(other);
      expect(cos.addTask.mock.lastCall?.[0]?.metadata.xSaved.remoteIds.sort()).toEqual(['951', '952', '954']);
      await xSaved.updateSavedWatch(other, { ignoreOwnReplyLikes: false });
      await xSaved.checkSavedPosts(other);
      expect(cos.addTask.mock.lastCall?.[0]?.metadata.xSaved.remoteIds).toEqual(['953']);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('holds likes beyond the inspection budget and wakes Mind only for the eligible one', async () => {
    const other = randomUUID();
    const owner = 'example_budget';
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)", [other, owner]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'mind' });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      browser.executeXBrowserRead.mockResolvedValue({ posts: Array.from({ length: 26 }, (_, index) => post(String(960 + index))) });
      net.fetchPublicText.mockImplementation(async (url) => {
        const id = new URL(url).searchParams.get('id');
        return JSON.stringify({
          id_str: id, text: 'Reply', user: { screen_name: 'example_guest' },
          in_reply_to_status_id_str: '955', in_reply_to_screen_name: id === '985' ? 'example_other' : owner,
        });
      });
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 0, triage: { queued: 0 } });
      expect(mind.wakePersistentMind).not.toHaveBeenCalled();
      expect((await xSaved.listMindSavedPosts({ limit: 30 })).posts.some(row => row.accountId === other)).toBe(false);
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 1, triage: { woke: true } });
      expect(mind.wakePersistentMind).toHaveBeenCalledTimes(1);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

});
