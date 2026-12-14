import { describe, it, expect } from 'vitest';
import {
  getSeriesEditorialMock,
  analyzeIssueMock,
  getSeriesJudgeMock,
  judgeIssueMock,
  startSeriesAnalysisMock,
  makeApp,
} from './pipeline.testFixtures.js';
import { request } from '../lib/testHelper.js';

describe('editorial roadmap routes', () => {
  it('GET /series/:id/editorial returns 404 for an unknown series', async () => {
    const r = await request(makeApp()).get('/api/pipeline/series/ser-nope/editorial');
    expect(r.status).toBe(404);
    expect(getSeriesEditorialMock).not.toHaveBeenCalled();
  });

  it('GET /series/:id/editorial dispatches the aggregate for a known series', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).get(`/api/pipeline/series/${ser.body.id}/editorial`);
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty('coverage');
    expect(getSeriesEditorialMock).toHaveBeenCalledWith(ser.body.id);
  });

  it('POST /issues/:id/editorial/analyze validates body and dispatches', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });

    const bad = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/editorial/analyze`)
      .send({ force: 'yes' });
    expect(bad.status).toBe(400);

    const ok = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/editorial/analyze`)
      .send({ force: true });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('complete');
    expect(analyzeIssueMock).toHaveBeenCalledWith(iss.body.id, { force: true });
  });

  it('POST /issues/:id/editorial/analyze returns 404 for an unknown issue', async () => {
    const r = await request(makeApp())
      .post('/api/pipeline/issues/iss-nope/editorial/analyze')
      .send({});
    expect(r.status).toBe(404);
    expect(analyzeIssueMock).not.toHaveBeenCalled();
  });

  it('POST /series/:id/editorial/analyze returns runId + sseUrl', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/editorial/analyze`).send({});
    expect(r.status).toBe(200);
    expect(r.body.runId).toBe('ed-run-1');
    expect(r.body.sseUrl).toBe(`/api/pipeline/series/${ser.body.id}/editorial/analyze/progress`);
    expect(startSeriesAnalysisMock).toHaveBeenCalled();
  });

  it('GET /issues/:id/editorial returns a none-status stub when never analyzed', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const r = await request(app).get(`/api/pipeline/issues/${iss.body.id}/editorial`);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('none');
  });
});

describe('quality judge routes (#2167)', () => {
  it('GET /series/:id/judge returns 404 for an unknown series', async () => {
    const r = await request(makeApp()).get('/api/pipeline/series/ser-nope/judge');
    expect(r.status).toBe(404);
    expect(getSeriesJudgeMock).not.toHaveBeenCalled();
  });

  it('GET /series/:id/judge dispatches the aggregate for a known series', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).get(`/api/pipeline/series/${ser.body.id}/judge`);
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty('coverage');
    expect(getSeriesJudgeMock).toHaveBeenCalledWith(ser.body.id);
  });

  it('POST /issues/:id/judge validates body and dispatches', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });

    const bad = await request(app).post(`/api/pipeline/issues/${iss.body.id}/judge`).send({ stageId: 'nonsense' });
    expect(bad.status).toBe(400);

    const ok = await request(app).post(`/api/pipeline/issues/${iss.body.id}/judge`).send({ stageId: 'prose', force: true });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('complete');
    expect(judgeIssueMock).toHaveBeenCalledWith(iss.body.id, { stageId: 'prose', force: true });
  });

  it('POST /issues/:id/judge returns 404 for an unknown issue', async () => {
    const r = await request(makeApp()).post('/api/pipeline/issues/iss-nope/judge').send({});
    expect(r.status).toBe(404);
    expect(judgeIssueMock).not.toHaveBeenCalled();
  });

  it('GET /issues/:id/judge returns a none-status stub when never judged', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const r = await request(app).get(`/api/pipeline/issues/${iss.body.id}/judge`);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('none');
  });
});
