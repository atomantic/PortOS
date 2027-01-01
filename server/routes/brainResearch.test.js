import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({ enabled: true, start: vi.fn(), cancel: vi.fn(), list: vi.fn(), read: vi.fn(), remove: vi.fn(), check: vi.fn(), stopCheck: vi.fn() }));
vi.mock('../services/research/sourceChecks.js', () => ({ startSourceCheck: mocks.check, cancelSourceCheck: mocks.stopCheck, isCheckingSources: () => true }));
vi.mock('../services/research/feature.js', () => ({
  assertResearchEnabled: async () => { if (!mocks.enabled) throw new ServerError('off', { status: 409, code: 'RESEARCH_FEATURE_OFF' }); },
}));
vi.mock('../services/research/runs.js', () => ({
  startResearch: mocks.start, cancelResearch: mocks.cancel,
}));
vi.mock('../services/research/store.js', () => ({ listReports: mocks.list, readReport: mocks.read, deleteReport: mocks.remove }));
const { default: routes } = await import('./brainResearch.js');
const { buildResearchPrompt } = await import('../services/research/prompt.js');

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.portosAuthContext = { enabled: true, authenticated: true, method: req.headers['x-example-auth'] ?? 'session' }; next(); });
app.use('/api/brain/research', routes);
app.use(errorMiddleware);
const ID = '00000000-0000-4000-8000-000000000001';
const input = { question: ' Do otters hold hands? ', depth: 'quick', providerId: 'claude-code' };

beforeEach(() => {
  mocks.enabled = true;
  for (const mock of [mocks.start, mocks.cancel, mocks.list, mocks.read, mocks.remove, mocks.check, mocks.stopCheck]) mock.mockReset().mockResolvedValue({ ok: true });
});

describe('/api/brain/research', () => {
  it('previews the exact prompt without starting a run', async () => {
    const { question, depth } = input;
    const response = await request(app).post('/api/brain/research/preview').send({ question, depth });
    expect(response.body).toEqual(buildResearchPrompt({ question, depth }));
    expect(response.body.sentPrompt.startsWith(question)).toBe(true);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('passes the question on as written, with the authority the server derived', async () => {
    expect((await request(app).post('/api/brain/research').send(input)).status).toBe(202);
    expect(mocks.start).toHaveBeenCalledWith(input, { hasHostControl: true });
    await request(app).post('/api/brain/research').set('x-example-auth', 'peer').send(input);
    expect(mocks.start).toHaveBeenLastCalledWith(input, { hasHostControl: false });
  });

  it('counts and refuses a question over the limit, and refuses a blank one or an unknown option', async () => {
    const long = await request(app).post('/api/brain/research').send({ ...input, question: 'a'.repeat(4001) });
    expect(long.status).toBe(400);
    expect(JSON.stringify(long.body)).toContain('4001 characters');
    for (const bad of [{ question: '  ' }, { depth: 'forever' }, { args: ['--tools', 'Bash'] }]) {
      expect((await request(app).post('/api/brain/research').send({ ...input, ...bad })).status).toBe(400);
    }
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('pages and searches the list', async () => {
    await request(app).get('/api/brain/research?q=otters&limit=5&offset=10');
    expect(mocks.list).toHaveBeenCalledWith({ q: 'otters', limit: 5, offset: 10 });
  });

  it('answers 404 when there is no run to cancel', async () => {
    mocks.cancel.mockResolvedValue(false);
    expect((await request(app).post(`/api/brain/research/${ID}/cancel`).send({})).status).toBe(404);
  });

  it('starts a source check, says when one is running, and stops it with a deleted report', async () => {
    expect((await request(app).post(`/api/brain/research/${ID}/check`).send({})).status).toBe(202);
    expect(mocks.check).toHaveBeenCalledWith(ID);
    expect((await request(app).get(`/api/brain/research/${ID}`)).body).toMatchObject({ checking: true });
    await request(app).delete(`/api/brain/research/${ID}`);
    expect(mocks.stopCheck).toHaveBeenCalledWith(ID);
  });

  it('refuses every route while the feature is off', async () => {
    mocks.enabled = false;
    const calls = [
      request(app).get('/api/brain/research'), request(app).get(`/api/brain/research/${ID}`), request(app).post('/api/brain/research').send(input),
      request(app).post('/api/brain/research/preview').send(input), request(app).post(`/api/brain/research/${ID}/cancel`).send({}), request(app).delete(`/api/brain/research/${ID}`),
      request(app).post(`/api/brain/research/${ID}/check`).send({}),
    ];
    for (const response of await Promise.all(calls)) expect(response.body.code).toBe('RESEARCH_FEATURE_OFF');
    for (const mock of [mocks.start, mocks.cancel, mocks.list, mocks.read, mocks.remove, mocks.check]) expect(mock).not.toHaveBeenCalled();
  });
});
