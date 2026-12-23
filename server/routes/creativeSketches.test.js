import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const f = vi.hoisted(() => ({ decide: vi.fn(), list: vi.fn(), read: vi.fn(), rate: vi.fn(), session: vi.fn() }));
vi.mock('../services/creativeSketches/store.js', () => ({ decideSketch: f.decide, listSketches: f.list, readSketch: f.read, rateSketch: f.rate }));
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
  f.decide.mockResolvedValue({ id, status: 'kept' });
});

describe('creative sketch API', () => {
  it('lets a delegated agent work with a commission sketch', async () => {
    agent();
    expect((await request(app).get('/api/creative-sketches?source=commission&unrated=true&limit=12')).status).toBe(200);
    expect(f.list).toHaveBeenCalledExactlyOnceWith({ source: 'commission', unrated: true, limit: 12 });
    expect((await request(app).post(`${url}/rating`).send({ rating: 'good' })).status).toBe(200);
    expect((await request(app).post(`${url}/decision`).send({ action: 'keep' })).body.status).toBe('kept');
  });

  it('keeps idea drafts, and any list that could hold one, with the signed-in user', async () => {
    agent();
    f.read.mockResolvedValue(idea);
    for (const path of ['', '?source=idea', `/${id}`]) {
      expect((await request(app).get(`/api/creative-sketches${path}`)).body.code).toBe('IDEA_DRAFT_OPERATOR_REQUIRED');
    }
    expect((await request(app).post(`${url}/rating`).send({ rating: 'bad' })).status).toBe(403);
    expect((await request(app).post(`${url}/decision`).send({ action: 'park' })).status).toBe(403);
    expect([f.list, f.rate, f.decide].flatMap(mock => mock.mock.calls)).toEqual([]);
    signedIn();
    expect((await request(app).get('/api/creative-sketches')).status).toBe(200);
    expect((await request(app).get(url)).body).toMatchObject({ id, revisable: true });
  });

  it('refuses an empty rating, an unknown verdict and an unknown filter', async () => {
    signedIn();
    expect((await request(app).post(`${url}/rating`).send({})).status).toBe(400);
    expect((await request(app).post(`${url}/rating`).send({ rating: 'up' })).status).toBe(400);
    expect((await request(app).get('/api/creative-sketches?kind=film')).status).toBe(400);
    expect(f.rate).not.toHaveBeenCalled();
  });
});
