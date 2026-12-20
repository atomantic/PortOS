/**
 * POST /api/music-video/from-track: a project started from a track carries the track's cached
 * analysis, aligned lyrics, vocal stem and MIDI transcription, and nothing is measured again.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  store: new Map(),
  track: null,
  intel: null,
  stems: {},
  lyricCues: null,
  libraryFiles: new Set(),
  measure: vi.fn(),
  separate: vi.fn(),
}));

vi.mock('../../services/tracks/requireTrack.js', () => ({
  requireTrack: vi.fn(async (id) => {
    if (!mocks.track || mocks.track.id !== id) throw Object.assign(new Error('Track not found'), { status: 404, code: 'NOT_FOUND' });
    return mocks.track;
  }),
}));
vi.mock('../../services/tracks/index.js', () => ({ getTrack: vi.fn(async () => mocks.track) }));
vi.mock('../../services/tracks/lyricCuesStore.js', () => ({ getLyricCues: vi.fn(async () => mocks.lyricCues) }));
vi.mock('../../services/trackAudioIntel/index.js', () => ({
  resolveTrackAudio: vi.fn(async (trackId) => ({ trackId, audioFilename: mocks.track.audioFilename, path: `/library/${mocks.track.audioFilename}` })),
  getTrackIntel: vi.fn(async () => mocks.intel),
  analyzeTrack: mocks.measure,
}));
vi.mock('../../services/stemSeparation/index.js', () => ({
  listSeparatedStems: vi.fn(async () => mocks.stems),
  startStemSeparation: mocks.separate,
}));
vi.mock('../../services/pipeline/musicLibrary.js', async (importOriginal) => ({
  ...(await importOriginal()),
  statMusicTrack: vi.fn(async (filename) => (mocks.libraryFiles.has(filename) ? { size: 1 } : null)),
}));
vi.mock('../../services/musicVideo/vocalStem.js', async (importOriginal) => ({
  ...(await importOriginal()),
  attachLibraryVocalStem: vi.fn(async (id, { filename, sourcePath }) => {
    const next = { ...mocks.store.get(id), vocalStemFilename: filename, vocalStemMasterFilename: sourcePath.split('/').pop(), vocalStemDerived: true };
    mocks.store.set(id, next);
    return next;
  }),
}));
vi.mock('../../services/musicVideo/requireProject.js', () => ({
  requireProject: vi.fn(async (id) => {
    const project = mocks.store.get(id);
    if (!project) throw Object.assign(new Error('Project not found'), { status: 404, code: 'NOT_FOUND' });
    return project;
  }),
}));
vi.mock('../../services/musicVideo/projects/projects.js', () => ({
  createProject: vi.fn(async (input) => {
    const project = { id: 'mv-new', ...input, lyricCues: [], lyricMarkers: [], status: 'draft' };
    mocks.store.set(project.id, project);
    return project;
  }),
  deleteProject: vi.fn(async (id) => { mocks.store.delete(id); return { ok: true }; }),
  getProject: vi.fn(async (id) => mocks.store.get(id) ?? null),
  updateProject: vi.fn(async (id, patch) => {
    const next = { ...mocks.store.get(id), ...patch };
    mocks.store.set(id, next);
    return next;
  }),
  setProjectAnalysis: vi.fn(async (id, audioAnalysis) => {
    const next = { ...mocks.store.get(id), audioAnalysis, status: 'analyzed' };
    mocks.store.set(id, next);
    return next;
  }),
  mutateProjectRecord: vi.fn(async (id, change) => {
    const { project } = change(mocks.store.get(id));
    mocks.store.set(id, project);
    return { project };
  }),
}));

const { default: musicVideoRoutes } = await import('./index.js');
const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

const SHEET = '[Verse]\nWalking home\nunder neon';
const analysis = {
  version: 5, bpm: 120, beats: [0, 0.5], downbeats: [0], durationSec: 10, key: { key: 'C', mode: 'major', confidence: 0.9 },
  chords: [{ startSec: 0, endSec: 2, label: 'C' }], sections: [{ label: 'Section 1', startSec: 0, endSec: 10 }],
};
const alignedCues = {
  audioFilename: 'take.wav', alignmentSource: 'mms-fa',
  cues: [{ id: 'lc-1', text: 'Walking home', startSec: 1, endSec: 2 }, { id: 'lc-2', text: 'under neon', startSec: 3, endSec: 4 }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.store.clear();
  mocks.track = { id: 'track-1', title: 'Neon Walk', audioFilename: 'take.wav', lyrics: SHEET, renders: [] };
  mocks.intel = {
    audioAnalysis: analysis, waveformPeaks: [{ min: [0], max: [1] }],
    midiTranscription: { filename: 'take-midi.mid', model: 'large', createdAt: '2026-01-01T00:00:00.000Z', bpm: 120, beatGrid: null },
  };
  mocks.stems = { '4-stem': { vocals: 'take-vocals.wav', drums: 'take-drums.wav' } };
  mocks.lyricCues = alignedCues;
  mocks.libraryFiles = new Set(['take-vocals.wav', 'take-midi.mid']);
});

describe('POST /api/music-video/from-track', () => {
  it('seeds the project from the track\'s cached intelligence without measuring anything', async () => {
    const res = await request(app).post('/api/music-video/from-track').send({ trackId: 'track-1' });
    expect(res.status).toBe(201);
    expect(res.body.seeded).toEqual({ analysis: true, lyrics: true, lyricsAligned: true, vocalStem: true, midi: true });
    expect(res.body.project).toMatchObject({
      name: 'Neon Walk',
      trackId: 'track-1',
      audioAnalysis: expect.objectContaining({ bpm: 120, chords: analysis.chords, waveformPeaks: [{ min: [0], max: [1] }] }),
      lyricCues: alignedCues.cues,
      lyricTimingMasterFilename: 'take.wav',
      vocalStemFilename: 'take-vocals.wav',
      midiTranscription: { filename: 'take-midi.mid', model: 'large', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(mocks.measure).not.toHaveBeenCalled();
    expect(mocks.separate).not.toHaveBeenCalled();
  });

  it('skips each piece the track does not have yet and still creates the project', async () => {
    mocks.intel = null;
    mocks.stems = {};
    mocks.lyricCues = null;
    mocks.track.lyrics = '';
    const res = await request(app).post('/api/music-video/from-track').send({ trackId: 'track-1', name: 'Custom' });
    expect(res.status).toBe(201);
    expect(res.body.seeded).toEqual({ analysis: false, lyrics: false, lyricsAligned: false, vocalStem: false, midi: false });
    expect(res.body.project).toMatchObject({ name: 'Custom', trackId: 'track-1' });
    expect(res.body.project).not.toHaveProperty('audioAnalysis');
  });

  it('falls back to the 2-stem vocal and ignores a stem or MIDI file that left the library', async () => {
    mocks.stems = { '4-stem': { vocals: 'gone.wav' }, 'vocals-2': { vocals: 'take-vocals.wav' } };
    const res = await request(app).post('/api/music-video/from-track').send({ trackId: 'track-1' });
    expect(res.body.project.vocalStemFilename).toBe('take-vocals.wav');
    mocks.libraryFiles.delete('take-midi.mid');
    mocks.store.clear();
    const again = await request(app).post('/api/music-video/from-track').send({ trackId: 'track-1' });
    expect(again.body.seeded.midi).toBe(false);
  });

  it('refuses a track with no audio, an unknown track and a bad body without leaving a project', async () => {
    mocks.track.audioFilename = '';
    expect((await request(app).post('/api/music-video/from-track').send({ trackId: 'track-1' })).status).toBe(409);
    expect((await request(app).post('/api/music-video/from-track').send({ trackId: 'nope' })).status).toBe(404);
    expect((await request(app).post('/api/music-video/from-track').send({ trackId: 'track-1', extra: 1 })).status).toBe(400);
    expect(mocks.store.size).toBe(0);
  });

  it('removes the half-made project when seeding fails', async () => {
    const { attachLibraryVocalStem } = await import('../../services/musicVideo/vocalStem.js');
    attachLibraryVocalStem.mockRejectedValueOnce(new Error('stem write failed'));
    const res = await request(app).post('/api/music-video/from-track').send({ trackId: 'track-1' });
    expect(res.status).toBe(500);
    expect(mocks.store.size).toBe(0);
  });
});
