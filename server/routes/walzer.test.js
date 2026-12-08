import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

vi.mock('../services/walzerSamples.js', () => ({
  getWalzerStatus: vi.fn(),
  setupWalzerSamples: vi.fn(),
  resolveWalzerSamplePath: vi.fn(),
}));

import router from './walzer.js';
import { getWalzerStatus, resolveWalzerSamplePath, setupWalzerSamples } from '../services/walzerSamples.js';

const app = express();
app.use(express.json());
app.use('/api/music/walzer', router);
app.use(errorMiddleware);

describe('walzer routes', () => {
  let tempDir;

  beforeEach(async () => {
    vi.clearAllMocks();
    tempDir = await mkdtemp(join(tmpdir(), 'portos-walzer-route-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('returns cache readiness from GET /api/music/walzer/status', async () => {
    const status = { ready: false, version: '0.2.0', installedCount: 0, totalCount: 174, missingCount: 174, message: 'Walzer sounds are not installed yet.' };
    getWalzerStatus.mockResolvedValue(status);
    const res = await request(app).get('/api/music/walzer/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
  });

  it('streams SSE frames from POST /api/music/walzer/setup', async () => {
    const status = { ready: true, version: '0.2.0', installedCount: 174, totalCount: 174, missingCount: 0, message: 'Ready' };
    setupWalzerSamples.mockImplementation(async ({ onLine }) => {
      onLine?.('Cached 174/174 samples');
      return { outcome: 'ready', status, downloaded: 174 };
    });
    const res = await request(app).post('/api/music/walzer/setup').send({});
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toContain('Cached 174/174 samples');
    expect(res.text).toContain('"type":"complete"');
  });

  it('returns 404 for uncached or disallowed samples and serves cached FLAC files', async () => {
    resolveWalzerSamplePath.mockResolvedValueOnce(null);
    const missing = await request(app).get('/api/music/walzer/audio/not-real.flac');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('WALZER_SAMPLE_NOT_FOUND');

    const samplePath = join(tempDir, 'uzu-bd-0.flac');
    await writeFile(samplePath, Buffer.from('fLaC-fake-bytes'));
    resolveWalzerSamplePath.mockResolvedValueOnce(samplePath);
    const hit = await request(app).get('/api/music/walzer/audio/uzu-bd-0.flac');
    expect(hit.status).toBe(200);
    expect(hit.headers['content-type']).toContain('audio/flac');
    expect(hit.text).toBe('fLaC-fake-bytes');
  });
});
