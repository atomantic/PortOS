import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { softwareJobLog } from '../lib/softwareJobLog.js';
import { request } from '../lib/testHelper.js';
import { recordingOperatorIo } from '../test/recordingOperatorIo.js';

vi.mock('../services/videoDownload.js', () => ({
  startVideoDownload: vi.fn(async () => ({ jobId: 'job-1' })),
  attachDownloadSseClient: vi.fn(() => true),
  cancelVideoDownload: vi.fn(() => true),
  listDownloads: vi.fn(async () => [{ id: 'dl-1', filename: 'downloaded-dl-1.mp4', source: 'download' }]),
  deleteDownload: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../services/ytdlpUpdate.js', () => ({
  getYtDlpUpdateStatus: vi.fn(async () => ({ installed: true, version: '2026.08.19', canUpdate: true })),
  installYtDlp: vi.fn(),
  updateYtDlp: vi.fn(async () => ({ success: true, version: '2026.08.19' })),
}));

import * as svc from '../services/videoDownload.js';
import * as ytdlpUpdate from '../services/ytdlpUpdate.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';

// asyncHandler emits `error` whenever the app has `io`. A listener keeps Node
// from treating that as an unhandled error event and dropping the response.
errorEvents.on('error', () => {});
import videoDownloadRoutes from './videoDownload.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.set('io', recordingOperatorIo());
  app.use('/api/devtools/video-download', videoDownloadRoutes);
  app.use(errorMiddleware);
  return app;
}

const ytdlpFrames = (app) => app.get('io').emit.mock.calls
  .filter(([topic]) => topic === 'ytdlp:update')
  .map(([, frame]) => frame);

describe('video download routes (#1946)', () => {
  it('rejects a repeated query key with 400 (downloads, #16428)', async () => {
    const res = await request(app).get('/api/devtools/video-download/downloads?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

  let app;
  beforeEach(() => { app = makeApp(); vi.clearAllMocks(); softwareJobLog('ytdlp').reset(); });

  it('POST / starts a job for a valid URL', async () => {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const r = await request(app).post('/api/devtools/video-download').send({ url });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ jobId: 'job-1' });
    expect(svc.startVideoDownload).toHaveBeenCalledWith(url);
  });

  it('POST / rejects a non-URL body before reaching the service', async () => {
    const r = await request(app).post('/api/devtools/video-download').send({ url: 'not a url' });
    expect(r.status).toBe(400);
    expect(svc.startVideoDownload).not.toHaveBeenCalled();
  });

  it('GET /downloads lists downloaded videos (not read as a jobId)', async () => {
    const r = await request(app).get('/api/devtools/video-download/downloads');
    expect(r.status).toBe(200);
    expect(r.body[0].id).toBe('dl-1');
    expect(svc.attachDownloadSseClient).not.toHaveBeenCalled();
  });

  it('GET /downloads returns a bounded envelope when pagination is requested', async () => {
    svc.listDownloads.mockResolvedValueOnce(
      Array.from({ length: 5 }, (_, i) => ({ id: `dl-${i}`, source: 'download' })),
    );
    const r = await request(app).get('/api/devtools/video-download/downloads?limit=2&offset=1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      items: [
        { id: 'dl-1', source: 'download' },
        { id: 'dl-2', source: 'download' },
      ],
      total: 5,
      limit: 2,
      offset: 1,
    });
  });

  it('DELETE /downloads/:id deletes a download', async () => {
    const r = await request(app).delete('/api/devtools/video-download/downloads/dl-1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(svc.deleteDownload).toHaveBeenCalledWith('dl-1');
  });

  it('GET /:jobId/events 404s when the job is unknown', async () => {
    svc.attachDownloadSseClient.mockReturnValueOnce(false);
    const r = await request(app).get('/api/devtools/video-download/missing/events');
    expect(r.status).toBe(404);
  });

  it('POST /:jobId/cancel proxies to the service', async () => {
    const r = await request(app).post('/api/devtools/video-download/job-1/cancel');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(svc.cancelVideoDownload).toHaveBeenCalledWith('job-1');
  });

  // `yt-dlp` has to stay a literal first segment rather than falling into
  // `/:jobId/events`, the same collision `downloads` is guarded against above.
  it('GET /yt-dlp reports update status instead of being read as a jobId', async () => {
    const r = await request(app).get('/api/devtools/video-download/yt-dlp');
    expect(r.status).toBe(200);
    expect(r.body.version).toBe('2026.08.19');
    expect(svc.attachDownloadSseClient).not.toHaveBeenCalled();
  });

  it('POST /yt-dlp/update accepts the job and reports completion on the socket', async () => {
    const r = await request(app).post('/api/devtools/video-download/yt-dlp/update');
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ started: true, jobId: 'ytdlp-update', kind: 'update' });
    await vi.waitFor(() => expect(ytdlpFrames(app)).toEqual([
      expect.objectContaining({ event: 'complete', version: '2026.08.19' }),
    ]));
    expect(svc.cancelVideoDownload).not.toHaveBeenCalled();
    expect(softwareJobLog('ytdlp').active()).toBeNull();
  });

  it('POST /yt-dlp/install accepts the job without waiting for Homebrew', async () => {
    ytdlpUpdate.installYtDlp.mockResolvedValueOnce({ success: true, version: '2026.08.19' });
    const r = await request(app).post('/api/devtools/video-download/yt-dlp/install');
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ started: true, jobId: 'ytdlp-install', kind: 'install' });
    await vi.waitFor(() => expect(ytdlpUpdate.installYtDlp).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(softwareJobLog('ytdlp').active()).toBeNull());
  });

  // A refusal (Homebrew pin, missing binary, failed upgrade) is returned rather
  // than thrown by the service. The HTTP response only means the job started;
  // the page learns it failed from the error frame.
  it('POST /yt-dlp/update reports a refusal on the socket', async () => {
    ytdlpUpdate.updateYtDlp.mockResolvedValueOnce({ success: false, error: 'yt-dlp is pinned in Homebrew.' });
    const r = await request(app).post('/api/devtools/video-download/yt-dlp/update');
    expect(r.status).toBe(202);
    expect(r.body.started).toBe(true);
    await vi.waitFor(() => expect(ytdlpFrames(app).at(-1)).toMatchObject({
      event: 'error', message: 'yt-dlp is pinned in Homebrew.',
    }));
  });

  it('POST /yt-dlp/update refuses a second job while the first is still running', async () => {
    let release;
    ytdlpUpdate.updateYtDlp.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ success: true, version: '2026.08.19' });
    }));
    const first = await request(app).post('/api/devtools/video-download/yt-dlp/update');
    expect(first.status).toBe(202);
    await vi.waitFor(() => expect(ytdlpUpdate.updateYtDlp).toHaveBeenCalledOnce());
    const second = await request(app).post('/api/devtools/video-download/yt-dlp/update');
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('YTDLP_BUSY');
    release();
    await vi.waitFor(() => expect(softwareJobLog('ytdlp').active()).toBeNull());
  });
});
