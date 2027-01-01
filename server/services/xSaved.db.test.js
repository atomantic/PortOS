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
import pg from 'pg';
import { checkHealth, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { toPgJson } from '../lib/pgJson.js';
import { X_SAVED_SIGNALS_VERSION } from '../lib/xSavedPosts.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import xRoutes from '../routes/x.js';
import partialNote from '../lib/fixtures/xSavedPartialNote.json' with { type: 'json' };

vi.mock('./x.js', () => ({}));

const browser = vi.hoisted(() => ({ executeXBrowserRead: vi.fn() }));
vi.mock('../integrations/x/index.js', () => browser);
const net = vi.hoisted(() => ({ fetchPublicText: vi.fn() }));
vi.mock('../lib/safeUrlFetch.js', async (importOriginal) => ({ ...await importOriginal(), fetchPublicText: net.fetchPublicText }));
const cos = vi.hoisted(() => ({ addTask: vi.fn(), getTaskById: vi.fn() }));
vi.mock('./cos/cosTaskStore.js', () => cos);
vi.mock('./untrustedContent.js', () => ({ screenUntrustedContent: vi.fn(async () => ({ ok: true, safe: true })) }));
const downloads = vi.hoisted(() => ({ startVideoDownload: vi.fn(), getVideoDownloadOutcome: vi.fn(async () => ({ outcome: 'running' })) }));
vi.mock('./videoDownload.js', () => downloads);
const moodBoards = vi.hoisted(() => ({ listBoardNames: vi.fn(), createBoard: vi.fn(), importXPost: vi.fn() }));
vi.mock('./moodBoard/index.js', async importOriginal => ({ ...await importOriginal(), ...moodBoards }));
const videoHistory = vi.hoisted(() => ({ getHistoryItem: vi.fn() }));
vi.mock('./videoGen/history.js', () => videoHistory);

const render = vi.hoisted(() => ({ executeImageGenerate: vi.fn(), submitVideoGenJob: vi.fn(), proposeMindRender: vi.fn() }));
vi.mock('./persistent/mindRenderProposals.js', () => ({ proposeMindRender: render.proposeMindRender }));
vi.mock('./imageGen/submitJob.js', () => ({ executeImageGenerate: render.executeImageGenerate }));
vi.mock('./videoGen/submitJob.js', () => ({ submitVideoGenJob: render.submitVideoGenJob }));

const mind = vi.hoisted(() => ({
  getPersistentMindState: vi.fn(async () => ({ enabled: true, started: true, status: 'idle' })),
  wakePersistentMind: vi.fn(async () => ({})),
}));
vi.mock('./persistent/persistentMindSupervisor.js', () => mind);
const cosState = vi.hoisted(() => ({ loadState: vi.fn(async () => ({ config: {} })), getConfig: vi.fn(async () => ({})) }));
vi.mock('./cos/cosState.js', () => cosState);

const xSaved = await import('./xSaved.js');
const { screenUntrustedContent } = await import('./untrustedContent.js');
const { xSavedAdapterHandlers } = await import('./cos/tools/xSavedTools.js');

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
const lookupSource = (url) => {
  const host = new URL(url).hostname;
  return host === 'api.fxtwitter.com' ? 'fxtwitter' : host === 'api.vxtwitter.com' ? 'vxtwitter' : 'syndication';
};
// Each preview read tries syndication first; the FxTwitter and VxTwitter fallbacks follow only when it fails.
const syndicationReads = () => net.fetchPublicText.mock.calls.filter(([url]) => lookupSource(url) === 'syndication').length;

afterAll(async () => {
  if (dbReady) await query('DELETE FROM x_accounts WHERE id = $1', [accountId]).catch(() => {});
});

describe.skipIf(!runDb)('saved X post watch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    net.fetchPublicText.mockResolvedValue(JSON.stringify(videoPost));
    cos.addTask.mockResolvedValue({ id: 'task-x-saved-1' });
    cos.getTaskById.mockResolvedValue({ id: 'task-x-saved-1', status: 'pending' });
    cosState.loadState.mockResolvedValue({ config: {} });
  });

  it('stores creator references independently of triage, filters all states, retains explicit references, and never exposes them to saved agents', async () => {
    const other = randomUUID();
    const base = `/api/x/accounts/${other}/saved`;
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)", [other, `${handle}c`]);
    try {
      for (const id of ['101', '102', '103', '104']) {
        await query(`INSERT INTO x_saved_posts (account_id, remote_id, sources, author_handle, signals, state, note, decided_by, triage_task_id, first_seen_at)
          VALUES ($1, $2, ARRAY['bookmark'], 'example_author', '{"readable":true}', 'done', 'Existing review', 'agent', 'task-legacy', '2026-01-01')`, [other, id]);
      }
      const creatorReference = {
        relevance: 'relevant', note: 'Independent local animator', source: 'x-public', approximate: true,
        views: 5000, followers: 500, publishedAt: '2026-01-01T00:00:00Z', observedAt: '2026-01-02T12:00:00Z',
      };
      const patch = (id, reference) => request(app).patch(`${base}/${id}`).send({ creatorReference: reference });
      const saved = await patch('101', creatorReference);
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ state: 'done', note: 'Existing review', decidedBy: 'agent', triageTaskId: 'task-legacy',
        creatorReference: { ...creatorReference, ratio: 10, ageBand: '24-72h', ageHours: 36 } });
      expect((await patch('102', { ...creatorReference, followers: 0 })).body.creatorReference.ratio).toBeNull();
      expect((await patch('103', { ...creatorReference, observedAt: null })).body.creatorReference.ageBand).toBe('unknown');
      expect((await patch('104', { ...creatorReference, relevance: 'adjacent' })).status).toBe(200);
      const cohort = await request(app).get(`${base}?reference=relevant&ageBand=24-72h&minRatio=5`);
      expect(cohort.status).toBe(200);
      expect(cohort.body.posts.map(row => row.remoteId)).toEqual(['101']);
      expect(cohort.body.counts).toEqual({ pending: 0, done: 1, baseline: 0, all: 1 });
      expect((await request(app).patch(`${base}/101`).set('X-PortOS-Saved-Agent', '1').send({ creatorReference: null })).status).toBe(403);
      screenUntrustedContent.mockResolvedValue({ ok: true, safe: true });
      const agentRead = await request(app).get(`${base}?remoteId=101`).set('X-PortOS-Saved-Agent', '1');
      expect(agentRead.body.posts[0]).not.toHaveProperty('creatorReference');
      for (const filter of ['reference=any', 'ageBand=24-72h', 'minRatio=5']) {
        expect((await request(app).get(`${base}?${filter}`).set('X-PortOS-Saved-Agent', '1')).status).toBe(403);
      }
      // A like filtered out by the existing reply/watch policy remains hidden
      // regardless of its annotation, including in ordinary agent counts.
      await query(`INSERT INTO x_saved_posts (account_id, remote_id, sources, state, signals)
        VALUES ($1, '105', ARRAY['like'], 'new', '{"readable":true,"replyParent":{"statusId":"99"}}')`, [other]);
      const beforeHidden = await request(app).get(base);
      expect((await patch('105', creatorReference)).status).toBe(200);
      const afterHidden = await request(app).get(base);
      expect(afterHidden.body.counts).toEqual(beforeHidden.body.counts);
      expect(afterHidden.body.posts.some(row => row.remoteId === '105')).toBe(false);
      expect(net.fetchPublicText).not.toHaveBeenCalled();
      expect(browser.executeXBrowserRead).not.toHaveBeenCalled();

      await query(`INSERT INTO x_saved_posts (account_id, remote_id, state, first_seen_at)
        SELECT $1, (200 + n)::text, 'done', '2026-02-01' FROM generate_series(1, 1001) n`, [other]);
      const { prune } = await import('./xSaved/store.js');
      await prune(other);
      expect((await request(app).get(`${base}?remoteId=101`)).body.posts[0].creatorReference).toMatchObject({ ratio: 10 });
      expect((await patch('101', null)).body.creatorReference).toBeNull();
      await prune(other);
      expect((await request(app).get(`${base}?remoteId=101`)).body.posts).toEqual([]);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('dispatches only screened posts, checks delegated re-reads, and keeps held previews for manual review', async () => {
    const other = randomUUID();
    const base = `/api/x/accounts/${other}/saved`;
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)", [other, `${handle}s`]);
    try {
      const held = { ok: false, safe: false, code: 'security-guard-classified-malicious', screening: { ok: true, safe: false } };
      screenUntrustedContent.mockImplementation(async ({ content }) => content.includes('Example quote') ? held : { ok: true, safe: true });
      await xSaved.updateSavedWatch(other, { sources: ['bookmark'], triage: 'agent' });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      const preview = {
        ...videoPost, id_str: '812',
        entities: { urls: [{ expanded_url: 'https://example.com/main' }] },
        parent: { id_str: '813', text: 'Example reply parent' },
        quoted_tweet: { id_str: '814', text: 'Example quote', entities: { urls: [{ expanded_url: 'https://example.com/quote' }] } },
      };
      net.fetchPublicText.mockImplementation(async url => JSON.stringify(url.includes('812') ? preview : videoPost));
      browser.executeXBrowserRead.mockResolvedValue({ posts: [post('811'), { ...post('812'), body: 'Example body' }] });
      expect((await xSaved.checkSavedPosts(other)).triage.queued).toBe(1);
      expect(cos.addTask.mock.calls[0][0].metadata.xSaved.remoteIds).toEqual(['811']);
      const input = screenUntrustedContent.mock.calls.find(([item]) => item.content.includes('Example body'))[0];
      expect(input.source).toBe('x-saved');
      for (const text of ['Example reply parent', 'Example quote', 'https://example.com/main', 'https://example.com/quote', '/status/812']) {
        expect(input.content).toContain(text);
      }

      const read = () => request(app).get(`${base}?state=triaging&remoteId=811`).set('X-PortOS-Saved-Agent', '1');
      expect((await read()).body.posts).toMatchObject([{ remoteId: '811' }]);
      net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({ ...preview, id_str: '811' }));
      await xSaved.refreshSavedPost(other, '811');
      expect((await read()).body.posts).toEqual([]);
      expect((await request(app).get(`${base}?remoteId=812`).set('Authorization', 'Bearer example-agent')).body.posts).toEqual([]);
      for (const action of ['research-software', 'study-video-style']) {
        const res = await request(app).post(`${base}/812/actions`).send({ action });
        expect(res.status).toBe(409);
        expect(res.text).not.toContain('Example quote');
      }
      expect(cos.addTask).toHaveBeenCalledTimes(1);
      const manual = await request(app).get(`${base}?remoteId=812`);
      expect(manual.body.posts).toMatchObject([{ body: 'Example body', state: 'new', signals: {
        screeningHold: { code: held.code, blocked: true }, quotedPost: { text: 'Example quote' },
      } }]);
      expect((await request(app).patch(`${base}/812`).send({ state: 'done' })).body.state).toBe('done');
    } finally {
      screenUntrustedContent.mockReset();
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('withholds failed and blocked reads from Mind before truncation and retries transient failures', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', $2)", [other, `${handle}m`]);
    try {
      await xSaved.updateSavedWatch(other, { sources: ['bookmark'], triage: 'mind' });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      const record = { ...post('821'), body: 'a'.repeat(610) + 'Example tail' };
      browser.executeXBrowserRead.mockResolvedValue({ posts: [record] });
      screenUntrustedContent.mockRejectedValueOnce(new Error('example failure'));
      expect((await xSaved.checkSavedPosts(other)).triage.woke).toBe(false);
      expect(mind.wakePersistentMind).not.toHaveBeenCalled();
      expect((await xSaved.listSavedPosts(other))[0].signals.screeningHold).toEqual({ blocked: false, code: 'untrusted-content-screening-failed' });

      await xSaved.addSavedPost(other, 'https://x.com/example/status/822');
      screenUntrustedContent.mockImplementation(async ({ content }) => content.includes('Example tail')
        ? { ok: false, safe: false, screening: { ok: true, safe: false }, code: 'security-guard-low-confidence' }
        : { ok: true, safe: true });
      const list = () => xSavedAdapterHandlers['x-saved.list'](null, { limit: 30 });
      const mine = async () => (await list()).posts.filter(p => p.accountId === other).map(p => p.remoteId);
      expect(await mine()).toEqual(['822']);
      expect(await mine()).toEqual(['822']);
      const ref = { accountId: other, remoteId: '821' };
      await expect(xSavedAdapterHandlers['x-saved.close'](null, { ...ref, note: 'Reviewed' })).rejects.toMatchObject({ code: 'X_SAVED_SCREENING_HELD' });
      expect((await xSaved.listSavedPosts(other, { remoteId: '821' }))[0].signals.screeningHold).toMatchObject({ blocked: true });
    } finally {
      screenUntrustedContent.mockReset();
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('retries an indeterminate syndication read and does not wake the Mind while unread', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example retry', $2)", [other, `${handle}r`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'mind', ignoreReplyLikes: false, ignoreOwnReplyLikes: false });
      cosState.loadState.mockResolvedValue({ config: { persistentMindWakeSignals: { signals: { 'x-saved': { enabled: true } } } } });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      browser.executeXBrowserRead.mockResolvedValue({ posts: [post('701')] });
      net.fetchPublicText.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
        .mockResolvedValueOnce(JSON.stringify({ ...videoPost, id_str: '701' }));

      await xSaved.checkSavedPosts(other);
      expect((await xSaved.listSavedPosts(other, { remoteId: '701' }))[0].signals).toEqual({});
      expect(mind.wakePersistentMind).not.toHaveBeenCalled();

      await xSaved.checkSavedPosts(other);
      expect(syndicationReads()).toBe(2);
      expect((await xSaved.listSavedPosts(other, { remoteId: '701' }))[0].signals).toMatchObject({ readable: true, hasVideo: true });
      const { rows } = await query('SELECT syndication_attempts FROM x_saved_posts WHERE account_id = $1 AND remote_id = $2', [other, '701']);
      expect(rows[0].syndication_attempts).toBe(0);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('stores a post the fallback confirms missing as definitely unavailable on the first read', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example unavailable', $2)", [other, `${handle}u`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'mind' });
      cosState.loadState.mockResolvedValue({ config: { persistentMindWakeSignals: { signals: { 'x-saved': { enabled: true } } } } });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      browser.executeXBrowserRead.mockResolvedValue({ posts: [post('702')] });
      net.fetchPublicText.mockImplementation(async (url, options) => {
        const source = lookupSource(url);
        if (source === 'vxtwitter') return '<!DOCTYPE html><title>Failed to scan your link</title>';
        options.acceptResponse({ status: source === 'syndication' ? 403 : 404 });
        return null;
      });

      await xSaved.checkSavedPosts(other);
      const [saved] = await xSaved.listSavedPosts(other, { remoteId: '702' });
      expect(saved.signals).toEqual({ v: X_SAVED_SIGNALS_VERSION, readable: false, reason: 'unavailable' });
      expect(await xSaved.listSavedPosts(other)).toEqual([expect.objectContaining({ remoteId: '702', signals: { v: X_SAVED_SIGNALS_VERSION, readable: false, reason: 'unavailable' } })]);
      expect(mind.wakePersistentMind).not.toHaveBeenCalled();
      const { rows } = await query('SELECT syndication_attempts FROM x_saved_posts WHERE account_id = $1 AND remote_id = $2', [other, '702']);
      expect(rows[0].syndication_attempts).toBe(0);
      await xSaved.checkSavedPosts(other);
      expect(net.fetchPublicText).toHaveBeenCalledTimes(3);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('falls back to FxTwitter, then VxTwitter, when X syndication refuses with 403', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example lookup fallback', $2)", [other, `${handle}k`.slice(0, 15)]);
    const fxTweet = {
      id: '706',
      text: 'A new open-source tool',
      author: { screen_name: 'Example_Author' },
      created_at: 'Wed Oct 26 18:45:58 +0000 2022',
      raw_text: { facets: [{ type: 'url', original: 'https://t.co/a', replacement: 'https://github.com/example-org/example-tool' }] },
      media: { all: [{ type: 'video' }, { type: 'photo' }] },
      replying_to: 'parent_author',
      replying_to_status: '705',
      quote: { id: '704', text: 'Quoted demo', author: { screen_name: 'quoted_author' } },
    };
    const answers = { syndication: { status: 403, raw: null }, fxtwitter: { status: 500, raw: null }, vxtwitter: { status: 200, raw: '<!DOCTYPE html>' } };
    net.fetchPublicText.mockImplementation(async (url, options) => {
      const { status, raw } = answers[lookupSource(url)];
      options.acceptResponse({ status });
      return raw;
    });
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'manual' });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      browser.executeXBrowserRead.mockResolvedValue({ posts: [{ ...post('706'), authorHandle: '', body: '' }] });

      // A syndication 403 alone is not proof the post is gone: the read stays open for a retry.
      await xSaved.checkSavedPosts(other);
      expect((await xSaved.listSavedPosts(other, { remoteId: '706' }))[0].signals).toEqual({});

      answers.fxtwitter = { status: 200, raw: JSON.stringify({ code: 200, message: 'OK', tweet: fxTweet }) };
      await xSaved.checkSavedPosts(other);
      expect((await xSaved.listSavedPosts(other, { remoteId: '706' }))[0]).toMatchObject({
        authorHandle: 'example_author',
        body: 'A new open-source tool',
        signals: {
          readable: true, hasVideo: true, imageCount: 1, software: true,
          links: [{ url: 'https://github.com/example-org/example-tool', host: 'github.com' }],
          repos: [{ forge: 'github', slug: 'example-org/example-tool' }],
          replyParent: { statusId: '705', authorHandle: 'parent_author' },
          quotedPost: { statusId: '704', authorHandle: 'quoted_author', text: 'Quoted demo' },
        },
      });
      expect(net.fetchPublicText.mock.calls.filter(([url]) => lookupSource(url) === 'vxtwitter')).toHaveLength(1);

      // A FxTwitter post for another id is not this post; VxTwitter supplies the manual refresh.
      answers.fxtwitter = { status: 200, raw: JSON.stringify({ code: 200, tweet: { ...fxTweet, id: '799' } }) };
      answers.vxtwitter = { status: 200, raw: JSON.stringify({
        tweetID: '706', text: 'Edited https://example.com/notes', user_screen_name: 'example_author', media_extended: [{ type: 'image' }],
      }) };
      const refreshed = await xSaved.refreshSavedPost(other, '706');
      expect(refreshed.signals).toMatchObject({ readable: true, hasVideo: false, imageCount: 1, links: [{ url: 'https://example.com/notes' }] });
      expect(net.fetchPublicText.mock.calls.every(([, options]) => options.blockPrivate === true)).toBe(true);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('re-inspects legacy unreadable rows without a retry reason', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example legacy', $2)", [other, `${handle}l`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'manual' });
      await query(
        `INSERT INTO x_saved_posts (account_id, remote_id, sources, signals)
         VALUES ($1, '704', ARRAY['like']::text[], '{"readable":false}'::jsonb)`,
        [other],
      );
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({ ...videoPost, id_str: '704' }));

      await xSaved.checkSavedPosts(other);

      expect(net.fetchPublicText).toHaveBeenCalledTimes(1);
      expect((await xSaved.listSavedPosts(other, { remoteId: '704' }))[0].signals).toMatchObject({ readable: true, hasVideo: true });
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('stops retrying after five indeterminate reads', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example attempts', $2)", [other, `${handle}a`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like'], triage: 'manual' });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);
      browser.executeXBrowserRead.mockResolvedValue({ posts: [post('703')] });
      net.fetchPublicText.mockResolvedValue(null);
      for (let attempt = 0; attempt < 6; attempt++) await xSaved.checkSavedPosts(other);

      const [saved] = await xSaved.listSavedPosts(other, { remoteId: '703' });
      expect(saved.signals).toEqual({ v: X_SAVED_SIGNALS_VERSION, readable: false, reason: 'unreachable' });
      expect(syndicationReads()).toBe(5);
      expect(net.fetchPublicText).toHaveBeenCalledTimes(15);
      const { rows } = await query('SELECT syndication_attempts FROM x_saved_posts WHERE account_id = $1 AND remote_id = $2', [other, '703']);
      expect(rows[0].syndication_attempts).toBe(5);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('paginates only the selected tab and counts every visible saved post', async () => {
    const account = randomUUID();
    const base = `/api/x/accounts/${account}/saved`;
    const app = express();
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example paging', $2)", [account, `page${handle}`.slice(0, 15)]);
    try {
      await query(
        `INSERT INTO x_saved_posts (account_id, remote_id, sources, state, first_seen_at)
         SELECT $1, (id + 1000)::text, ARRAY['bookmark'], 'baseline',
           TIMESTAMPTZ '2026-01-02T00:00:00Z' + CASE WHEN id > 25 THEN INTERVAL '900 microseconds' ELSE INTERVAL '100 microseconds' END
         FROM generate_series(1, 250) id`,
        [account],
      );
      await query(
        `INSERT INTO x_saved_posts (account_id, remote_id, sources, state, first_seen_at)
         SELECT $1, id::text, ARRAY['bookmark'], CASE WHEN id <= 25 THEN 'new' ELSE 'triaging' END, TIMESTAMPTZ '2026-01-01T00:00:00Z'
         FROM generate_series(1, 30) id`,
        [account],
      );
      await query(
        `INSERT INTO x_saved_posts (account_id, remote_id, sources, state)
         VALUES ($1, '31', ARRAY['like'], 'new'), ($1, '32', ARRAY['bookmark'], 'done')`,
        [account],
      );

      const counts = { pending: 30, baseline: 250, done: 1, all: 281 };
      const pending = await request(app).get(`${base}?state=pending`);
      expect(pending.status).toBe(200);
      expect(pending.body).toMatchObject({ counts, nextBefore: null });
      expect(pending.body.posts.map(({ remoteId }) => Number(remoteId)).sort((a, b) => a - b))
        .toEqual(Array.from({ length: 30 }, (_, index) => index + 1));

      const baseline = await request(app).get(`${base}?state=baseline`);
      expect(baseline.status).toBe(200);
      expect(baseline.body).toMatchObject({ counts, nextBefore: '2026-01-02T00:00:00.000900Z/1051' });
      expect(baseline.body.posts).toHaveLength(200);

      const older = await request(app).get(`${base}?state=baseline&before=${encodeURIComponent(baseline.body.nextBefore)}`);
      expect(older.status).toBe(200);
      expect(older.body).toMatchObject({ counts, nextBefore: null });
      const baselineIds = [...baseline.body.posts, ...older.body.posts].map(({ remoteId }) => remoteId);
      expect(baselineIds).toEqual(Array.from({ length: 250 }, (_, index) => String(1250 - index)));
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [account]);
    }
  });

  it('re-derives missing and prior-version signals for open posts within the oldest-first check budget', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example backfill', $2)", [other, `${handle}v`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { sources: ['bookmark'], triage: 'manual' });
      // Seed the signals from before a version bump and one unversioned preview.
      const earlier = { v: X_SAVED_SIGNALS_VERSION - 1, readable: true, hasVideo: false };
      const unversioned = { readable: true, hasVideo: false };
      const current = { ...earlier, v: X_SAVED_SIGNALS_VERSION };
      const fixtures = [
        ...Array.from({ length: 26 }, (_, index) => ['new', index === 0 ? unversioned : earlier]),
        ['done', earlier], ['baseline', unversioned], ['new', current], ['new', { ...current, v: current.v + 1 }],
      ];
      for (const [index, [state, signals]] of fixtures.entries()) {
        await query(
          `INSERT INTO x_saved_posts (account_id, remote_id, sources, state, signals, first_seen_at)
           VALUES ($1, $2, ARRAY['bookmark'], $3, $4, NOW() + $5::int * INTERVAL '1 second')`,
          [other, String(800 + index), state, toPgJson(signals), index],
        );
      }
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });

      await xSaved.checkSavedPosts(other);
      const byId = () => xSaved.listSavedPosts(other).then(posts => new Map(posts.map(post => [post.remoteId, post])));
      const first = await byId();
      expect(net.fetchPublicText).toHaveBeenCalledTimes(25);
      for (let id = 800; id <= 824; id++) {
        expect(first.get(String(id)).signals).toMatchObject({ v: X_SAVED_SIGNALS_VERSION, hasVideo: true });
      }
      expect(first.get('825').signals).toEqual(earlier);
      expect(first.get('827').signals).toEqual(unversioned);

      await xSaved.checkSavedPosts(other);
      const second = await byId();
      expect(net.fetchPublicText).toHaveBeenCalledTimes(27);
      expect(second.get('825').signals).toMatchObject({ v: X_SAVED_SIGNALS_VERSION, hasVideo: true });
      expect(second.get('827')).toMatchObject({ state: 'baseline', signals: { v: X_SAVED_SIGNALS_VERSION, hasVideo: true } });
      for (const id of [826, 828, 829]) {
        expect(second.get(String(id)).signals).toEqual(fixtures[id - 800][1]);
      }
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('spends unused per-check budget on oldest uninspected baseline posts without triaging or waking Mind', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example baseline', $2)", [other, `${handle}bl`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['bookmark'], triage: 'agent' });
      cosState.loadState.mockResolvedValue({ config: { persistentMindWakeSignals: { signals: { 'x-saved': { enabled: true } } } } });
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      await xSaved.checkSavedPosts(other);

      // Seed 3 new posts and 40 uninspected baseline posts with distinct first_seen_at timestamps.
      for (let i = 0; i < 3; i++) {
        await query(
          `INSERT INTO x_saved_posts (account_id, remote_id, sources, state, first_seen_at)
           VALUES ($1, $2, ARRAY['bookmark'], 'new', NOW() + $3::int * INTERVAL '1 second')`,
          [other, `new-${i}`, i],
        );
      }
      for (let i = 0; i < 40; i++) {
        await query(
          `INSERT INTO x_saved_posts (account_id, remote_id, sources, state, first_seen_at)
           VALUES ($1, $2, ARRAY['bookmark'], 'baseline', NOW() + $3::int * INTERVAL '1 second')`,
          [other, `base-${String(i).padStart(2, '0')}`, i],
        );
      }

      const inspectedIds = [];
      net.fetchPublicText.mockImplementation(async (url) => {
        const id = new URL(url).searchParams.get('id');
        inspectedIds.push(id);
        return JSON.stringify({ ...videoPost, id_str: id });
      });

      await xSaved.checkSavedPosts(other);

      // Total lookups stay within the 25-post cap: all 3 new posts first, then 22 oldest baseline posts.
      expect(net.fetchPublicText).toHaveBeenCalledTimes(25);
      expect(inspectedIds.slice(0, 3)).toEqual(['new-0', 'new-1', 'new-2']);
      expect(inspectedIds.slice(3)).toEqual(Array.from({ length: 22 }, (_, i) => `base-${String(i).padStart(2, '0')}`));

      const byId = new Map((await xSaved.listSavedPosts(other, { limit: 100 })).map(p => [p.remoteId, p]));
      for (let i = 0; i < 22; i++) {
        const id = `base-${String(i).padStart(2, '0')}`;
        expect(byId.get(id)).toMatchObject({ state: 'baseline', triageTaskId: null, signals: { v: X_SAVED_SIGNALS_VERSION, readable: true, hasVideo: true } });
      }
      for (let i = 22; i < 40; i++) {
        const id = `base-${String(i).padStart(2, '0')}`;
        expect(byId.get(id)).toMatchObject({ state: 'baseline', triageTaskId: null, signals: {} });
      }

      // Only the 3 new posts enter triage; baseline posts are absent from triage dispatch.
      expect(cos.addTask).toHaveBeenCalledTimes(1);
      expect(cos.addTask.mock.calls[0][0].metadata.xSaved.remoteIds).toEqual(['new-0', 'new-1', 'new-2']);
      expect(mind.wakePersistentMind).not.toHaveBeenCalled();

      // A follow-up check with only baseline posts left inspects the rest without waking Mind.
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['bookmark'], triage: 'mind' });
      await xSaved.checkSavedPosts(other);
      expect(net.fetchPublicText).toHaveBeenCalledTimes(43);
      expect(mind.wakePersistentMind).not.toHaveBeenCalled();
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('keeps an old readable preview when automatic refresh fails, then accepts a manual refresh', async () => {
    const other = randomUUID();
    const remoteId = '839';
    const earlier = { readable: true, hasVideo: false, v: X_SAVED_SIGNALS_VERSION - 1 };
    const suggestions = [{ action: 'just-liked', reason: 'The old preview has no media.' }];
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example fallback', $2)", [other, `${handle}f`.slice(0, 15)]);
    try {
      await xSaved.updateSavedWatch(other, { sources: ['bookmark'], triage: 'manual' });
      await query(
        `INSERT INTO x_saved_posts (account_id, remote_id, sources, signals, suggestions)
         VALUES ($1, $2, ARRAY['bookmark'], $3, $4)`,
        [other, remoteId, toPgJson(earlier), toPgJson(suggestions)],
      );
      browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
      net.fetchPublicText.mockResolvedValue('');
      await xSaved.checkSavedPosts(other);
      await xSaved.checkSavedPosts(other);

      expect(syndicationReads()).toBe(1);
      const [oldPreview] = await xSaved.listSavedPosts(other, { remoteId });
      expect(oldPreview).toMatchObject({ signals: earlier, suggestions, state: 'new' });

      net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({ ...videoPost, id_str: remoteId }));
      const refreshed = await xSaved.refreshSavedPost(other, remoteId);
      expect(refreshed.signals).toMatchObject({ v: X_SAVED_SIGNALS_VERSION, hasVideo: true });
      await xSaved.checkSavedPosts(other);
      expect(syndicationReads()).toBe(2);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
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

  it('uses the first known save in each feed to distinguish fresh saves from deeper history', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example depth', 'example_depth')", [other]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like', 'bookmark'], triage: 'manual' });
      let likes = ['122', '124'];
      const bookmarks = ['126'];
      browser.executeXBrowserRead.mockImplementation(async (_name, { kind }) => ({
        posts: (kind === 'like' ? likes : bookmarks).map(post),
      }));
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 0, baseline: 3 });

      likes = ['126', '121', '122', '123', '124', '125'];
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 2, baseline: 2 });
      const idsInState = async (state) => (await xSaved.listSavedPosts(other, { state })).map(row => row.remoteId).sort();
      expect(await idsInState('new')).toEqual(['121', '126']);
      expect(await idsInState('baseline')).toEqual(['122', '123', '124', '125']);
      const [shared] = await xSaved.listSavedPosts(other, { remoteId: '126' });
      expect(shared.sources.sort()).toEqual(['bookmark', 'like']);

      likes = ['127', '128'];
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 2, baseline: 0 });
      expect(await idsInState('new')).toEqual(['121', '126', '127', '128']);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('retains independent frontiers, refreshes the bounded scan, and preserves existing saves', async () => {
    const other = randomUUID();
    const username = `cursor${Date.now().toString(36)}`.slice(0, 15);
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example cursor', $2)", [other, username]);
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like', 'bookmark'], triage: 'manual' });
      browser.executeXBrowserRead.mockImplementation(async (_name, { kind, frontier }) => ({
        posts: (kind === 'like' ? ['113', '112', '111'] : ['213', '212', '211']).map(post),
        matchedFrontier: !!frontier,
      }));
      await xSaved.checkSavedPosts(other);
      browser.executeXBrowserRead.mockClear();
      for (let i = 0; i < 7; i++) await xSaved.checkSavedPosts(other, { trigger: 'schedule' });
      expect(browser.executeXBrowserRead).toHaveBeenCalledWith('saved', { kind: 'like', username, frontier: ['113', '112', '111'] });
      expect(browser.executeXBrowserRead).toHaveBeenCalledWith('saved', { kind: 'bookmark', username, frontier: ['213', '212', '211'] });
      browser.executeXBrowserRead.mockClear();
      await xSaved.checkSavedPosts(other, { trigger: 'schedule' });
      expect(browser.executeXBrowserRead.mock.calls.every(([, input]) => !input.frontier)).toBe(true);
      browser.executeXBrowserRead.mockClear();
      await xSaved.checkSavedPosts(other);
      expect(browser.executeXBrowserRead.mock.calls.every(([, input]) => !input.frontier)).toBe(true);
      expect((await xSaved.getSavedWatch(other)).baselines).not.toHaveProperty('scanFrontiers');
      expect(await xSaved.listSavedPosts(other, { state: 'baseline' })).toHaveLength(6);
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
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

  it('says that X is signed out when no source could be read', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example signed out', 'example_signed_out')", [other]);
    try {
      browser.executeXBrowserRead.mockRejectedValue(Object.assign(new Error('Sign in to X'), { code: 'X_LOGIN_REQUIRED' }));
      await expect(xSaved.checkSavedPosts(other)).rejects.toMatchObject({ code: 'X_LOGIN_REQUIRED', message: 'Sign in to X' });
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('keeps a committed likes baseline and rolls back bookmark writes when a bookmark insert fails', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example transaction', 'example_tx')", [other]);
    try {
      await xSaved.updateSavedWatch(other, { sources: ['like', 'bookmark'], triage: 'manual' });
      browser.executeXBrowserRead.mockResolvedValueOnce({ posts: [post('201')] }).mockResolvedValueOnce({
        posts: [post('302'), post(null)],
      });
      await expect(xSaved.checkSavedPosts(other)).rejects.toMatchObject({ code: '23502' });

      const { rows: [account] } = await query('SELECT saved_baselines FROM x_accounts WHERE id = $1', [other]);
      expect(account.saved_baselines).toEqual({
        like: expect.any(String), scanFrontiers: { like: { ids: ['201'], shortReads: 0 } },
      });
      expect(await xSaved.listSavedPosts(other)).toMatchObject([{ remoteId: '201', sources: ['like'], state: 'baseline' }]);

      browser.executeXBrowserRead.mockResolvedValueOnce({ posts: [post('202'), post('201')] })
        .mockResolvedValueOnce({ posts: [post('302')] });
      await expect(xSaved.checkSavedPosts(other)).resolves.toMatchObject({ added: 1, baseline: 1 });
      expect(await xSaved.listSavedPosts(other, { state: 'new' })).toMatchObject([{ remoteId: '202', sources: ['like'] }]);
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
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 25, triage: { queued: 25, taskId: 'task-batch-1' } });
      expect(net.fetchPublicText).toHaveBeenCalledTimes(25);

      // The remaining 14 are inspected on a quiet check before triage.
      expect(await xSaved.checkSavedPosts(other)).toMatchObject({ added: 0, triage: { queued: 14, taskId: 'task-batch-2' } });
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
    expect(result).toMatchObject({ action: 'download-video', status: 'pending', ref: { videoId: 'job-1' }, actor: 'agent' });
    expect(downloads.startVideoDownload).toHaveBeenCalledWith('https://x.com/example_author/status/102', { onSettled: expect.any(Function) });

    downloads.startVideoDownload.mockRejectedValue(new Error('yt-dlp not found on PATH'));
    await expect(xSaved.runSavedPostAction(accountId, '102', { action: 'download-video' })).rejects.toThrow('yt-dlp');

    const { post: closed } = await xSaved.runSavedPostAction(accountId, '102', { action: 'just-liked', note: 'Liked for the joke' });
    expect(closed).toMatchObject({ state: 'done', note: 'Liked for the joke', decidedBy: 'operator' });
    expect(closed.actions.map((a) => a.status)).toEqual(['pending', 'failed', 'done']);
  });

  it('refreshes and lists a legacy partial preview through the API while preserving review history and a concurrent edit', async () => {
    const remoteId = partialNote.id_str;
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    const base = `/api/x/accounts/${accountId}/saved`;
    await query(
      `INSERT INTO x_saved_posts (account_id, remote_id, sources, source_url, body, signals, suggestions,
         state, note, decided_by, actions, triage_task_id)
       VALUES ($1, $2, ARRAY['like', 'bookmark'], 'https://x.com/i/status/450', $3,
         '{"readable":true,"quotesPost":true}', '[{"action":"just-liked","reason":"No media or software link was found."}]',
         'done', 'Reviewed', 'agent', '[{"action":"just-liked","status":"done"}]', 'task-legacy')`,
      [accountId, remoteId, partialNote.text],
    );
    const [before] = await xSaved.listSavedPosts(accountId, { remoteId });
    const syndication = Promise.withResolvers();
    net.fetchPublicText.mockReturnValueOnce(syndication.promise);
    const refresh = request(app).post(`${base}/${remoteId}/refresh`).then((response) => response);
    await vi.waitFor(() => expect(net.fetchPublicText).toHaveBeenCalledTimes(1));
    await xSaved.updateSavedPost(accountId, remoteId, { note: 'Updated during refresh' });
    syndication.resolve(JSON.stringify({
      ...partialNote,
      quoted_tweet: {
        id_str: '451',
        text: 'Example tool',
        entities: { urls: [{ expanded_url: 'https://github.com/example-org/example-tool' }] },
      },
    }));
    const response = await refresh;
    expect(response.status).toBe(200);
    const refreshed = response.body;
    expect(refreshed).toMatchObject({
      state: 'done',
      decidedBy: 'agent',
      triageTaskId: 'task-legacy',
      note: 'Updated during refresh',
      sourceUrl: before.sourceUrl,
      sources: before.sources,
      actions: before.actions,
      body: partialNote.text,
      signals: { readable: true, partialText: true, quotesPost: true, quotedPost: { statusId: '451', url: 'https://x.com/i/status/451' } },
      suggestions: [{ action: 'research-software', reason: 'The quoted post links example-org/example-tool.' }],
    });
    const listed = await request(app).get(`${base}?remoteId=${remoteId}`);
    expect(listed.status).toBe(200);
    expect(listed.body.posts).toEqual([refreshed]);

    net.fetchPublicText.mockRejectedValueOnce(new Error('network interrupted')).mockResolvedValueOnce('{}');
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(xSaved.refreshSavedPost(accountId, remoteId)).rejects.toMatchObject({
        status: 502, code: 'X_SAVED_REFRESH_FAILED', message: expect.stringContaining('try again'),
      });
    }
    await expect(xSaved.refreshSavedPost(randomUUID(), remoteId)).rejects.toMatchObject({ status: 404 });
    await expect(xSaved.refreshSavedPost(accountId, '999')).rejects.toMatchObject({ status: 404 });
    expect(syndicationReads()).toBe(3);
    expect((await request(app).get(`${base}?remoteId=${remoteId}`)).body.posts).toEqual([refreshed]);

    browser.executeXBrowserRead.mockResolvedValue({ posts: [post(remoteId)] });
    net.fetchPublicText.mockClear();
    await expect(xSaved.checkSavedPosts(accountId)).resolves.toMatchObject({ added: 0, triage: { queued: 0 } });
    expect(net.fetchPublicText).not.toHaveBeenCalled();
    expect(cos.addTask).not.toHaveBeenCalled();
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0]).toMatchObject({
      state: 'done', triageTaskId: 'task-legacy', signals: refreshed.signals,
    });
  });

  it('runs saved-post video actions through the API with a canonical card URL and native-media priority', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    const base = `/api/x/accounts/${accountId}/saved`;
    const card = {
      binding_values: { player_url: { string_value: 'https://www.youtube.com/embed/Ab1_cD2-eF3?autoplay=1' } },
    };
    net.fetchPublicText
      .mockResolvedValueOnce(JSON.stringify({ id_str: '601', card }))
      .mockResolvedValueOnce(JSON.stringify({ id_str: '602', card, video: { variants: [] } }))
      .mockResolvedValueOnce(JSON.stringify({ id_str: '603', quoted_tweet: { id_str: '601', card } }));
    downloads.startVideoDownload.mockResolvedValue({ jobId: 'job-youtube' });

    const external = await request(app).post(base).send({ url: 'https://x.com/example_author/status/601' });
    expect(external.status).toBe(201);
    expect(external.body.signals).toMatchObject({
      hasVideo: false, externalVideo: { provider: 'youtube', url: 'https://www.youtube.com/watch?v=Ab1_cD2-eF3' },
    });
    const download = await request(app).post(`${base}/601/actions`).send({ action: 'download-video' });
    expect(download.status).toBe(200);
    expect(download.body.result.ref).toEqual({ videoId: 'job-youtube' });
    expect(downloads.startVideoDownload).toHaveBeenNthCalledWith(1, 'https://www.youtube.com/watch?v=Ab1_cD2-eF3', { onSettled: expect.any(Function) });

    expect((await request(app).post(`${base}/601/actions`).send({ action: 'study-video-style' })).status).toBe(200);
    expect(cos.addTask.mock.calls[0][0].description).toContain('"pendingDownloadVideoId":"job-youtube"');

    const native = await request(app).post(base).send({ url: 'https://x.com/example_author/status/602' });
    expect(native.status).toBe(201);
    expect(native.body.suggestions[0]).toEqual({ action: 'download-video', reason: 'The post has a video.' });
    expect((await request(app).post(`${base}/602/actions`).send({ action: 'download-video' })).status).toBe(200);
    expect(downloads.startVideoDownload).toHaveBeenNthCalledWith(2, 'https://x.com/example_author/status/602', { onSettled: expect.any(Function) });

    const quote = await request(app).post(base).send({ url: 'https://x.com/example_author/status/603' });
    expect(quote.status).toBe(201);
    expect(quote.body.signals.quotedPost.externalVideo).toEqual(external.body.signals.externalVideo);
    expect((await request(app).post(`${base}/603/actions`).send({ action: 'download-video' })).status).toBe(400);
    expect(downloads.startVideoDownload).toHaveBeenCalledTimes(2);
  });

  it('reuses a named Mind mood board for multiple saved posts', async () => {
    moodBoards.listBoardNames.mockResolvedValue([{ id: 'mb-existing', name: 'Optical effects' }]);
    moodBoards.importXPost.mockResolvedValue({ added: 1 });
    for (const remoteId of ['70401', '70402']) {
      await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
      const { result } = await xSaved.runSavedPostAction(accountId, remoteId,
        { action: 'add-to-mood-board', boardName: 'optical effects' }, { actor: 'mind' });
      expect(result).toMatchObject({ status: 'done', ref: { boardId: 'mb-existing', added: 1, created: false } });
    }
    expect(moodBoards.createBoard).not.toHaveBeenCalled();
    expect(moodBoards.importXPost).toHaveBeenCalledTimes(2);
  });

  it('skips agent software research on a video-only post without spending its investigation slot', async () => {
    const remoteId = '503';
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    const actions = `/api/x/accounts/${accountId}/saved/${remoteId}/actions`;
    const research = await request(app).post(actions).set('Authorization', 'Bearer example-agent').send({ action: 'research-software' });
    expect(research.status).toBe(200);
    expect(research.body.result).toMatchObject({ status: 'skipped', reason: 'no-software-evidence' });
    expect(cos.addTask).not.toHaveBeenCalled();

    const style = await request(app).post(actions).set('Authorization', 'Bearer example-agent').send({ action: 'study-video-style' });
    expect(style.status).toBe(200);
    expect(style.body.result).toMatchObject({ status: 'pending', ref: { taskId: 'task-x-saved-1' } });
    expect(style.body.post.actions).toHaveLength(1);
  });

  it('accepts a concrete research note and still counts the task toward the investigation limit', async () => {
    const remoteId = '510';
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    const actions = `/api/x/accounts/${accountId}/saved/${remoteId}/actions`;
    const agent = (input) => request(app).post(actions).set('Authorization', 'Bearer example-agent').send(input);
    const research = { action: 'research-software' };
    const blank = await agent({ ...research, note: '   ' });
    expect(blank.body.result).toMatchObject({ status: 'skipped', reason: 'no-software-evidence' });
    expect(cos.addTask).not.toHaveBeenCalled();

    const note = 'The end titles identify the procedural animation tool.';
    const accepted = await agent({ ...research, note });
    expect(accepted.status).toBe(200);
    expect(accepted.body.result).toMatchObject({ status: 'pending', note, ref: { taskId: 'task-x-saved-1' } });
    expect(cos.addTask.mock.calls[0][0].description).toContain(note);

    const style = await agent({ action: 'study-video-style' });
    expect(style.body.result).toMatchObject({ status: 'skipped', reason: 'investigation-already-queued' });
    expect(cos.addTask).toHaveBeenCalledTimes(1);
  });

  it('shares a pending investigation across overlapping agents and allows an explicit second action', async () => {
    const remoteId = '504';
    net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({ ...videoPost, text: 'A film made with a new open-source tool' }));
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    const [style, research] = await Promise.all([
      xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' }, { actor: 'agent' }),
      xSaved.runSavedPostAction(accountId, remoteId, { action: 'research-software' }, { actor: 'agent' }),
    ]);
    expect(style.result.status).toBe('pending');
    expect(research.result).toMatchObject({
      status: 'skipped', reason: 'investigation-already-queued',
      existingAction: 'study-video-style', ref: { taskId: 'task-x-saved-1' },
    });
    expect(cos.addTask).toHaveBeenCalledTimes(1);
    await xSaved.updateSavedPost(accountId, remoteId, { state: 'done', note: 'Study selected' }, { actor: 'agent' });
    const retry = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' }, { actor: 'agent' });
    expect(retry.result.status).toBe('skipped');
    expect(cos.addTask).toHaveBeenCalledTimes(1);

    cos.addTask.mockResolvedValueOnce({ id: 'manual-followup' });
    const manual = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'research-software' });
    expect(manual.result).toMatchObject({ status: 'pending', ref: { taskId: 'manual-followup' } });
    expect(cos.addTask).toHaveBeenCalledTimes(2);
  });

  it('queues automatic software research with a task link, then settles it on a matching CoS change', async () => {
    const remoteId = '505';
    net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({ ...videoPost, text: 'A demo of a new open-source tool' }));
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    const research = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'research-software' }, { actor: 'agent' });
    expect(research.result).toMatchObject({ status: 'pending', ref: { taskId: 'task-x-saved-1' } });
    const style = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' }, { actor: 'agent' });
    expect(style.result).toMatchObject({
      status: 'skipped', reason: 'investigation-already-queued',
      existingAction: 'research-software', ref: { taskId: 'task-x-saved-1' },
    });
    expect(cos.addTask).toHaveBeenCalledTimes(1);
    const { metadata } = cos.addTask.mock.calls[0][0];
    await xSaved.settleXSavedTaskChange({ action: 'updated', task: { id: 'different-task', status: 'completed', metadata } });
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions).toEqual([research.result]);

    const changed = vi.fn();
    const unsubscribe = xSaved.onXSavedChanged(changed);
    try {
      await xSaved.settleXSavedTaskChange({ action: 'updated', task: { id: research.result.ref.taskId, status: 'completed', metadata } });
      expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions).toEqual([
        { ...research.result, status: 'done', settledAt: expect.any(String) },
      ]);
      expect(changed).toHaveBeenCalledExactlyOnceWith(accountId);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    ['failed', { failureReason: 'The research agent could not finish' }, 'The research agent could not finish', '506'],
    ['blocked', { blockedReason: 'The provider is unavailable' }, 'The provider is unavailable', '507'],
    ['blocked', { blockedCategory: 'user-terminated' }, 'The research task was canceled. Run Research software again to retry.', '508'],
  ])('records a research task with status %s as failed and accepts another attempt', async (status, reason, error, remoteId) => {
    net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({ ...videoPost, text: 'A demo of a new open-source tool' }));
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    const input = { action: 'research-software' };
    const actor = { actor: 'agent' };
    const { result: first } = await xSaved.runSavedPostAction(accountId, remoteId, input, actor);
    const queued = cos.addTask.mock.calls[0][0];
    const task = { id: first.ref.taskId, status, metadata: { ...queued.metadata, ...reason } };
    await xSaved.settleXSavedTaskChange({ action: 'updated', task });
    const failed = { ...first, status: 'failed', error, settledAt: expect.any(String) };
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions).toEqual([failed]);

    // Emulate CoS's blocked-task deduplication on the first description line.
    cos.addTask.mockImplementationOnce(async ({ description }) => (
      description.split('\n')[0] === queued.description.split('\n')[0]
        ? { ...task, duplicate: true }
        : { id: 'task-research-retry' }
    ));
    const { post: retried, result: second } = await xSaved.runSavedPostAction(accountId, remoteId, input, actor);
    expect(second).toMatchObject({ status: 'pending', ref: { taskId: 'task-research-retry' } });
    expect(retried.actions).toEqual([failed, second]);
  });

  it('reconciles a missing research task while preserving a legacy done receipt', async () => {
    const remoteId = '509';
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    const input = { action: 'research-software' };
    const { result: pending } = await xSaved.runSavedPostAction(accountId, remoteId, input);
    const legacy = { ...pending, status: 'done', actor: 'agent', ref: { taskId: 'task-research-legacy', duplicate: false } };
    await query('UPDATE x_saved_posts SET actions = $3 WHERE account_id = $1 AND remote_id = $2', [accountId, remoteId, JSON.stringify([legacy, pending])]);
    const { metadata } = cos.addTask.mock.calls[0][0];
    await xSaved.settleXSavedTaskChange({
      action: 'updated',
      task: { id: legacy.ref.taskId, status: 'blocked', metadata },
    });

    browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
    cos.getTaskById.mockImplementation(async (id) => {
      if (id === pending.ref.taskId) throw new Error('Lookup unavailable');
      return { id, status: 'pending' };
    });
    await xSaved.checkSavedPosts(accountId);
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions).toEqual([legacy, pending]);

    cos.getTaskById.mockImplementation(async (id) => (id === pending.ref.taskId ? null : { id, status: 'pending' }));
    await xSaved.checkSavedPosts(accountId);
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions).toEqual([
      legacy, { ...pending, status: 'failed', error: 'The research task no longer exists.', settledAt: expect.any(String) },
    ]);
    cos.addTask.mockClear();
    const { result: skipped } = await xSaved.runSavedPostAction(accountId, remoteId, input, { actor: 'agent' });
    expect(skipped).toMatchObject({ status: 'skipped', reason: 'investigation-already-queued', ref: { taskId: legacy.ref.taskId } });
    expect(cos.addTask).not.toHaveBeenCalled();
  });

  it('reconciles a stale pending study and an orphaned triaging post on read and retry without a check', async () => {
    const studyOf = ([listed]) => listed.actions.find((entry) => entry.action === 'study-video-style');
    const remoteId = '510';
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    cos.addTask.mockResolvedValueOnce({ id: 'task-study-orphan' });
    await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' });
    await expect(xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' })).rejects.toMatchObject({ status: 409 });

    // A lookup failure keeps the study open and the retry refused.
    cos.getTaskById.mockRejectedValue(new Error('Lookup unavailable'));
    await expect(xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' })).rejects.toMatchObject({ status: 409 });
    expect(studyOf(await xSaved.listSavedPosts(accountId, { remoteId }))).toMatchObject({ status: 'pending' });

    // The task vanished while nothing listened: a plain read settles it, and the retry is accepted.
    cos.getTaskById.mockResolvedValue(null);
    expect(studyOf(await xSaved.listSavedPosts(accountId, { remoteId })))
      .toMatchObject({ status: 'failed', error: 'The study task no longer exists.' });
    cos.addTask.mockResolvedValueOnce({ id: 'task-study-orphan-2' });
    cos.getTaskById.mockResolvedValue({ id: 'task-study-orphan-2', status: 'pending' });
    const { result } = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' });
    expect(result).toMatchObject({ status: 'pending', ref: { taskId: 'task-study-orphan-2' } });

    // A retry alone also settles a stale research slot before the automatic skip check.
    const research = '511';
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${research}`);
    cos.addTask.mockResolvedValueOnce({ id: 'task-research-orphan' });
    await xSaved.runSavedPostAction(accountId, research, { action: 'research-software', note: 'Identify the tool named in the end titles.' });
    const { result: held } = await xSaved.runSavedPostAction(accountId, research, { action: 'research-software', note: 'Identify the tool named in the end titles.' }, { actor: 'agent' });
    expect(held).toMatchObject({ status: 'skipped', reason: 'investigation-already-queued' });
    cos.getTaskById.mockResolvedValue(null);
    cos.addTask.mockResolvedValueOnce({ id: 'task-research-orphan-2' });
    const { result: retried } = await xSaved.runSavedPostAction(accountId, research, { action: 'research-software', note: 'Identify the tool named in the end titles.' }, { actor: 'agent' });
    expect(retried).toMatchObject({ status: 'pending', ref: { taskId: 'task-research-orphan-2' } });

    // An orphaned triaging post returns to `new` on a plain read, only once its task is gone or finished.
    const triaged = '512';
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${triaged}`);
    await query(`UPDATE x_saved_posts SET state = 'triaging', triage_task_id = 'task-triage-orphan' WHERE account_id = $1 AND remote_id = $2`, [accountId, triaged]);
    cos.getTaskById.mockResolvedValue({ id: 'task-triage-orphan', status: 'in_progress' });
    expect((await xSaved.listSavedPosts(accountId, { remoteId: triaged }))[0].state).toBe('triaging');
    cos.getTaskById.mockResolvedValue(null);
    expect((await xSaved.listSavedPosts(accountId, { remoteId: triaged }))[0])
      .toMatchObject({ state: 'new', triageTaskId: 'task-triage-orphan' });
  });

  it('notifies subscribers once when a check releases finished triage, and not when nothing changed', async () => {
    const remoteId = '513';
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
    await xSaved.checkSavedPosts(accountId);
    await query(`UPDATE x_saved_posts SET state = 'triaging', triage_task_id = 'task-triage-release' WHERE account_id = $1 AND remote_id = $2`, [accountId, remoteId]);
    cos.getTaskById.mockImplementation(async (id) => (id === 'task-triage-release' ? { id, status: 'completed' } : { id, status: 'pending' }));
    const changed = vi.fn();
    const unsubscribe = xSaved.onXSavedChanged(changed);
    try {
      await xSaved.checkSavedPosts(accountId);
      expect(changed).toHaveBeenCalledExactlyOnceWith(accountId);
      const [row] = (await query('SELECT state FROM x_saved_posts WHERE account_id = $1 AND remote_id = $2', [accountId, remoteId])).rows;
      expect(row.state).toBe('new');
      changed.mockClear();
      await xSaved.checkSavedPosts(accountId);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('adds a post by URL and puts a baseline post back in the queue', async () => {
    const added = await xSaved.addSavedPost(accountId, 'https://x.com/example_author/status/101?s=46');
    expect(added).toMatchObject({ remoteId: '101', state: 'new', triageTaskId: null });
    expect(added.sources).toEqual(['like', 'manual']);
  });

  it('recovers a baseline already marked manual without duplicating its source', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example manual', 'example_manual')", [other]);
    try {
      await query(
        `INSERT INTO x_saved_posts (account_id, remote_id, sources, state, triage_task_id)
         VALUES ($1, '105', ARRAY['bookmark', 'manual'], 'baseline', 'example-old-task')`,
        [other],
      );
      const url = 'https://x.com/example_author/status/105';
      expect(await xSaved.addSavedPost(other, url)).toMatchObject({
        state: 'new', triageTaskId: null, sources: ['bookmark', 'manual'],
      });
      await xSaved.updateSavedPost(other, '105', { state: 'done' });
      expect(await xSaved.addSavedPost(other, url)).toMatchObject({ state: 'done', sources: ['bookmark', 'manual'] });
    } finally {
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });

  it('downloads and studies the reply parent video through the saved post when the reply has none', async () => {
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
    downloads.startVideoDownload.mockResolvedValue({ jobId: 'job-parent' });
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    const act = (action) => request(app).post(`/api/x/accounts/${accountId}/saved/402/actions`)
      .set('X-PortOS-Saved-Agent', '1').send({ action });

    // The parent's text is part of the screened preview, so a hold on it stops both actions.
    screenUntrustedContent.mockImplementation(async ({ content }) => (content.includes('Original animation clip')
      ? { ok: false, safe: false, code: 'example-hold', screening: { ok: true, safe: false } } : { ok: true, safe: true }));
    try {
      expect((await act('download-video')).status).toBe(409);
      expect((await act('study-video-style')).status).toBe(409);
      expect(downloads.startVideoDownload).not.toHaveBeenCalled();
      expect(cos.addTask).not.toHaveBeenCalled();
    } finally {
      screenUntrustedContent.mockImplementation(async () => ({ ok: true, safe: true }));
    }

    const study = await act('study-video-style');
    expect(study.status).toBe(200);
    expect(study.body.result.status).toBe('pending');
    expect(cos.addTask.mock.calls[0][0].description).toContain('The video is on the post it replies to');

    const download = await act('download-video');
    expect(download.status).toBe(200);
    expect(download.body.result).toMatchObject({ status: 'pending', ref: { videoId: 'job-parent' } });
    expect(downloads.startVideoDownload).toHaveBeenCalledWith('https://x.com/i/status/401', { onSettled: expect.any(Function) });
  });

  it('refuses a style study up front when neither the saved post nor its reply parent has a video', async () => {
    net.fetchPublicText.mockResolvedValueOnce(JSON.stringify({
      id_str: '404', text: 'Agreed', user: { screen_name: 'reply_author' },
      in_reply_to_status_id_str: '403', parent: { id_str: '403', text: 'Text only' }, entities: { urls: [] },
    }));
    await xSaved.addSavedPost(accountId, 'https://x.com/reply_author/status/404');
    const app = express();
    app.use(express.json());
    app.use('/api/x', xRoutes);
    app.use(errorMiddleware);
    const base = `/api/x/accounts/${accountId}/saved`;
    const study = await request(app).post(`${base}/404/actions`).send({ action: 'study-video-style' });
    expect(study.status).toBe(400);
    expect(study.body.code).toBe('NO_VIDEO');
    expect(cos.addTask).not.toHaveBeenCalled();
    expect((await xSaved.listSavedPosts(accountId, { remoteId: '404' }))[0].actions).toEqual([]);
    // Leave the shared account's bounded Mind queue as it was for later tests.
    await xSaved.updateSavedPost(accountId, '404', { state: 'done' });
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

    const note = 'Compare the CLI with native tools. '.padEnd(500, 'x');
    await xSaved.runSavedPostAction(accountId, '502', { action: 'research-software', note: note + ' extra' });
    expect(cos.addTask).toHaveBeenCalledTimes(1);
    expect(cos.addTask.mock.calls[0][0].description).toContain(JSON.stringify(note));
    expect(cos.addTask.mock.calls[0][0].description).toContain('"repositories":[]');
    expect(cos.addTask.mock.calls[0][0].description).toContain('"quotedPost":{"statusId":"501","url":"https://x.com/i/status/501","repositories":["example-org/example-cli"],"software":true}');
  });
  it('requires a Mind account opt-in and queues only one native local draft per post', async () => {
    await xSaved.updateSavedWatch(accountId, { triage: 'mind', allowMindRenders: false });
    await xSaved.addSavedPost(accountId, 'https://x.com/example_author/status/950');
    const image = { kind: 'image', prompt: 'An original study of shadows in a paper greenhouse' };
    await expect(xSaved.queueSavedPostRender(accountId, '950', image)).rejects.toMatchObject({ code: 'X_SAVED_RENDER_DISABLED' });
    expect(render.executeImageGenerate).not.toHaveBeenCalled();
    await xSaved.updateSavedWatch(accountId, { allowMindRenders: true });
    await expect(xSaved.queueSavedPostRender(accountId, '950', { ...image, backend: 'fal' })).rejects.toMatchObject({ code: 'X_SAVED_HOSTED_RENDER_DISABLED' });
    expect(render.executeImageGenerate).not.toHaveBeenCalled();
    render.executeImageGenerate.mockResolvedValue({ body: { jobId: 'image-test' } });
    render.submitVideoGenJob.mockResolvedValue({ jobId: 'video-test' });
    const video = { kind: 'video', prompt: 'An original miniature train circles a glass lake' };
    const [done, reuse] = await Promise.all([
      xSaved.queueSavedPostRender(accountId, '950', image), xSaved.queueSavedPostRender(accountId, '950', video),
    ]);
    expect(done).toEqual({ status: 'queued', mediaJobId: 'image-test', kind: 'image', backend: 'local', link: '/media/history' });
    expect(reuse).toEqual({ ...done, status: 'already-queued' });
    expect(render.executeImageGenerate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'local', prompt: image.prompt }), {}, { mindResearch: true, mindMediaOrigin: { accountId } });
    expect(render.submitVideoGenJob).not.toHaveBeenCalled();
    expect(cos.addTask).not.toHaveBeenCalled();

    const pending = (await xSaved.listMindSavedPosts()).posts.find(row => row.remoteId === '950');
    expect(pending).toMatchObject({ allowMindRenders: true,
      actions: [{ action: 'render-image', actor: 'mind', ref: { mediaJobId: 'image-test', kind: 'image', backend: 'local' } }] });

    await xSaved.addSavedPost(accountId, 'https://x.com/example_author/status/951');
    await expect(xSaved.queueSavedPostRender(accountId, '951', video)).resolves.toMatchObject({ mediaJobId: 'video-test', kind: 'video' });
    expect(render.submitVideoGenJob).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      backend: 'local', mode: 'text', fps: 24, numFrames: 97, prompt: video.prompt,
    }), {}, { mindResearch: true, mindMediaOrigin: { accountId } });
  });

  it('keeps the hosted backend on the saved draft receipt', async () => {
    cosState.getConfig.mockResolvedValueOnce({ persistentMindWakeSignals: { mediaPolicy: { image: { fal: 'allow' } } } });
    await xSaved.updateSavedWatch(accountId, { triage: 'mind', allowMindRenders: true, allowMindHostedRenders: true });
    await xSaved.addSavedPost(accountId, 'https://x.com/example_author/status/953');
    render.executeImageGenerate.mockResolvedValue({ body: { jobId: 'hosted-image' } });

    await xSaved.queueSavedPostRender(accountId, '953', { kind: 'image', backend: 'fal', prompt: 'An original paper greenhouse' });

    const post = (await xSaved.listMindSavedPosts()).posts.find(row => row.remoteId === '953');
    expect(post.actions).toMatchObject([{ action: 'render-image', ref: { mediaJobId: 'hosted-image', kind: 'image', backend: 'fal' } }]);
  });

  it('offers one Grok proposal without requiring unattended hosted rendering', async () => {
    await xSaved.updateSavedWatch(accountId, { triage: 'mind', allowMindRenders: true, allowMindHostedRenders: false });
    await xSaved.addSavedPost(accountId, 'https://x.com/example_author/status/952');
    render.proposeMindRender.mockResolvedValue({ status: 'proposed', proposalId: 'proposal-x', kind: 'image', backend: 'grok', link: '/review' });
    const input = { kind: 'image', backend: 'grok', prompt: 'One original paper greenhouse' };
    const [first, retry] = await Promise.all([
      xSaved.queueSavedPostRender(accountId, '952', input), xSaved.queueSavedPostRender(accountId, '952', input),
    ]);
    expect(first).toEqual({ status: 'proposed', proposalId: 'proposal-x', kind: 'image', backend: 'grok', link: '/review' });
    expect(retry).toEqual({ ...first, status: 'already-proposed' });
    expect(render.proposeMindRender).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...input, accountId, remoteId: '952' }),
    );
    expect(render.executeImageGenerate).not.toHaveBeenCalled();
    expect(render.submitVideoGenJob).not.toHaveBeenCalled();
  });

  it('offers a configured hosted review proposal without granting unattended jobs', async () => {
    cosState.getConfig.mockResolvedValueOnce({ persistentMindWakeSignals: { mediaPolicy: { video: { runway: 'review' } } } });
    await xSaved.updateSavedWatch(accountId, { triage: 'mind', allowMindRenders: true, allowMindHostedRenders: false });
    await xSaved.addSavedPost(accountId, 'https://x.com/example_author/status/954');
    render.proposeMindRender.mockResolvedValue({ status: 'proposed', proposalId: 'proposal-runway', backend: 'runway' });
    const input = { kind: 'video', backend: 'runway', prompt: 'One original abstract shadow play' };
    await expect(xSaved.queueSavedPostRender(accountId, '954', input)).resolves.toMatchObject({
      status: 'proposed', kind: 'video', backend: 'runway',
    });
    expect(render.submitVideoGenJob).not.toHaveBeenCalled();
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
      await xSaved.updateSavedWatch(other, { enabled: true, sources: ['like', 'bookmark'], triage: 'mind', ignoreReplyLikes: false });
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

  it('defaults to source posts across accounts while bookmarks and quotes still pass', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example', 'example_source')", [other]);
    let likes = [];
    let bookmarks = [];
    try {
      await xSaved.updateSavedWatch(other, { enabled: true, triage: 'mind' });
      expect((await xSaved.getSavedWatch(other)).ignoreReplyLikes).toBe(true);
      browser.executeXBrowserRead.mockImplementation(async (_name, { kind }) => ({
        posts: (kind === 'like' ? likes : bookmarks).map(post),
      }));
      await xSaved.checkSavedPosts(other);
      likes = ['991', '992', '993'];
      net.fetchPublicText.mockImplementation(async (url) => {
        const id = new URL(url).searchParams.get('id');
        const data = { id_str: id, text: 'Saved post', user: { screen_name: 'example_other' } };
        if (id !== '993') data.in_reply_to_status_id_str = '990';
        if (id === '991') data.in_reply_to_screen_name = 'unrelated_author';
        if (id === '993') data.quoted_tweet = { id_str: '990', text: 'Quoted source' };
        return JSON.stringify(data);
      });
      const pending = async () => (await xSaved.listMindSavedPosts({ limit: 30 })).posts
        .filter(row => row.accountId === other).map(row => row.remoteId).sort();
      expect((await xSaved.checkSavedPosts(other)).added).toBe(1);
      expect(await pending()).toEqual(['993']);
      bookmarks = ['991'];
      expect((await xSaved.checkSavedPosts(other)).added).toBe(1);
      expect(await pending()).toEqual(['991', '993']);
      await xSaved.updateSavedWatch(other, { ignoreReplyLikes: false, ignoreOwnReplyLikes: false });
      expect(await pending()).toEqual(['991', '992', '993']);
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
          ...(id === '985' ? {} : { in_reply_to_status_id_str: '955', in_reply_to_screen_name: owner }),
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

  it('keeps a style study pending until its task settles, then shows its prompt and exact render', async () => {
    const remoteId = '700';
    const renderId = '00000000-0000-4000-8000-0000000000cc';
    const study = { prompt: 'Grainy handheld night footage, cuts on the beat', videoHistoryId: renderId };
    await xSaved.addSavedPost(accountId, `https://x.com/example_author/status/${remoteId}`);
    // An entry written before studies settled reads as before and is never rewritten.
    const legacy = { action: 'study-video-style', status: 'done', actor: 'agent', at: '2026-01-01T00:00:00.000Z', note: '', ref: { taskId: 'task-legacy', duplicate: false } };
    await query('UPDATE x_saved_posts SET actions = $3 WHERE account_id = $1 AND remote_id = $2', [accountId, remoteId, JSON.stringify([legacy])]);

    const { result: automatic } = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' }, { actor: 'agent' });
    expect(automatic).toMatchObject({ status: 'skipped', ref: { taskId: 'task-legacy' } });
    expect(cos.addTask).not.toHaveBeenCalled();

    cos.addTask.mockResolvedValueOnce({ id: 'task-study-1' });
    const note = 'Study "handheld" movement.\nFocus on the opening.';
    const { result: queued } = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style', note });
    const studyId = queued.ref.studyId;
    expect(cos.addTask.mock.calls[0][0].description).toContain(JSON.stringify(note));
    expect(queued).toMatchObject({ status: 'pending', ref: { taskId: 'task-study-1', studyId: expect.any(String) } });
    expect(cos.addTask.mock.calls[0][0].metadata).toEqual({ xSaved: { accountId, action: 'study-video-style', remoteIds: [remoteId], studyId } });
    expect(cos.addTask.mock.calls[0][0].description).toContain(`/style-studies/${studyId}/result`);
    await expect(xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style' })).rejects.toMatchObject({ status: 409 });

    videoHistory.getHistoryItem.mockResolvedValue(null);
    await expect(xSaved.reportStyleStudyResult(accountId, remoteId, studyId, study)).rejects.toMatchObject({ status: 422 });
    await expect(xSaved.reportStyleStudyResult(accountId, remoteId, randomUUID(), study)).rejects.toMatchObject({ status: 404 });
    videoHistory.getHistoryItem.mockResolvedValue({ id: renderId });
    const { result: reported } = await xSaved.reportStyleStudyResult(accountId, remoteId, studyId, study);
    expect(reported).toMatchObject({ status: 'pending', study });

    const task = (id, status, attempt, extra = {}) => ({ id, status, metadata: { xSaved: { accountId, action: 'study-video-style', remoteIds: [remoteId], studyId: attempt }, ...extra } });
    // A change carrying another attempt's id cannot settle this one.
    await xSaved.settleXSavedTaskChange({ action: 'updated', task: task('task-study-1', 'completed', randomUUID()) });
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions[1].status).toBe('pending');
    await xSaved.settleXSavedTaskChange({ action: 'updated', task: task('task-study-1', 'completed', studyId) });
    const [settled] = await xSaved.listSavedPosts(accountId, { remoteId });
    expect(settled.actions[0]).toEqual(legacy);
    expect(settled.actions[1]).toMatchObject({ status: 'done', study, settledAt: expect.any(String) });
    // Replays are harmless, including a later blocked change and a re-report of the same result.
    await xSaved.settleXSavedTaskChange({ action: 'updated', task: task('task-study-1', 'blocked', studyId) });
    await xSaved.reportStyleStudyResult(accountId, remoteId, studyId, study);
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions).toEqual(settled.actions);
    await expect(xSaved.reportStyleStudyResult(accountId, remoteId, studyId, { ...study, prompt: 'Something else' })).rejects.toMatchObject({ status: 409 });

    // A second attempt is its own task: blocked shows its reason, and finishing without a result fails it.
    cos.addTask.mockResolvedValueOnce({ id: 'task-study-2' });
    const retryNote = 'Study how the cuts follow the beat.';
    const { result: second } = await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style', note: retryNote });
    expect(cos.addTask.mock.calls[1][0].description).toContain(JSON.stringify(retryNote));
    expect(cos.addTask.mock.calls[1][0].description).not.toContain(JSON.stringify(note));
    await xSaved.settleXSavedTaskChange({ action: 'updated', task: task('task-study-2', 'blocked', second.ref.studyId, { blockedReason: 'No default video model is configured' }) });
    // A read re-checks open entries against the task's current record, which is still blocked.
    cos.getTaskById.mockImplementation(async (id) => (id === 'task-study-2'
      ? task(id, 'blocked', second.ref.studyId, { blockedReason: 'No default video model is configured' }) : { id, status: 'pending' }));
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions[2]).toMatchObject({ status: 'blocked', error: 'No default video model is configured' });
    await xSaved.settleXSavedTaskChange({ action: 'updated', task: task('task-study-2', 'completed', second.ref.studyId) });
    const [afterSecond] = await xSaved.listSavedPosts(accountId, { remoteId });
    expect(afterSecond.actions[2]).toMatchObject({ status: 'failed', error: expect.stringContaining('without reporting') });
    expect(afterSecond.actions[1]).toEqual(settled.actions[1]);

    // A study whose task vanished while nothing listened settles on the next check.
    cos.addTask.mockResolvedValueOnce({ id: 'task-study-3' });
    await xSaved.runSavedPostAction(accountId, remoteId, { action: 'study-video-style', note: ' \t' });
    expect(cos.addTask.mock.calls[2][0].description).not.toContain('Action rationale for this attempt');
    cos.getTaskById.mockImplementation(async (id) => (id === 'task-study-3' ? null : { id, status: 'pending' }));
    browser.executeXBrowserRead.mockResolvedValue({ posts: [] });
    await xSaved.checkSavedPosts(accountId);
    expect((await xSaved.listSavedPosts(accountId, { remoteId }))[0].actions[3]).toMatchObject({ status: 'failed', error: 'The study task no longer exists.' });
  });

  it('batches 40 saved-post upserts into one query per source, deduplicates duplicate remoteIds, and skips empty batches', async () => {
    const other = randomUUID();
    await query("INSERT INTO x_accounts (id, label, username) VALUES ($1, 'Example batch', $2)", [other, `${handle}bt`.slice(0, 15)]);
    const origQuery = pg.Client.prototype.query;
    let savedInsertCount = 0;
    pg.Client.prototype.query = function countingQuery(config, ...rest) {
      const sql = typeof config === 'string' ? config : config?.text || '';
      if (/INSERT INTO x_saved_posts/i.test(sql)) savedInsertCount += 1;
      return origQuery.call(this, config, ...rest);
    };
    try {
      await xSaved.updateSavedWatch(other, { sources: ['bookmark'], triage: 'manual' });
      const forty = Array.from({ length: 40 }, (_, i) => post(String(2000 + i)));
      // Include a duplicate remoteId in the same read to verify PG error 21000 is never raised.
      browser.executeXBrowserRead.mockResolvedValue({ posts: [...forty, forty[0]] });

      savedInsertCount = 0;
      const baselineRes = await xSaved.checkSavedPosts(other);
      expect(baselineRes).toMatchObject({ added: 0, baseline: 40 });
      expect(savedInsertCount).toBe(1);

      // Re-reading the exact same already-known posts must skip the INSERT query entirely.
      savedInsertCount = 0;
      const noopRes = await xSaved.checkSavedPosts(other);
      expect(noopRes).toMatchObject({ added: 0, baseline: 0 });
      expect(savedInsertCount).toBe(0);

      // An overlap in the feed assigns 'new' to pre-overlap rows and 'baseline' to post-overlap rows in one query.
      browser.executeXBrowserRead.mockResolvedValue({
        posts: [post('2101'), post('2102'), post('2101'), post('2000'), post('2103'), post('2104')],
      });
      savedInsertCount = 0;
      const overlapRes = await xSaved.checkSavedPosts(other);
      expect(overlapRes).toMatchObject({ added: 2, baseline: 2 });
      expect(savedInsertCount).toBe(1);

      const { rows } = await query(
        'SELECT remote_id, state FROM x_saved_posts WHERE account_id = $1 AND remote_id = ANY($2::text[]) ORDER BY remote_id',
        [other, ['2101', '2102', '2103', '2104']],
      );
      expect(rows).toEqual([
        { remote_id: '2101', state: 'new' },
        { remote_id: '2102', state: 'new' },
        { remote_id: '2103', state: 'baseline' },
        { remote_id: '2104', state: 'baseline' },
      ]);
    } finally {
      pg.Client.prototype.query = origQuery;
      await query('DELETE FROM x_accounts WHERE id = $1', [other]);
    }
  });
});
