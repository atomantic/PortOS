import { describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';
import { findFfmpeg } from '../lib/ffmpeg/discovery.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import gifRoutes from './videoGenGif.js';

vi.mock('../lib/paths.js', async (original) => ({
  ...await original(),
  PATHS: { ...(await original()).PATHS, videos: fileURLToPath(new URL('../../client/src/components/musicVideo/', import.meta.url)) },
}));
vi.mock('../services/videoGen/history.js', () => ({
  getHistoryItem: async (id) => id === 'decoupled-history-id' ? { id, filename: 'short-clip.fixture.mp4' } : null,
}));

const apiPath = '/api/video-gen/history/decoupled-history-id/gif';

function appFor() {
  const app = express();
  app.use(express.json());
  app.use('/api/video-gen', gifRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('Video History GIF export', () => {
  it('requires host control, like the sharing encode', () => {
    expect(isHostControlRoute('POST', apiPath)).toBe(true);
  });

  it('rejects invalid render controls and missing local history', async () => {
    const app = appFor();
    expect((await request(app).post(apiPath).send({ width: 999 })).status).toBe(400);
    expect((await request(app).post(apiPath.replace('decoupled-history-id', 'not-here')).send({})).status).toBe(404);
  });

  it('resolves a real history id to the independent filename and returns animated GIF bytes', async ({ skip }) => {
    if (!(await findFfmpeg())) skip();
    const http = await startLoopbackServer(appFor());
    try {
      const response = await fetch(`http://127.0.0.1:${http.address().port}${apiPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec: 0.25, durationSec: 0.5, fps: 12 }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/gif');
      expect(response.headers.get('content-disposition')).toContain('clip-decoupled-history-id.gif');
      const asset = Buffer.from(await response.arrayBuffer());
      const info = await sharp(asset, { animated: true }).metadata();
      expect(info).toMatchObject({ format: 'gif', pages: 6, loop: 0, width: 64, pageHeight: 36 });
      expect(info.delay.reduce((sum, delay) => sum + delay, 0)).toBeCloseTo(500, -2);
    } finally {
      await closeLoopbackServer(http);
    }
  });
});
