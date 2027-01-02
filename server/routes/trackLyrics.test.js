import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

vi.mock('../services/tracks/requireTrack.js', () => ({ requireTrack: vi.fn() }));
vi.mock('../services/tracks/lyricCuesStore.js', () => ({ getLyricCues: vi.fn(), saveLyricEdit: vi.fn() }));
vi.mock('../services/tracks/trackLyricAlignJob.js', () => ({
  startTrackLyricAlign: vi.fn(),
  attachTrackLyricAlignSseClient: vi.fn(),
  cancelTrackLyricAlign: vi.fn(),
}));

const { requireTrack } = await import('../services/tracks/requireTrack.js');
const { getLyricCues, saveLyricEdit } = await import('../services/tracks/lyricCuesStore.js');
const { startTrackLyricAlign, attachTrackLyricAlignSseClient, cancelTrackLyricAlign } = await import('../services/tracks/trackLyricAlignJob.js');
const { default: router } = await import('./trackLyrics.js');

const app = express();
app.use(express.json());
app.use('/api/tracks', router);
app.use(errorMiddleware);

const stored = {
  cues: [
    { id: 'a', text: 'First line', startSec: 1, endSec: 2.5 },
    { id: 'b', text: 'Second line', startSec: 3, endSec: 4 },
  ],
  alignmentSource: 'mms-fa', audioFilename: 'take.wav', updatedAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  requireTrack.mockResolvedValue({ id: 'track-1', title: 'My Song: Live!' });
});

describe('track lyric routes', () => {
  it('reads and replaces stored cues, honoring renderId', async () => {
    getLyricCues.mockResolvedValue(stored);
    const read = await request(app).get('/api/tracks/track-1/lyrics/cues?renderId=r1');
    expect(read.body).toEqual({ lyricCues: stored });
    expect(getLyricCues).toHaveBeenCalledWith('track-1', 'r1');

    saveLyricEdit.mockResolvedValue(stored);
    const put = await request(app).put('/api/tracks/track-1/lyrics/cues').send({ cues: stored.cues });
    expect(put.status).toBe(200);
    expect(saveLyricEdit).toHaveBeenCalledWith('track-1', undefined, { cues: stored.cues, line: undefined });

    const bad = await request(app).put('/api/tracks/track-1/lyrics/cues').send({ cues: [{ text: 'x', startSec: -4 }] });
    expect(bad.status).toBe(400);
    expect((await request(app).put('/api/tracks/track-1/lyrics/cues').send({ nope: 1 })).status).toBe(400);

    await request(app).put('/api/tracks/track-1/lyrics/cues').send({ line: { id: 'a', startSec: 2 } });
    expect(saveLyricEdit).toHaveBeenLastCalledWith('track-1', undefined, { cues: undefined, line: { id: 'a', startSec: 2 } });
    for (const body of [{}, { line: { id: 'a' } }, { line: { id: 'a', text: ' ' } }, { cues: [], line: { id: 'a', startSec: 2 } }]) {
      expect((await request(app).put('/api/tracks/track-1/lyrics/cues').send(body)).status).toBe(400);
    }
  });

  it('starts a detached alignment job and answers 202', async () => {
    startTrackLyricAlign.mockResolvedValue({ jobId: 'job-1' });
    const res = await request(app).post('/api/tracks/track-1/lyrics/align').send({ separateVocals: true, renderId: 'r1' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ jobId: 'job-1' });
    expect(startTrackLyricAlign).toHaveBeenCalledWith('track-1', { separateVocals: true, renderId: 'r1' });
  });

  it('404s an unknown job stream and cancels a known job', async () => {
    attachTrackLyricAlignSseClient.mockReturnValue(false);
    expect((await request(app).get('/api/tracks/lyrics/align/missing/events')).status).toBe(404);
    cancelTrackLyricAlign.mockReturnValue(true);
    const res = await request(app).post('/api/tracks/lyrics/align/job-1/cancel');
    expect(res.status).toBe(200);
    expect(cancelTrackLyricAlign).toHaveBeenCalledWith('job-1');
  });

  it.each([
    ['lrc', 'text/plain', '[00:01.00]First line'],
    ['srt', 'application/x-subrip', '1\n00:00:01,000 --> 00:00:02,500\nFirst line'],
    ['vtt', 'text/vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nFirst line'],
  ])('exports %s as a download', async (format, type, head) => {
    getLyricCues.mockResolvedValue(stored);
    const res = await request(app).get(`/api/tracks/track-1/lyrics/export?format=${format}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain(type);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="My-Song-Live.${format}"`);
    expect(res.text.startsWith(head)).toBe(true);
  });

  it('refuses an export with nothing aligned and an unknown format', async () => {
    getLyricCues.mockResolvedValue(null);
    expect((await request(app).get('/api/tracks/track-1/lyrics/export?format=lrc')).status).toBe(404);
    getLyricCues.mockResolvedValue({ ...stored, cues: [{ id: 'a', text: 'Plain', startSec: null, endSec: null }] });
    expect((await request(app).get('/api/tracks/track-1/lyrics/export?format=lrc')).status).toBe(404);
    expect((await request(app).get('/api/tracks/track-1/lyrics/export?format=mp3')).status).toBe(400);
  });
});
