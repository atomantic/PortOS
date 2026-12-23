import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import { closeLoopbackServer, startLoopbackServer } from '../lib/testHelper.js';
import runwayCreative from './runwayCreative.js';

const mocks = vi.hoisted(() => ({ start: vi.fn(), submit: vi.fn(), importTask: vi.fn() }));
vi.mock('../services/runwayCreative/auth.js', () => ({ startRunwayCreativeAuth: mocks.start }));
vi.mock('../services/runwayCreative/media.js', () => ({ submitRunwayCreative: mocks.submit, importRunwayCreativeTask: mocks.importTask }));

const mount = '/api/video-gen/runway-creative';
let http;
let baseUrl;
const post = (path, origin, body) => fetch(`${baseUrl}${mount}/${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
});

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(mount, runwayCreative);
  app.use(errorMiddleware);
  http = await startLoopbackServer(app);
  baseUrl = `http://127.0.0.1:${http.address().port}`;
});
afterAll(async () => { if (http) await closeLoopbackServer(http); });

describe('Runway Creative operator routes', () => {
  it('uses host control for the credential and generation surface', () => {
    expect(isHostControlRoute('GET', `${mount}/status`)).toBe(true);
    for (const endpoint of ['connect', 'callback', 'disconnect', 'models', 'generate', 'preview', 'task', 'import']) {
      expect(isHostControlRoute('POST', `${mount}/${endpoint}`)).toBe(true);
    }
  });

  it('does not register redirects on another origin or a plaintext remote host', async () => {
    expect((await post('connect', baseUrl, { origin: 'https://different.example.test' })).status).toBe(400);
    const plain = 'http://portos.example.test';
    expect((await post('connect', plain, { origin: plain })).status).toBe(400);
    expect(mocks.start).not.toHaveBeenCalled();
    mocks.start.mockResolvedValue({ authorizationUrl: 'https://mcp.runwayml.com/authorize' });
    expect((await post('connect', baseUrl, { origin: baseUrl })).status).toBe(200);
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith(baseUrl);
  });

  it('rejects foreign billing options before the paid operation', async () => {
    const body = { kind: 'video', model: 'gen-4.5', prompt: 'Synthetic scene' };
    expect((await post('generate', baseUrl, { ...body, apiKey: 'dev-key' })).status).toBe(400);
    expect((await post('generate', baseUrl, { ...body, settings: { draft: true } })).status).toBe(400);
    expect(mocks.submit).not.toHaveBeenCalled();
    mocks.submit.mockResolvedValue({ id: 'synthetic-task', kind: 'video' });
    expect((await post('generate', baseUrl, body)).status).toBe(202);
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(body);
  });

  it('imports audio whose prompt this browser never had', async () => {
    const body = { kind: 'audio', id: 'synthetic-audio', model: 'seed-audio-1.5' };
    mocks.importTask.mockResolvedValue({ trackId: 'track-demo', filename: 'take.wav' });
    expect((await post('import', baseUrl, body)).status).toBe(200);
    expect(mocks.importTask).toHaveBeenCalledExactlyOnceWith({ ...body, outputIndex: 0 });
    expect((await post('import', baseUrl, { ...body, prompt: '' })).status).toBe(400);
  });
});
