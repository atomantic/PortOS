import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { request } from '../lib/testHelper.js';

vi.mock('../services/videoDownload.js', () => ({
  startVideoDownload: vi.fn(async () => ({ jobId: 'job-1' })),
  attachDownloadSseClient: vi.fn(() => true),
  cancelVideoDownload: vi.fn(() => true),
  listDownloads: vi.fn(async () => [{ id: 'dl-1', filename: 'downloaded-dl-1.mp4', source: 'download' }]),
  deleteDownload: vi.fn(async () => ({ ok: true })),
  analyzeDownload: vi.fn(async (id) => ({
    downloadId: id,
    title: 'Clip',
    media: { width: 1280, height: 720, frameRate: 24, durationSec: 6 },
    contactSheet: { url: '/data/video-thumbnails/download-analysis-abc-sheet.png', contentType: 'image/png', columns: 6, rows: 2, intervalSec: 0.5, timestampsSec: [0, 0.5] },
    stills: [{ kind: 'contact-sheet', url: '/data/video-thumbnails/download-analysis-abc-sheet.png', contentType: 'image/png', timestampsSec: [0, 0.5] }],
    cuts: { status: 'detected', threshold: 0.3, count: 1, timestampsSec: [2.0] },
    audio: { status: 'silent', hasAudioStream: false, durationSec: null, bpm: null, tempoSource: null, tempoConfidence: null, gridDecision: null, gridReason: null, beats: [], downbeats: [], sections: [], energy: null },
  })),
}));

vi.mock('../services/ytdlpUpdate.js', async (importOriginal) => {
  const { ytDlpJobs } = await importOriginal();
  return {
    ytDlpJobs,
    getYtDlpUpdateStatus: vi.fn(async () => ({ installed: true, version: '2026.08.19', canUpdate: true, ...ytDlpJobs.status() })),
    installYtDlp: vi.fn(),
    updateYtDlp: vi.fn(),
  };
});

import * as svc from '../services/videoDownload.js';
import * as ytdlpUpdate from '../services/ytdlpUpdate.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';
import videoDownloadRoutes from './videoDownload.js';

const onRouteError = () => {};
beforeAll(() => { errorEvents.on('error', onRouteError); });
afterAll(() => { errorEvents.off('error', onRouteError); });

function makeApp() {
  const app = express();
  app.use(express.json());
  app.set('io', recordingOperatorIo());
  app.use('/api/devtools/video-download', videoDownloadRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('video download routes (#1946)', () => {
  it('rejects a repeated query key with 400 (downloads, #16428)', async () => {
    const res = await request(app).get('/api/devtools/video-download/downloads?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

  let app;
  beforeEach(() => { app = makeApp(); vi.clearAllMocks(); });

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
    expect(svc.deleteDownload).toHaveBeenCalledWith('dl-1', { force: false });
  });

  it('DELETE /downloads/:id?force=1 passes the Delete anyway override', async () => {
    const r = await request(app).delete('/api/devtools/video-download/downloads/dl-1?force=1');
    expect(r.status).toBe(200);
    expect(svc.deleteDownload).toHaveBeenLastCalledWith('dl-1', { force: true });
  });

  it('POST /downloads/:id/analysis analyzes a downloaded video by ID', async () => {
    const r = await request(app).post('/api/devtools/video-download/downloads/dl-1/analysis');
    expect(r.status).toBe(200);
    expect(r.body.downloadId).toBe('dl-1');
    expect(r.body.contactSheet.url).toMatch(/^\/data\/video-thumbnails\//);
    expect(svc.analyzeDownload).toHaveBeenCalledWith('dl-1');
  });

  it('POST /downloads/:id/analysis rejects caller-supplied path or url fields with 400', async () => {
    for (const body of [{ path: '/etc/passwd' }, { filePath: '/tmp/a.mp4' }, { url: 'https://example.com/v.mp4' }]) {
      const r = await request(app).post('/api/devtools/video-download/downloads/dl-1/analysis').send(body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
    }
    expect(svc.analyzeDownload).not.toHaveBeenCalled();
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

  it('POST /:jobId/cancel maps an unknown job to 404 and a finalizing one to 409', async () => {
    svc.cancelVideoDownload.mockReturnValueOnce(false);
    expect((await request(app).post('/api/devtools/video-download/job-1/cancel')).status).toBe(404);
    svc.cancelVideoDownload.mockReturnValueOnce({ ok: false, code: 'ALREADY_TERMINAL' });
    const r = await request(app).post('/api/devtools/video-download/job-1/cancel');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ALREADY_TERMINAL');
  });

  // `yt-dlp` has to stay a literal first segment rather than falling into
  // `/:jobId/events`, the same collision `downloads` is guarded against above.
  it('GET /yt-dlp reports update status instead of being read as a jobId', async () => {
    const r = await request(app).get('/api/devtools/video-download/yt-dlp');
    expect(r.status).toBe(200);
    expect(r.body.version).toBe('2026.08.19');
    expect(svc.attachDownloadSseClient).not.toHaveBeenCalled();
  });

  it.each(['install', 'update'])('POST /yt-dlp/%s returns 202 before work finishes and exposes its buffered progress', async (verb) => {
    const { promise, resolve } = Promise.withResolvers();
    const action = verb === 'install' ? ytdlpUpdate.installYtDlp : ytdlpUpdate.updateYtDlp;
    action.mockImplementationOnce(({ onProgress }) => {
      onProgress({ event: 'progress', message: 'Downloading package' });
      return promise;
    });

    const accepted = await request(app).post(`/api/devtools/video-download/yt-dlp/${verb}`);
    expect(accepted.status).toBe(202);
    const { jobId } = accepted.body;
    expect(accepted.body).toEqual({ started: true, jobId: expect.any(String) });
    await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
    const status = await request(app).get('/api/devtools/video-download/yt-dlp');
    expect(status.body.job).toMatchObject({
      id: jobId, kind: `ytdlp-${verb}`, lines: expect.arrayContaining([expect.objectContaining({ jobId, message: 'Downloading package' })]),
    });

    const other = verb === 'install' ? 'update' : 'install';
    expect((await request(app).post(`/api/devtools/video-download/yt-dlp/${other}`)).status).toBe(409);

    resolve({ success: true, version: '2026.08.19' });
    await vi.waitFor(() => expect(app.get('io').emit).toHaveBeenCalledWith('ytdlp:update', expect.objectContaining({ jobId, event: 'complete' })));
    const done = await request(app).get('/api/devtools/video-download/yt-dlp');
    expect(done.body.job).toBeNull();
    expect(done.body.lastJob.id).toBe(jobId);
  });

  it('broadcasts a refusal as a terminal error after accepting the job', async () => {
    const message = 'yt-dlp is pinned in Homebrew.';
    ytdlpUpdate.updateYtDlp.mockResolvedValueOnce({ success: false, error: message });
    const response = await request(app).post('/api/devtools/video-download/yt-dlp/update');
    expect(response.status).toBe(202);
    await vi.waitFor(() => expect(app.get('io').emit).toHaveBeenCalledWith(
      'ytdlp:update', expect.objectContaining({ event: 'error', jobId: response.body.jobId, message }),
    ));
  });
});
