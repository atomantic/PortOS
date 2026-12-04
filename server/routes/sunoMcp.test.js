import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import { closeLoopbackServer, startLoopbackServer } from '../lib/testHelper.js';
import sunoMcp from './sunoMcp.js';

const mocks = vi.hoisted(() => ({ start: vi.fn(), submit: vi.fn() }));
vi.mock('../services/sunoMcp/auth.js', () => ({ startSunoAuth: mocks.start }));
vi.mock('../services/sunoMcp/music.js', () => ({ submitSunoSong: mocks.submit }));
const mount = '/api/music/suno';
let http;
let baseUrl;
const post = (path, origin, body) => fetch(`${baseUrl}${mount}/${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
});
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(mount, sunoMcp);
  app.use(errorMiddleware);
  http = await startLoopbackServer(app);
  baseUrl = `http://127.0.0.1:${http.address().port}`;
});
afterAll(async () => { if (http) await closeLoopbackServer(http); });

describe('Suno operator routes', () => {
  it('requires operator authority for all implemented endpoints', () => {
    expect(isHostControlRoute('GET', `${mount}/status`)).toBe(true);
    for (const endpoint of ['connect', 'callback', 'disconnect', 'capabilities', 'generate', 'library', 'song']) {
      expect(isHostControlRoute('POST', `${mount}/${endpoint}`)).toBe(true);
    }
  });

  it('refuses a mismatched or insecure remote redirect origin before registering', async () => {
    expect((await post('connect', baseUrl, { origin: 'https://different.example.test' })).status).toBe(400);
    const insecure = 'http://portos.example.test';
    expect((await post('connect', insecure, { origin: insecure })).status).toBe(400);
    expect(mocks.start).not.toHaveBeenCalled();
    mocks.start.mockResolvedValue({ authorizationUrl: 'https://studio-api-prod.suno.com/api/v2/external/oauth/authorize/' });
    expect((await post('connect', baseUrl, { origin: baseUrl })).status).toBe(200);
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith(baseUrl);
  });

  it('rejects downloads and over-limit custom style before calling any paid action', async () => {
    const body = { operation: 'create', prompt: 'Synthetic song', submissionId: '6e6cd63b-3d6a-444c-9c52-96e444629029' };
    expect((await post('generate', baseUrl, { ...body, download: true })).status).toBe(400);
    expect((await post('generate', baseUrl, { ...body, prompt: 'a'.repeat(1001), lyrics: 'Retain the chorus' })).status).toBe(400);
    expect((await post('download', baseUrl, {})).status).toBe(404);
    expect(mocks.submit).not.toHaveBeenCalled();
    mocks.submit.mockResolvedValue({ songs: [] });
    expect((await post('generate', baseUrl, body)).status).toBe(202);
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(body);
  });
});
