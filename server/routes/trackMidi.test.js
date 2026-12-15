import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  startTrackMidiTranscription: vi.fn(async () => ({ jobId: 'job-1', model: 'large' })),
  getTrackMidi: vi.fn(async () => ({ midiTranscription: null, jobId: null })),
  cancelMidiTranscription: vi.fn(() => false),
  attachMidiTranscriptionSseClient: vi.fn(() => false),
}));
vi.mock('../services/trackAudioIntel/midi.js', () => ({
  startTrackMidiTranscription: mocks.startTrackMidiTranscription,
  getTrackMidi: mocks.getTrackMidi,
}));
vi.mock('../services/audioMidiTranscription.js', () => ({
  cancelMidiTranscription: mocks.cancelMidiTranscription,
  attachMidiTranscriptionSseClient: mocks.attachMidiTranscriptionSseClient,
}));

const { default: trackMidiRoutes } = await import('./trackMidi.js');
const app = express();
app.use(express.json());
app.use('/api/tracks', trackMidiRoutes);
app.use(errorMiddleware);

beforeEach(() => vi.clearAllMocks());

describe('track MIDI routes', () => {
  it('starts a transcription for the take and validates the body', async () => {
    const res = await request(app).post('/api/tracks/track-1/transcribe-midi').send({ model: 'large', renderId: 'render-1' });
    expect([res.status, res.body]).toEqual([202, { jobId: 'job-1', model: 'large' }]);
    expect(mocks.startTrackMidiTranscription).toHaveBeenCalledWith('track-1', { model: 'large', renderId: 'render-1' });
    const bad = await request(app).post('/api/tracks/track-1/transcribe-midi').send({ model: 'huge' });
    expect(bad.status).toBe(400);
    expect(mocks.startTrackMidiTranscription).toHaveBeenCalledTimes(1);
  });

  it('reads the saved transcription for a take', async () => {
    mocks.getTrackMidi.mockResolvedValueOnce({ midiTranscription: { filename: 'a.mid' }, jobId: null });
    const res = await request(app).get('/api/tracks/track-1/midi?renderId=render-1');
    expect([res.status, res.body.midiTranscription]).toEqual([200, { filename: 'a.mid' }]);
    expect(mocks.getTrackMidi).toHaveBeenCalledWith('track-1', 'render-1');
    expect((await request(app).get('/api/tracks/track-1/midi?other=1')).status).toBe(400);
  });

  it('404s events and cancel for an unknown job', async () => {
    expect((await request(app).get('/api/tracks/transcribe-midi/nope/events')).status).toBe(404);
    expect((await request(app).post('/api/tracks/transcribe-midi/nope/cancel')).status).toBe(404);
    mocks.cancelMidiTranscription.mockReturnValueOnce(true);
    const res = await request(app).post('/api/tracks/transcribe-midi/job-1/cancel');
    expect(res.status).toBe(200);
  });
});
