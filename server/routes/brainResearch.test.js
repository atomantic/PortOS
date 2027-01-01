import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  enabled: true, start: vi.fn(), refresh: vi.fn(), cancel: vi.fn(), list: vi.fn(), versions: vi.fn(), read: vi.fn(), pin: vi.fn(), remove: vi.fn(),
  schedule: vi.fn(), setSchedule: vi.fn(), sync: vi.fn(), check: vi.fn(), stopCheck: vi.fn(),
}));
const services = Object.values(mocks).filter((mock) => typeof mock === 'function');
vi.mock('../services/research/sourceChecks.js', () => ({ startSourceCheck: mocks.check, cancelSourceCheck: mocks.stopCheck, isCheckingSources: () => true }));
vi.mock('../services/research/feature.js', () => ({
  assertResearchEnabled: async () => { if (!mocks.enabled) throw new ServerError('off', { status: 409, code: 'RESEARCH_FEATURE_OFF' }); },
}));
vi.mock('../services/research/runs.js', () => ({ startResearch: mocks.start, refreshResearch: mocks.refresh, cancelResearch: mocks.cancel }));
vi.mock('../services/research/schedules.js', () => ({ getResearchSchedule: mocks.schedule, setResearchSchedule: mocks.setSchedule, syncResearchSchedules: mocks.sync }));
vi.mock('../services/research/store.js', () => ({
  listReports: mocks.list, listVersions: mocks.versions, readReport: mocks.read, setPinned: mocks.pin, deleteReport: mocks.remove,
}));
const { default: routes } = await import('./brainResearch.js');
const { buildResearchPrompt } = await import('../services/research/prompt.js');

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.portosAuthContext = { enabled: true, authenticated: true, method: req.headers['x-example-auth'] ?? 'session' }; next(); });
app.use('/api/brain/research', routes);
app.use(errorMiddleware);
const ID = '00000000-0000-4000-8000-000000000001';
const OLDER = '00000000-0000-4000-8000-000000000002';
const input = { question: ' Do otters hold hands? ', depth: 'quick', providerId: 'claude-code' };

beforeEach(() => {
  mocks.enabled = true;
  for (const mock of services) mock.mockReset().mockResolvedValue({ ok: true });
  mocks.remove.mockResolvedValue({ ok: true, ids: [ID] });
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

  it('answers a report with its versions and its schedule', async () => {
    mocks.read.mockResolvedValue({ id: ID, seriesId: 'first' });
    mocks.versions.mockResolvedValue([{ id: ID }]);
    mocks.schedule.mockResolvedValue({ cadence: 'weekly' });
    expect((await request(app).get(`/api/brain/research/${ID}`)).body).toEqual({ id: ID, seriesId: 'first', versions: [{ id: ID }], schedule: { cadence: 'weekly' }, checking: true });
    expect(mocks.versions).toHaveBeenCalledWith('first');
    expect(mocks.schedule).toHaveBeenCalledWith('first');
  });

  it('refreshes and schedules with the authority the server derived, and refuses an unknown schedule', async () => {
    const as = (method, path, auth) => request(app)[method](`/api/brain/research/${ID}${path}`).set('x-example-auth', auth);
    expect((await as('post', '/refresh', 'session').send({})).status).toBe(202);
    expect(mocks.refresh).toHaveBeenLastCalledWith(ID, { hasHostControl: true });
    await as('post', '/refresh', 'peer').send({});
    expect(mocks.refresh).toHaveBeenLastCalledWith(ID, { hasHostControl: false });
    await as('put', '/schedule', 'session').send({ cadence: 'monthly' });
    expect(mocks.setSchedule).toHaveBeenLastCalledWith(ID, 'monthly', { hasHostControl: true });
    await as('put', '/schedule', 'peer').send({ cadence: null });
    expect(mocks.setSchedule).toHaveBeenLastCalledWith(ID, null, { hasHostControl: false });
    for (const bad of [{}, { cadence: 'hourly' }, { cadence: 'weekly', providerId: 'another' }]) {
      expect((await as('put', '/schedule', 'session').send(bad)).status).toBe(400);
    }
    expect(mocks.setSchedule).toHaveBeenCalledTimes(2);
  });

  it('pins a version, and deletes one unless every version is asked for', async () => {
    await request(app).patch(`/api/brain/research/${ID}`).send({ pinned: true });
    expect(mocks.pin).toHaveBeenCalledWith(ID, true);
    await request(app).delete(`/api/brain/research/${ID}`);
    expect(mocks.remove).toHaveBeenLastCalledWith(ID, { all: false });
    expect(mocks.sync).not.toHaveBeenCalled();
    mocks.remove.mockResolvedValue({ ok: true, ids: [ID, OLDER], unscheduled: true });
    await request(app).delete(`/api/brain/research/${ID}?versions=all`);
    expect(mocks.remove).toHaveBeenLastCalledWith(ID, { all: true });
    expect(mocks.stopCheck).toHaveBeenCalledWith(OLDER);
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect((await request(app).delete(`/api/brain/research/${ID}?versions=some`)).status).toBe(400);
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
      request(app).post(`/api/brain/research/${ID}/refresh`).send({}), request(app).put(`/api/brain/research/${ID}/schedule`).send({ cadence: 'weekly' }), request(app).patch(`/api/brain/research/${ID}`).send({ pinned: true }),
    ];
    for (const response of await Promise.all(calls)) expect(response.body.code).toBe('RESEARCH_FEATURE_OFF');
    for (const mock of services) expect(mock).not.toHaveBeenCalled();
  });
});
