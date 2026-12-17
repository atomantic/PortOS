import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, errorEvents } from '../lib/errorHandler.js';

const store = vi.hoisted(() => ({ writes: 0, raw: '[]' }));
vi.mock('../lib/fileUtils.js', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    tryReadFile: async () => store.raw,
    readJSONFile: async () => JSON.parse(store.raw),
    ensureDir: async () => {},
    atomicWrite: async (_path, data) => {
      store.writes++;
      store.raw = JSON.stringify(data);
    }
  };
});
import loopsRoutes from './loops.js';

const observe = () => {};
beforeAll(() => errorEvents.on('error', observe));
afterAll(() => errorEvents.off('error', observe));
beforeEach(() => {
  store.writes = 0;
  store.raw = '[]';
});

const app = express();
app.use(express.json());
app.use('/api/loops', loopsRoutes);
app.use(errorMiddleware);

describe('loops routes — caller errors are 4xx', () => {
  it.each([
    [{ prompt: 'hi', interval: 5 }],
    [{ prompt: 'hi', interval: 'abc' }],
    [{ prompt: 'hi', interval: '1m', timeout: 3_600_001 }],
    [{ prompt: '  \t\n', interval: '1m' }]
  ])('rejects %j with 400 before writing', async (body) => {
    const res = await request(app).post('/api/loops').send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(store.writes).toBe(0);
  });

  it('404s an unknown id on resume, trigger and patch', async () => {
    expect((await request(app).post('/api/loops/nope/resume')).status).toBe(404);
    expect((await request(app).post('/api/loops/nope/trigger')).status).toBe(404);
    expect((await request(app).patch('/api/loops/nope').send({ name: 'Renamed loop' })).status).toBe(404);
  });

  it('409s stop on a loop that is not running', async () => {
    const res = await request(app).post('/api/loops/nope/stop');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVALID_STATE');
  });
});

it('returns the exact prompt when creating a loop through the API', async () => {
  const prompt = '    example\n\n';
  const res = await request(app).post('/api/loops').send({ prompt, interval: '1m', timeout: 600_000, runImmediately: false });
  expect(res.status).toBe(201);
  try {
    expect(res.body.prompt).toBe(prompt);
    expect(res.body.name).toBe('example');
    expect(res.body.timeout).toBe(600_000);
  } finally {
    await request(app).post(`/api/loops/${res.body.id}/stop`);
  }
});

it('updates a running loop in place and returns the current card record', async () => {
  const created = await request(app).post('/api/loops').send({
    prompt: 'Original prompt', interval: '1h', cwd: '/old', providerId: 'old-provider', timeout: 600_000, runImmediately: false,
  });
  expect(created.status).toBe(201);
  const url = `/api/loops/${created.body.id}`;
  try {
    const updated = await request(app).patch(url).send({
      name: 'Updated name', prompt: '  Updated prompt\n', interval: '2h', cwd: null, providerId: null, timeout: null,
      runImmediately: true,
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      id: created.body.id, createdAt: created.body.createdAt, name: 'Updated name', prompt: '  Updated prompt\n',
      intervalMs: 7_200_000, cwd: null, providerId: null, timeout: null,
      isRunning: true, currentIteration: 0, history: [],
    });
    expect(updated.body).not.toHaveProperty('runImmediately');
    expect((await request(app).get(url)).body).toEqual(updated.body);
  } finally {
    await request(app).post(`${url}/stop`);
  }
});

it.each([
  [{ interval: '5s' }, 'interval', 'Interval must be between 10 seconds and 24 days'],
  [{ timeout: 3_600_001 }, 'timeout', 'Timeout must be at most 60 minutes'],
])('rejects an unsupported patch %j before writing', async (patch, path, message) => {
  const res = await request(app).patch('/api/loops/loop-1').send(patch);
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR', context: { details: [{ path, message }] } });
  expect(store.writes).toBe(0);
});
