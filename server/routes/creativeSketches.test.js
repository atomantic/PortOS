import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const f = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), rate: vi.fn(), decide: vi.fn(), remove: vi.fn(), retry: vi.fn(), session: vi.fn() }));
vi.mock('../services/creativeSketches/store.js', () => ({ listSketches: f.list, readSketch: f.read, rateSketch: f.rate, decideSketch: f.decide, deleteCommissionSketch: f.remove }));
vi.mock('../services/creativeSketches/sketchSet.js', () => ({ retrySketch: f.retry }));
vi.mock('../services/auth.js', () => ({ verifyRequestSessionIdentity: f.session }));

import router from './creativeSketches.js';

const app = express();
app.use((req, _res, next) => { req.portosAuthContext = { enabled: true, method: 'session', authenticated: true }; next(); });
app.use(express.json());
app.use('/api/creative-sketches', router);
app.use(errorMiddleware);

const id = '00000000-0000-4000-8000-000000000001';
const url = `/api/creative-sketches/${id}`;
const idea = { id, source: 'idea', status: 'ready', output: 'A draft.', request: { kind: 'story', idea: { title: 'The room' }, direction: '' } };
const signedIn = () => f.session.mockResolvedValue({ kind: 'session', label: null });
const agent = () => f.session.mockResolvedValue({ kind: 'session', label: 'agent' });

beforeEach(() => {
  vi.clearAllMocks();
  f.list.mockResolvedValue([]);
  f.read.mockResolvedValue({ id, source: 'commission', status: 'ready' });
  f.rate.mockResolvedValue({ id, rating: 'good' });
  f.decide.mockImplementation(async (sketchId, { action }) => ({ ...idea, status: { keep: 'kept', park: 'parked', restore: 'ready', revise: 'queued' }[action] }));
});

describe('creative sketch API', () => {
  it('lets a delegated agent work with a commission sketch', async () => {
    agent();
    expect((await request(app).get('/api/creative-sketches?source=commission&unrated=true&limit=12')).status).toBe(200);
    expect(f.list).toHaveBeenCalledExactlyOnceWith({ source: 'commission', unrated: true, limit: 12 });
    expect((await request(app).post(`${url}/rating`).send({ rating: 'good', tags: ['more-experimental'] })).status).toBe(200);
    expect(f.rate).toHaveBeenCalledExactlyOnceWith(id, { rating: 'good', tags: ['more-experimental'] });
    expect((await request(app).post(`${url}/decision`).send({ action: 'park' })).status).toBe(200);
  });

  it('requires an operator for commission sketch deletion and validates its target', async () => {
    agent();
    expect((await request(app).delete(url)).status).toBe(403);
    expect(f.remove).not.toHaveBeenCalled();
    signedIn();
    f.remove.mockResolvedValue({ id, deleted: true });
    expect((await request(app).delete(url)).body).toEqual({ id, deleted: true });
    expect(f.remove).toHaveBeenCalledExactlyOnceWith(id);
    expect((await request(app).delete(url + '?extra=true')).status).toBe(400);
    expect((await request(app).delete('/api/creative-sketches/invalid')).status).toBe(400);
  });

  it('tries an unfinished idea again', async () => {
    signedIn();
    f.retry.mockResolvedValue({ id, status: 'queued' });
    const answer = await request(app).post(`${url}/decision`).send({ action: 'retry' });
    expect([answer.status, answer.body]).toEqual([200, { id, status: 'queued' }]);
    expect(f.retry).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.decide).not.toHaveBeenCalled();
  });

  it('keeps idea drafts, and any list that could hold one, with the signed-in user', async () => {
    agent();
    f.read.mockResolvedValue(idea);
    for (const path of ['', '?source=idea', `/${id}`]) {
      expect((await request(app).get(`/api/creative-sketches${path}`)).body.code).toBe('IDEA_DRAFT_OPERATOR_REQUIRED');
    }
    expect((await request(app).post(`${url}/rating`).send({ rating: 'bad' })).status).toBe(403);
    expect((await request(app).post(`${url}/decision`).send({ action: 'keep' })).status).toBe(403);
    expect([f.list, f.rate, f.decide].flatMap(mock => mock.mock.calls)).toEqual([]);
    signedIn();
    expect((await request(app).get('/api/creative-sketches')).status).toBe(200);
    expect((await request(app).get(url)).body).toMatchObject({ id, revisable: true });
    expect((await request(app).post(`${url}/decision`).send({ action: 'keep' })).body).toMatchObject({ status: 'kept', revisable: true });
  });

  it('refuses a revision that would fail again, before touching the draft', async () => {
    signedIn();
    f.read.mockResolvedValue({ ...idea, request: { ...idea.request, idea: { title: 'The room', notes: 'long note '.repeat(9000) } } });
    const revised = await request(app).post(`${url}/decision`).send({ action: 'revise', feedback: 'Quieter.' });
    expect([revised.status, revised.body.code]).toEqual([422, 'IDEA_DRAFT_OVER_LIMIT']);
    expect(f.decide).not.toHaveBeenCalled();
  });

  it('lists several states at once', async () => {
    signedIn();
    expect((await request(app).get('/api/creative-sketches?status=ready,kept')).status).toBe(200);
    expect(f.list).toHaveBeenCalledExactlyOnceWith({ statuses: ['ready', 'kept'] });
    expect((await request(app).get('/api/creative-sketches?status=ready,lost')).status).toBe(400);
  });

  it('refuses an empty rating, an unknown verdict and an unknown filter', async () => {
    signedIn();
    expect((await request(app).post(`${url}/rating`).send({})).status).toBe(400);
    expect((await request(app).post(`${url}/rating`).send({ rating: 'up' })).status).toBe(400);
    expect((await request(app).get('/api/creative-sketches?kind=film')).status).toBe(400);
    expect((await request(app).post(`${url}/decision`).send({ action: 'keep', feedback: 'x' })).status).toBe(400);
    expect(f.rate).not.toHaveBeenCalled();
  });
});
