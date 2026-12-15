import { mkdtemp, symlink, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { findFfmpeg } from '../../lib/ffmpeg.js';

const fixture = vi.hoisted(() => ({ root: '', track: vi.fn() }));
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, get data() { return fixture.root; }, get music() { return fixture.root; } } };
});
vi.mock('../tracks/index.js', async original => ({ ...await original(), getTrack: fixture.track }));
vi.mock('../../lib/audioAnalysis.js', async original => {
  const actual = await original();
  return { ...actual, analyzeAudioFileWithPcm: vi.fn(actual.analyzeAudioFileWithPcm) };
});
import { analyzeAudioFileWithPcm } from '../../lib/audioAnalysis.js';
import trackRoutes from '../../routes/tracks.js';
import musicRoutes from '../../routes/music.js';
import { cachedMasterAnalysis } from '../trackAudioIntel/index.js';

const app = express();
app.use(express.json());
app.use('/api/tracks', trackRoutes);
app.use('/api/music', musicRoutes);
app.use(errorMiddleware);
const root = '/api/tracks/track-a';
const reference = '/api/music/code/reference-audio';
let ffmpeg;

function writeTone(name, hz = 440) {
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=2`, join(fixture.root, name)]);
}

describe('Track intelligence and Synth reference routes', () => {
  beforeAll(async () => {
    fixture.root = await mkdtemp(join(tmpdir(), 'synth-ref-'));
    ffmpeg = await findFfmpeg();
  });
  afterAll(() => rm(fixture.root, { recursive: true, force: true }));

  it('coalesces active analysis, reuses measurements and invalidates changed bytes and filenames', async ({ skip }) => {
    if (!ffmpeg) skip();
    writeTone('original.wav');
    fixture.track.mockResolvedValue({ audioFilename: 'original.wav', renders: [] });
    expect((await request(app).get(`${root}/intel`)).body).toEqual(null);
    const [first, duplicate] = await Promise.all([request(app).post(`${root}/analyze`).send({}), request(app).post(`${root}/analyze`).send({})]);
    expect(first.status).toBe(200);
    expect(duplicate.body).toEqual(first.body);
    expect(first.body.waveformPeaks).toHaveLength(3);
    expect(first.body).toMatchObject({ stems: null, midiTranscription: null, lyricCues: null });
    expect(analyzeAudioFileWithPcm).toHaveBeenCalledTimes(1);
    expect((await request(app).post(reference).send({ trackId: 'track-a' })).body.summary).toMatch(/pitch classes A; .* A4/);
    expect((await request(app).post(`${root}/analyze/manual`).send({ bpm: 110, offsetSec: 0.25 })).body.audioAnalysis.beats[0]).toBe(0.25);
    const sections = [{ label: 'Intro', startSec: 0, endSec: 2 }];
    expect((await request(app).patch(`${root}/analyze/sections`).send({ sections })).body.audioAnalysis.sections[0].label).toBe('Intro');
    const master = await cachedMasterAnalysis('track-a', join(fixture.root, 'original.wav'));
    expect(master).toMatchObject({ bpm: 110, waveformPeaks: first.body.waveformPeaks });
    expect((await request(app).post(reference).send({ trackId: 'track-a' })).body.summary).toContain('Manual tempo: 110 BPM');
    expect(analyzeAudioFileWithPcm).toHaveBeenCalledTimes(1);

    writeTone('original.wav', 523.251);
    expect((await request(app).get(`${root}/intel`)).body).toEqual(null);
    expect(await cachedMasterAnalysis('track-a', join(fixture.root, 'original.wav'))).toBeNull();
    const refreshed = await request(app).post(reference).send({ trackId: 'track-a' });
    expect(refreshed.body.summary).toMatch(/pitch classes C; .* C5/);
    writeTone('active.flac');
    fixture.track.mockResolvedValue({ audioFilename: 'active.flac', renders: [{ id: 'old', source: 'youtube', audioFilename: 'original.wav' }] });
    expect((await request(app).get(`${root}/intel`)).body).toEqual(null);
    expect((await request(app).get(`${root}/intel?renderId=old`)).body.audioFilename).toBe('original.wav');
  });

  it.for(['wav', 'mp3', 'flac', 'm4a', 'ogg'])('analyzes the selected %s take from the library', async (extension, { skip }) => {
    if (!ffmpeg) skip();
    const audioFilename = `harmony.${extension}`;
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.12*(sin(2*PI*261.626*t)+sin(2*PI*329.628*t)+sin(2*PI*391.995*t)):d=2', join(fixture.root, audioFilename)]);
    fixture.track.mockResolvedValue({ audioFilename: 'other.wav', renders: [{ id: 'take', audioFilename }] });
    const res = await request(app).post(reference).send({ trackId: 'track-a', renderId: 'take' });
    expect(res.status).toBe(200);
    expect(res.body.audioFilename).toBe(audioFilename);
    expect(res.body.summary).toMatch(/Estimated key: C major.*\nEarly chord estimates: 0.0s C/);
  });

  it('refuses silent or disguised audio, unknown takes, path traversal and symlinks', async ({ skip }) => {
    if (!ffmpeg) skip();
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc', '-t', '1', join(fixture.root, 'silence.wav')]);
    await symlink(join(fixture.root, 'silence.wav'), join(fixture.root, 'linked.wav'));
    await writeFile(join(fixture.root, 'fake.mp3'), 'invalid audio');
    for (const [audioFilename, status] of [['silence.wav', 422], ['fake.mp3', 422], ['../escape.mp3', 404], ['linked.wav', 404]]) {
      fixture.track.mockResolvedValue({ audioFilename });
      expect((await request(app).post(reference).send({ trackId: 'track-a' })).status).toBe(status);
    }
    expect((await request(app).post(reference).send({ trackId: 'track-a', renderId: 'unknown' })).status).toBe(404);
    expect((await request(app).post(`${root}/analyze`).send({ path: 'other.wav' })).status).toBe(400);
  });
});
