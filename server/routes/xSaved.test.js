import { describe, beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { X_SAVED_SIGNALS_VERSION } from '../lib/xSavedPosts.js';

vi.mock('../services/x.js', () => ({}));
const xSaved = vi.hoisted(() => ({
  requireScreenedSavedPost: vi.fn(async post => post), getSavedWatch: vi.fn(), listSavedPostPage: vi.fn(), updateSavedWatch: vi.fn(), checkSavedPosts: vi.fn(),
  addSavedPost: vi.fn(), updateSavedPost: vi.fn(), refreshSavedPost: vi.fn(), runSavedPostAction: vi.fn(), reportStyleStudyResult: vi.fn(),
}));
vi.mock('../services/xSaved.js', () => xSaved);
const signInTabPath = vi.hoisted(() => vi.fn(async () => '/browser/live/TAB1'));
vi.mock('../services/browser/signInTab.js', () => ({ signInTabPath }));

import xRoutes from './x.js';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const base = `/api/x/accounts/${ACCOUNT}/saved`;
const makeApp = (sessionLabel) => {
  const app = express();
  app.use(express.json());
  if (sessionLabel) app.use((req, _res, next) => {
    req.portosAuthContext = { sessionLabel };
    next();
  });
  app.use('/api/x', xRoutes);
  app.use(errorMiddleware);
  return app;
};

describe('saved X post routes', () => {
  let app;
  beforeEach(() => {
    vi.clearAllMocks();
    app = makeApp();
  });

  it('links the tab to sign in on when a manual check found X signed out, and only then', async () => {
    xSaved.checkSavedPosts.mockRejectedValueOnce(Object.assign(new Error('Sign in to X in the PortOS browser'), { code: 'X_LOGIN_REQUIRED' }));
    const signedOut = await request(app).post(`${base}/check`);
    expect(signedOut.status).toBe(409);
    expect(signedOut.body).toMatchObject({ error: 'Sign in to X in the PortOS browser', code: 'X_LOGIN_REQUIRED', context: { livePath: '/browser/live/TAB1' } });
    xSaved.checkSavedPosts.mockRejectedValueOnce(Object.assign(new Error('Unreadable'), { code: 'X_SAVED_READ_FAILED' }));
    await request(app).post(`${base}/check`);
    expect(signInTabPath).toHaveBeenCalledOnce();
  });

  it('lists posts with the watch, filtered by a validated state', async () => {
    xSaved.getSavedWatch.mockResolvedValue({ enabled: true });
    const posts = [
      {
        remoteId: '1',
        signals: {
          readable: true,
          hasVideo: false,
          imageCount: 0,
          links: [],
          repos: [],
          software: false,
          replyParent: {
            statusId: '100',
            url: 'https://x.com/i/status/100',
            authorHandle: 'parent_author',
            text: 'Parent clip excerpt',
            hasVideo: true,
            imageCount: 0,
          },
        },
        suggestions: [{ action: 'just-liked', reason: 'No media or software link was found.' }],
      },
      {
        remoteId: '2',
        signals: {
          readable: true,
          hasVideo: false,
          imageCount: 0,
          links: [],
          repos: [],
          software: false,
          quotesPost: true,
          quotedPost: {
            statusId: '200',
            url: 'https://x.com/i/status/200',
            authorHandle: 'quoted_author',
            text: 'Open-source tool demo',
            hasVideo: true,
            imageCount: 0,
            links: [{ url: 'https://github.com/example-org/example-tool', host: 'github.com' }],
            repos: [{ forge: 'github', slug: 'example-org/example-tool' }],
            software: true,
          },
        },
        suggestions: [{ action: 'research-software', reason: 'The quoted post links example-org/example-tool.' }],
      },
    ];
    const counts = { pending: 250, baseline: 20, done: 10, all: 280 };
    const nextBefore = '2026-01-01T00:00:00.123456Z/2';
    xSaved.listSavedPostPage.mockResolvedValue({ posts, counts, nextBefore });
    const ok = await request(app).get(`${base}?state=pending&before=${encodeURIComponent(nextBefore)}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ watch: { enabled: true }, posts, counts, nextBefore, signalsVersion: X_SAVED_SIGNALS_VERSION });
    expect(xSaved.listSavedPostPage).toHaveBeenCalledExactlyOnceWith(ACCOUNT, {
      state: 'pending', before: { at: '2026-01-01T00:00:00.123456Z', id: '2' },
    }, { agent: false });
    expect((await request(app).get(`${base}?state=bogus`)).status).toBe(400);
    expect((await request(app).get(`${base}?before=bad%2F2`)).status).toBe(400);
    expect((await request(app).get(`${base}?before=2026-01-01T00:00:00Z%2Fbad`)).status).toBe(400);
    expect((await request(app).patch(`${base}/2`).send({ state: 'pending' })).status).toBe(400);
    expect((await request(app).get('/api/x/accounts/not-a-uuid/saved')).status).toBe(400);
  });

  it('validates manual creator observations and query-wide reference filters', async () => {
    const creatorReference = {
      relevance: 'relevant', note: 'Animation community', source: 'x-public', approximate: true,
      views: 800, followers: 200, publishedAt: '2026-01-01T00:00:00Z', observedAt: '2026-01-02T12:00:00Z',
    };
    xSaved.updateSavedPost.mockResolvedValue({ remoteId: '9', creatorReference });
    expect((await request(app).patch(`${base}/9`).send({ creatorReference })).status).toBe(200);
    expect(xSaved.updateSavedPost).toHaveBeenCalledWith(ACCOUNT, '9', { creatorReference }, { actor: 'operator' });
    for (const reference of [
      { ...creatorReference, followers: -1 },
      { ...creatorReference, views: 0.5 },
      { ...creatorReference, ratio: 500 },
      { ...creatorReference, observedAt: '2025-12-31T23:59:00Z' },
      { ...creatorReference, relevance: 'famous' },
    ]) expect((await request(app).patch(`${base}/9`).send({ creatorReference: reference })).status).toBe(400);
    expect((await request(app).patch(`${base}/9`).send({ creatorReference, state: 'done' })).status).toBe(400);
    expect((await request(app).patch(`${base}/9`).send({ creatorReference: { ...creatorReference, views: null, followers: 0, publishedAt: null, observedAt: null } })).status).toBe(200);
    expect((await request(app).patch(`${base}/9`).send({ creatorReference: null })).status).toBe(200);
    xSaved.getSavedWatch.mockResolvedValue({ enabled: false });
    xSaved.listSavedPostPage.mockResolvedValue({ posts: [], counts: {}, nextBefore: null });
    expect((await request(app).get(`${base}?reference=relevant&ageBand=24-72h&minRatio=5`)).status).toBe(200);
    expect(xSaved.listSavedPostPage).toHaveBeenLastCalledWith(ACCOUNT, { reference: 'relevant', ageBand: '24-72h', minRatio: '5' }, { agent: false });
    for (const query of ['reference=popular', 'ageBand=bogus', 'minRatio=0', 'minRatio=NaN']) {
      expect((await request(app).get(`${base}?${query}`)).status).toBe(400);
    }
  });

  it('refuses all creator metadata filters for delegated reads before querying posts or counts', async () => {
    for (const [target, headers] of [
      [app, { 'X-PortOS-Saved-Agent': '1' }],
      [app, { Authorization: 'Bearer example-agent' }],
      [makeApp('agent'), {}],
      [makeApp('agent-key'), {}],
    ]) {
      for (const filter of ['reference=any', 'reference=not-relevant', 'ageBand=unknown', 'minRatio=1']) {
        const pending = request(target).get(`${base}?${filter}&remoteId=9`);
        for (const [key, value] of Object.entries(headers)) pending.set(key, value);
        const denied = await pending;
        expect(denied.status).toBe(403);
        expect(denied.body).not.toHaveProperty('counts');
        expect(denied.body).not.toHaveProperty('posts');
      }
    }
    expect(xSaved.getSavedWatch).not.toHaveBeenCalled();
    expect(xSaved.listSavedPostPage).not.toHaveBeenCalled();
    xSaved.getSavedWatch.mockResolvedValue({ enabled: false });
    xSaved.listSavedPostPage.mockResolvedValue({ posts: [], counts: {}, nextBefore: null });
    expect((await request(app).get(`${base}?reference=any&ageBand=unknown&minRatio=1`)).status).toBe(200);
    expect(xSaved.listSavedPostPage).toHaveBeenLastCalledWith(ACCOUNT,
      { reference: 'any', ageBand: 'unknown', minRatio: '1' }, { agent: false });
    expect((await request(makeApp('agent')).get(`${base}?state=pending`)).status).toBe(200);
    expect(xSaved.listSavedPostPage).toHaveBeenLastCalledWith(ACCOUNT, { state: 'pending' }, { agent: true });
  });

  it('passes search, media and source filters through and rejects invalid values', async () => {
    xSaved.getSavedWatch.mockResolvedValue({ enabled: true });
    xSaved.listSavedPostPage.mockResolvedValue({ posts: [], counts: {}, nextBefore: null });
    const ok = await request(app).get(`${base}?q=%20100%25_off%20&media=images&source=bookmark`);
    expect(ok.status).toBe(200);
    expect(xSaved.listSavedPostPage).toHaveBeenLastCalledWith(ACCOUNT, { q: '100%_off', media: 'images', source: 'bookmark' }, { agent: false });
    for (const media of ['video', 'software']) {
      expect((await request(app).get(`${base}?media=${media}`)).status).toBe(200);
    }
    for (const source of ['like', 'manual']) {
      expect((await request(app).get(`${base}?source=${source}`)).status).toBe(200);
    }
    expect((await request(app).get(`${base}?q=`)).status).toBe(400);
    expect((await request(app).get(`${base}?q=%20%20`)).status).toBe(400);
    expect((await request(app).get(`${base}?q=${'a'.repeat(201)}`)).status).toBe(400);
    expect((await request(app).get(`${base}?media=audio`)).status).toBe(400);
    expect((await request(app).get(`${base}?source=repost`)).status).toBe(400);
  });

  it('accepts only supported watch settings', async () => {
    xSaved.updateSavedWatch.mockResolvedValue({ enabled: true });
    expect((await request(app).put(`${base}/watch`).send({ enabled: true, intervalMinutes: 60, triage: 'mind', sources: ['like'] })).status).toBe(200);
    expect((await request(app).put(`${base}/watch`).send({ intervalMinutes: 7 })).status).toBe(400);
    expect((await request(app).put(`${base}/watch`).send({ triage: 'auto-post' })).status).toBe(400);
    expect(xSaved.updateSavedWatch).toHaveBeenCalledTimes(1);
  });

  it('refreshes one validated saved post without accepting a URL or options', async () => {
    const path = `${base}/123/refresh`;
    const refreshed = { state: 'done', remoteId: '123', signals: { readable: true } };
    xSaved.refreshSavedPost.mockResolvedValue(refreshed);
    const response = await request(app).post(path);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(refreshed);
    expect((await request(app).post(`${path}?url=elsewhere`)).status).toBe(400);
    expect((await request(app).post(path).send({ url: 'https://example.com/' })).status).toBe(400);
    expect((await request(app).post(`${base}/abc/refresh`)).status).toBe(400);
    expect(xSaved.refreshSavedPost).toHaveBeenCalledExactlyOnceWith(ACCOUNT, '123');
  });

  it('runs an action with its validated input and records who asked', async () => {
    xSaved.runSavedPostAction.mockResolvedValue({ post: {}, result: { status: 'done' } });
    const res = await request(app).post(`${base}/123/actions`).set('Authorization', 'Bearer t').send({ action: 'add-to-mood-board', boardName: 'Neon' });
    expect(res.status).toBe(200);
    expect(xSaved.runSavedPostAction).toHaveBeenCalledWith(ACCOUNT, '123', { action: 'add-to-mood-board', boardName: 'Neon' }, { actor: 'agent' });
    expect((await request(app).post(`${base}/123/actions`).send({ action: 'post-reply' })).status).toBe(400);
    expect((await request(app).post(`${base}/abc/actions`).send({ action: 'just-liked' })).status).toBe(400);
  });

  it('adds a post by URL and updates a post state', async () => {
    xSaved.addSavedPost.mockResolvedValue({ remoteId: '9' });
    expect((await request(app).post(base).send({ url: 'https://x.com/example/status/9' })).status).toBe(201);
    xSaved.updateSavedPost.mockResolvedValue({ remoteId: '9', state: 'done' });
    expect((await request(app).patch(`${base}/9`).send({ state: 'done', note: 'kept' })).status).toBe(200);
    expect(xSaved.updateSavedPost).toHaveBeenCalledWith(ACCOUNT, '9', { state: 'done', note: 'kept' }, { actor: 'operator' });
    expect((await request(app).patch(`${base}/9`).send({})).status).toBe(400);
  });

  it('records a style study result only with a valid study id and a bounded prompt and render id', async () => {
    const studyId = '00000000-0000-4000-8000-0000000000aa';
    const url = `${base}/123/style-studies/${studyId}/result`;
    xSaved.reportStyleStudyResult.mockResolvedValue({ post: {}, result: { status: 'pending' } });
    const body = { prompt: 'Grainy handheld night footage', videoHistoryId: '00000000-0000-4000-8000-0000000000bb' };
    expect((await request(app).post(url).send(body)).status).toBe(200);
    expect(xSaved.reportStyleStudyResult).toHaveBeenCalledWith(ACCOUNT, '123', studyId, body);

    expect((await request(app).post(`${base}/123/style-studies/not-a-uuid/result`).send(body)).status).toBe(400);
    expect((await request(app).post(url).send({ ...body, prompt: '' })).status).toBe(400);
    expect((await request(app).post(url).send({ ...body, prompt: 'x'.repeat(2_001) })).status).toBe(400);
    expect((await request(app).post(url).send({ ...body, videoHistoryId: '../etc/passwd' })).status).toBe(400);
    expect((await request(app).post(url).send({ ...body, status: 'done' })).status).toBe(400);
    expect(xSaved.reportStyleStudyResult).toHaveBeenCalledTimes(1);
  });
});

