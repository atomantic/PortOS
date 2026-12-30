import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';

const observeError = vi.fn();
beforeAll(() => errorEvents.on('error', observeError));
afterAll(() => errorEvents.off('error', observeError));

const x = vi.hoisted(() => ({
  createAccount: vi.fn(),
  deleteAccount: vi.fn(),
  deleteDraft: vi.fn(),
  getAccount: vi.fn(),
  getAccountGrowth: vi.fn(),
  linkDraftToPost: vi.fn(),
  listAccounts: vi.fn(),
  listDrafts: vi.fn(),
  listPosts: vi.fn(),
  openAccountDestination: vi.fn(),
  openApprovedDraft: vi.fn(),
  reviewDraft: vi.fn(),
  syncAccount: vi.fn(),
  updateAccount: vi.fn(),
  createDraft: vi.fn(),
  updateDraft: vi.fn(),
}));
vi.mock('../services/x.js', () => x);

const addManualObservation = vi.hoisted(() => vi.fn());
vi.mock('../services/x/ageMetrics.js', () => ({ addManualObservation }));

import xRoutes from './x.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/x', xRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('X routes', () => {
  let app;

  beforeEach(() => {
    app = makeApp();
    vi.clearAllMocks();
    x.listAccounts.mockResolvedValue([]);
  });

  it('records only explicit valid manual observations for an existing account', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const emit = vi.fn();
    app.set('io', recordingOperatorIo(emit));
    x.getAccount.mockResolvedValue({ id });
    const payload = { remoteId: '123', observedAt: '2026-01-01T01:00:00Z', impressions: 0, bookmarks: null };
    addManualObservation.mockResolvedValue({ id: 'obs', ...payload });
    const url = `/api/x/accounts/${id}/growth/observations`;
    const response = await request(app).post(url).send(payload);
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject(payload);
    expect(addManualObservation).toHaveBeenCalledWith(id, payload);
    expect(emit).toHaveBeenCalledWith('x:changed', { accountId: id });
    for (const invalid of [ { ...payload, impressions: null }, { ...payload, impressions: -1 }, { ...payload, impressions: '0' }, { ...payload, remoteId: 'abc' }, { ...payload, source: 'browser-profile' }, { ...payload, observedAt: '2026-01-01' } ]) {
      expect((await request(app).post(url).send(invalid)).status).toBe(400);
    }
    x.getAccount.mockResolvedValueOnce(null);
    expect((await request(app).post(url).send(payload)).status).toBe(404);
    expect(addManualObservation).toHaveBeenCalledTimes(1);
  });

  it('normalizes an @ handle and does not accept an arbitrary username', async () => {
    x.createAccount.mockResolvedValue({ id: '00000000-0000-4000-8000-000000000001', username: 'example_user' });
    const created = await request(app).post('/api/x/accounts').send({ label: 'Example', username: '@Example_User' });
    expect(created.status).toBe(201);
    expect(x.createAccount).toHaveBeenCalledWith(expect.objectContaining({ username: 'Example_User' }));

    const rejected = await request(app).post('/api/x/accounts').send({ label: 'Bad', username: 'not valid' });
    expect(rejected.status).toBe(400);
    expect(x.createAccount).toHaveBeenCalledTimes(1);
  });

  it('answers 404 for a missing draft and 409 only for a wrong-state one', async () => {
    const id = '00000000-0000-4000-8000-000000000010';
    const missing = Object.assign(new Error('X draft not found'), { status: 404 });
    x.reviewDraft.mockRejectedValueOnce(missing);
    expect((await request(app).post(`/api/x/drafts/${id}/review`).send({ state: 'approved' })).status).toBe(404);
    x.reviewDraft.mockResolvedValueOnce(null);
    expect((await request(app).post(`/api/x/drafts/${id}/review`).send({ state: 'approved' })).status).toBe(409);
    x.openApprovedDraft.mockRejectedValueOnce(missing);
    expect((await request(app).post(`/api/x/drafts/${id}/open`).send({})).status).toBe(404);
    x.openApprovedDraft.mockResolvedValueOnce(null);
    expect((await request(app).post(`/api/x/drafts/${id}/open`).send({})).status).toBe(409);
  });

  it('validates edits, returns the updated draft, and broadcasts the affected account', async () => {
    const id = '00000000-0000-4000-8000-000000000010';
    const accountId = '00000000-0000-4000-8000-000000000001';
    const emit = vi.fn();
    app.set('io', recordingOperatorIo(emit));
    const updated = { id, accountId, body: 'Revised draft', state: 'draft' };
    x.updateDraft.mockResolvedValueOnce(updated);
    const response = await request(app).patch(`/api/x/drafts/${id}`).send({ body: ' Revised draft ' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(updated);
    expect(x.updateDraft).toHaveBeenCalledWith(id, { body: 'Revised draft' });
    expect(emit).toHaveBeenCalledWith('x:changed', { accountId });

    for (const payload of [{}, { body: ' ' }, { body: 'x'.repeat(4001) }, { body: 'Hi', state: 'approved' }]) {
      expect((await request(app).patch(`/api/x/drafts/${id}`).send(payload)).status).toBe(400);
    }
    expect((await request(app).patch('/api/x/drafts/invalid').send({ body: 'Hi' })).status).toBe(400);
    expect(x.updateDraft).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls.filter(([event]) => event === 'x:changed')).toEqual([['x:changed', { accountId }]]);
  });

  it('returns a conflict for a draft in a state that forbids editing', async () => {
    x.updateDraft.mockResolvedValueOnce(null);
    const response = await request(app).patch('/api/x/drafts/00000000-0000-4000-8000-000000000010').send({ body: 'Hi' });
    expect(response.status).toBe(409);
  });

  it('deletes a local draft with an empty response and broadcasts only on success', async () => {
    const id = '00000000-0000-4000-8000-000000000010';
    const accountId = '00000000-0000-4000-8000-000000000001';
    const emit = vi.fn();
    app.set('io', recordingOperatorIo(emit));
    x.deleteDraft.mockResolvedValueOnce(accountId).mockResolvedValueOnce(null);

    expect((await request(app).delete('/api/x/drafts/invalid')).status).toBe(400);
    const response = await request(app).delete(`/api/x/drafts/${id}`);
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect((await request(app).delete(`/api/x/drafts/${id}`)).status).toBe(404);
    expect(x.deleteDraft.mock.calls).toEqual([[id], [id]]);
    expect(emit.mock.calls.filter(([event]) => event === 'x:changed')).toEqual([['x:changed', { accountId }]]);
  });

  it.each(['posts', 'drafts'])('404s %s for an unknown account and 200s an empty list for a real one', async (kind) => {
    const id = '00000000-0000-4000-8000-000000000001';
    x.listPosts.mockResolvedValue([]);
    x.listDrafts.mockResolvedValue([]);
    x.getAccount.mockResolvedValueOnce(null);
    expect((await request(app).get(`/api/x/accounts/${id}/${kind}`)).status).toBe(404);
    x.getAccount.mockResolvedValueOnce({ id });
    const ok = await request(app).get(`/api/x/accounts/${id}/${kind}`);
    expect(ok.status).toBe(200);
    expect(ok.body[kind]).toEqual([]);
  });

  it('validates draft attachments on create and update and rejects arbitrary paths, URLs, or mixed media', async () => {
    const accountId = '00000000-0000-4000-8000-000000000001';
    const draftId = '00000000-0000-4000-8000-000000000010';
    x.createDraft.mockResolvedValueOnce({ id: draftId, accountId, body: 'With media', attachments: [{ kind: 'image', ref: 'a.png' }], state: 'draft' });
    const created = await request(app).post('/api/x/drafts').send({
      accountId,
      body: 'With media',
      attachments: [{ kind: 'image', ref: 'a.png' }],
    });
    expect(created.status).toBe(201);
    expect(x.createDraft).toHaveBeenCalledWith({ accountId, body: 'With media', attachments: [{ kind: 'image', ref: 'a.png' }] });

    x.updateDraft.mockResolvedValueOnce({ id: draftId, accountId, body: 'With media', attachments: [], state: 'draft' });
    const cleared = await request(app).patch(`/api/x/drafts/${draftId}`).send({ attachments: [] });
    expect(cleared.status).toBe(200);
    expect(x.updateDraft).toHaveBeenCalledWith(draftId, { attachments: [] });

    x.createDraft.mockResolvedValueOnce({ id: draftId, accountId, body: 'With alt text', attachments: [{ kind: 'image', ref: 'a.png', altText: 'A frame' }], state: 'draft' });
    const withAltCreate = await request(app).post('/api/x/drafts').send({ accountId, body: 'With alt text', attachments: [{ kind: 'image', ref: 'a.png', altText: ' A frame ' }] });
    expect(withAltCreate.status).toBe(201);
    expect(x.createDraft).toHaveBeenCalledWith({ accountId, body: 'With alt text', attachments: [{ kind: 'image', ref: 'a.png', altText: 'A frame' }] });

    x.updateDraft.mockResolvedValueOnce({ id: draftId, accountId, attachments: [{ kind: 'image', ref: 'a.png', altText: 'A frame' }], state: 'draft' });
    const withAlt = await request(app).patch(`/api/x/drafts/${draftId}`).send({ attachments: [{ kind: 'image', ref: 'a.png', altText: ' A frame ' }] });
    expect(withAlt.status).toBe(200);
    expect(x.updateDraft).toHaveBeenCalledWith(draftId, { attachments: [{ kind: 'image', ref: 'a.png', altText: 'A frame' }] });

    const invalidAttachments = [
      [{ kind: 'image', ref: '../secret.png' }],
      [{ kind: 'image', ref: '/Users/example/a.png' }],
      [{ kind: 'image', ref: 'https://example.com/a.png' }],
      [{ kind: 'image', ref: 'vector.svg' }],
      [{ kind: 'image', ref: 'a.png', altText: 'x'.repeat(1001) }],
      [{ kind: 'image', ref: 'a.png', altText: 'a\0b' }],
      [{ kind: 'video', ref: 'vid-1', altText: 'Image only' }],
      [{ kind: 'video', ref: 'file:///tmp/cut.mp4' }],
      [{ kind: 'image', ref: 'a.png' }, { kind: 'video', ref: 'vid-1' }],
      [{ kind: 'video', ref: 'vid-1' }, { kind: 'video', ref: 'vid-2' }],
      [{ kind: 'image', ref: 'a.png' }, { kind: 'image', ref: 'a.png' }],
      Array.from({ length: 5 }, (_, i) => ({ kind: 'image', ref: `img-${i}.png` })),
    ];
    for (const attachments of invalidAttachments) {
      expect((await request(app).post('/api/x/drafts').send({ accountId, body: 'Bad', attachments })).status).toBe(400);
      expect((await request(app).patch(`/api/x/drafts/${draftId}`).send({ attachments })).status).toBe(400);
    }
    expect(x.createDraft).toHaveBeenCalledTimes(2);
    expect(x.updateDraft).toHaveBeenCalledTimes(2);
  });

  it('keeps browser handoffs behind the named destination allowlist', async () => {
    x.openAccountDestination.mockResolvedValue({ pageId: 'page-1', url: 'https://x.com/example_user' });
    const response = await request(app)
      .post('/api/x/accounts/00000000-0000-4000-8000-000000000001/open')
      .send({ kind: 'profile' });
    expect(response.status).toBe(200);
    expect(x.openAccountDestination).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', 'profile');

    const rejected = await request(app)
      .post('/api/x/accounts/00000000-0000-4000-8000-000000000001/open')
      .send({ kind: 'javascript' });
    expect(rejected.status).toBe(400);
  });

  it('returns growth analytics for an existing account and 404s an unknown one', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const payload = { accountId: id, originalsCount: 5, medianImpressions: 300, breakouts: [], followerSnapshots: [], followerDelta: null, batchReview: { batchSize: 30, totalOriginals: 5, completedBatches: 0, nextBatchProgress: { count: 5, target: 30 }, batches: [] }, tagSuggestions: { pillars: [], formats: [], hookTypes: [] } };
    x.getAccount.mockResolvedValueOnce(null);
    expect((await request(app).get(`/api/x/accounts/${id}/growth`)).status).toBe(404);

    x.getAccount.mockResolvedValueOnce({ id });
    x.getAccountGrowth.mockResolvedValueOnce(payload);
    const ok = await request(app).get(`/api/x/accounts/${id}/growth`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual(payload);

    expect((await request(app).get(`/api/x/accounts/${id}/growth?extra=1`)).status).toBe(400);
  });

  it('validates draft tags on create/update and normalizes X status URLs when linking a draft', async () => {
    const accountId = '00000000-0000-4000-8000-000000000001';
    const draftId = '00000000-0000-4000-8000-000000000010';
    const emit = vi.fn();
    app.set('io', recordingOperatorIo(emit));

    x.createDraft.mockResolvedValueOnce({ id: draftId, accountId, body: 'Tagged', pillar: 'shipping', format: 'demo', hookType: null, state: 'draft' });
    const created = await request(app).post('/api/x/drafts').send({
      accountId, body: 'Tagged', pillar: ' shipping ', format: 'demo', hookType: '   ',
    });
    expect(created.status).toBe(201);
    expect(x.createDraft).toHaveBeenCalledWith({
      accountId, body: 'Tagged', pillar: 'shipping', format: 'demo', hookType: null,
    });

    x.linkDraftToPost.mockResolvedValueOnce({ id: draftId, accountId, state: 'opened', publishedRemoteId: '1750000000000000099' });
    const linked = await request(app).patch(`/api/x/drafts/${draftId}/link`).send({
      publishedRemoteId: 'https://x.com/example_user/status/1750000000000000099?s=20',
    });
    expect(linked.status).toBe(200);
    expect(x.linkDraftToPost).toHaveBeenCalledWith(draftId, '1750000000000000099');
    expect(emit).toHaveBeenCalledWith('x:changed', { accountId });

    x.linkDraftToPost.mockResolvedValueOnce({ id: draftId, accountId, state: 'opened', publishedRemoteId: null });
    const unlinked = await request(app).patch(`/api/x/drafts/${draftId}/link`).send({ publishedRemoteId: '' });
    expect(unlinked.status).toBe(200);
    expect(x.linkDraftToPost).toHaveBeenCalledWith(draftId, null);

    expect((await request(app).patch(`/api/x/drafts/${draftId}/link`).send({ publishedRemoteId: 'not-a-post-id' })).status).toBe(400);
    expect((await request(app).post('/api/x/drafts').send({ accountId, body: 'Too long tag', pillar: 'x'.repeat(81) })).status).toBe(400);
  });
});
