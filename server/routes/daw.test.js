/**
 * DAW routes, with real ffmpeg for every case that reads or writes audio.
 *
 * Cost (#25667, #26236): most of this file's time is the Synth renderer, not
 * ffmpeg or a fixture. Each demo case bounces only the first 8 s of its song,
 * which still proves the score is accepted and rendered at the expected
 * length. Only "Kanal (Fable)", the cheapest demo, is bounced at full length
 * to check the whole-score duration. Later bars of the other demos are not
 * bounced here; songSynthScore.test.js covers their sound and ending.
 */
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request, startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { JSON_BODY_LIMIT } from '../lib/uploadLimits.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { findFfmpeg, findFfprobe } from '../lib/ffmpeg/discovery.js';
import { runFfmpegProcess } from '../lib/ffmpeg/process.js';
import { LOCAL_MUSIC_SCHEMA_VERSIONS } from '../lib/schemaVersions/music.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-api-' });
vi.mock('../lib/fileUtils.js', async (original) => makeProxy(await original()));
vi.mock('../services/instances.js', async (original) => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async (original) => mockNoPeerSync(await original()));

const jobs = new Map();
const enqueueJob = vi.fn(async (job) => {
  const jobId = randomUUID();
  jobs.set(jobId, job);
  return { jobId };
});
const cancelJob = vi.fn(async () => ({ ok: true, status: 'canceled' }));
vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob, cancelJob, getJob: (id) => jobs.get(id),
  attachSseClient: (id, res, { kind }) => {
    if (jobs.get(id)?.kind !== kind) return false;
    res.set('Content-Type', 'text/event-stream').end('data: {"type":"queued"}\n\n');
    return true;
  },
}));

const { PATHS } = await import('../lib/fileUtils.js');
const { createTrack, getTrack, buildRenderAppend, mutateTrackRenders } = await import('../services/tracks/index.js');
const { recordEvents } = await import('../services/sharing/recordEvents.js');
const { default: routes } = await import('./daw.js');
const app = express();
// The production body limit: a compiled song can be several hundred KiB.
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use('/api/daw', routes);
app.use(errorMiddleware);
afterAll(cleanup);

const api = (method, path, body) => request(app)[method](`/api/daw${path}`).send(body);
const create = async (body) => {
  const result = await api('post', '/sessions', body);
  expect(result.status).toBe(201);
  return result.body;
};

it('creates, lists, reads, serializes patches and soft-deletes sessions', async () => {
  const { id } = await create({ title: 'API example' });
  const base = `/sessions/${id}`;
  const patches = await Promise.all([
    api('patch', base, { bpm: 132 }),
    api('patch', base, { title: 'API edit' }),
  ]);
  expect(patches.map((result) => result.status)).toEqual([200, 200]);
  expect((await api('get', base)).body).toMatchObject({ id, title: 'API edit', bpm: 132, bars: 8 });
  const list = (await api('get', '/sessions')).body;
  expect(list.find((session) => session.id === id)).toMatchObject({ title: 'API edit', laneCount: 0 });
  expect(list.find((session) => session.id === id)).not.toHaveProperty('lanes');
  expect((await api('patch', base, { bpm: 500 })).status).toBe(400);
  expect((await api('get', '/sessions?unknown=1')).status).toBe(400);
  expect((await api('delete', base)).status).toBe(200);
  expect((await api('get', base)).status).toBe(404);
  expect((await api('patch', base, { title: 'Revive' })).status).toBe(404);
});

it('announces each saved change once, and nothing for a read or a refused save', async () => {
  const announced = [];
  const listen = ({ recordKind, recordId }) => { if (recordKind === 'dawSession') announced.push(recordId); };
  for (const event of ['updated', 'invalidated', 'deleted']) recordEvents.on(event, listen);
  const { id } = await create({ title: 'Announced' });
  await api('patch', `/sessions/${id}`, { bpm: 100 });
  await api('get', '/sessions');
  await api('patch', `/sessions/${id}`, { bpm: 500 });
  await api('delete', `/sessions/${id}`);
  for (const event of ['updated', 'invalidated', 'deleted']) recordEvents.off(event, listen);
  expect(announced).toEqual([id, id, id]);
});

it('round trips SuperCollider source larger than the old lane-only limit', async () => {
  const source = '// ' + 'x'.repeat(128 * 1024) + '\nPbind(\\degree, 0)';
  const { id } = await create({ title: 'Rich arrangement', lanes: [{ id: 'sc', name: 'Texture', kind: 'supercollider', scSource: source }] });
  const loaded = await api('get', `/sessions/${id}`);
  expect(loaded.body.lanes[0].scSource).toBe(source);
});

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
it.skipIf(!ffmpeg || !ffprobe)('seeds from the active take and appends aligned stems without losing a concurrent import', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const audioFilename = 'fixture.wav';
  const tone = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', join(PATHS.music, audioFilename)],
  });
  expect(tone.ok).toBe(true);
  const track = await createTrack({ title: 'Example track', audioFilename });
  const { id } = await create({ title: 'New arrangement', trackId: track.id });
  const base = `/sessions/${id}`;
  const results = await Promise.all(['vocals', 'drums'].map((stemRole) => api('post', `${base}/import-track`, {
    trackId: track.id, stems: [{ audioFilename, stemRole }],
  })));
  expect(results.map((result) => result.status)).toEqual([200, 200]);
  const { lanes } = (await api('get', base)).body;
  expect(lanes).toHaveLength(3);
  expect(lanes.map(({ clips }) => clips[0])).toEqual(expect.arrayContaining(['vocals', 'drums'].map((stemRole) =>
    expect.objectContaining({ audioFilename, sourceTrackId: track.id, startSec: 0, durationSec: 1, stemRole }))));
  expect((await api('post', `${base}/import-track`, { trackId: track.id, stems: [{ audioFilename: '../fixture.wav', stemRole: 'lead' }] })).status).toBe(400);
  const direct = await create({ title: 'Direct audio', source: { libraryFilename: audioFilename } });
  expect(direct.lanes[0].clips[0]).toMatchObject({ audioFilename, durationSec: 1 });
  expect(direct.lanes[0].clips[0]).not.toHaveProperty('sourceTrackId');
  // The lane is named by the track that plays the file, not the raw file name.
  expect(direct.lanes[0].name).toBe('Example track');
  await copyFile(join(PATHS.music, audioFilename), join(PATHS.music, 'unnamed.wav'));
  const bare = await create({ title: 'Bare audio', source: { libraryFilename: 'unnamed.wav' } });
  expect(bare.lanes[0].name).toBe('Audio');
  const appended = await api('post', `${base}/import-track`, { libraryFilename: audioFilename });
  expect(appended.status).toBe(200);
  expect(appended.body.lanes).toHaveLength(4);
  expect(appended.body.revision).toBe(4);
  const before = (await api('get', '/sessions')).body.map((item) => item.id);
  expect((await api('post', '/sessions', { title: 'Missing', source: { libraryFilename: 'missing.wav' } })).status).toBe(404);
  expect((await api('post', `${base}/import-track`, { libraryFilename: '../fixture.wav' })).status).toBe(400);
  expect((await api('get', '/sessions')).body.map((item) => item.id)).toEqual(before);
});

it.skipIf(!ffmpeg || !ffprobe)('opens legacy code tracks as editable projects once, without changing the saved takes', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const audioFilename = 'legacy-code.wav';
  const tone = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=48000:duration=1', join(PATHS.music, audioFilename)] });
  expect(tone.ok).toBe(true);
  const candidates = await Promise.all(['walzer', 'supercollider', 'tonejs', 'strudel'].map(async language => {
    const track = await createTrack({ title: `Legacy ${language}` });
    const source = `// stored ${language} source`;
    await mutateTrackRenders(track.id, (current) => buildRenderAppend(current, {
      audioFilename, source: 'code-render', engine: language, durationSec: 1,
      codeProvenance: { source, language, settings: { tempoBpm: 99 } },
    }));
    return { language, track: await getTrack(track.id), source };
  }));
  const ids = candidates.map(({ track }) => track.id);
  const before = (await api('get', '/projects')).body;
  expect(before.library.filter(({ trackId }) => ids.includes(trackId))).toHaveLength(4);
  expect(before.sessions.some(({ trackId }) => ids.includes(trackId))).toBe(false);
  const jobCount = jobs.size;
  for (const { language, track, source } of candidates) {
    const results = await Promise.all(Array.from({ length: 3 }, () => api('post', '/projects/open-track', { trackId: track.id })));
    expect(results.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(new Set(results.map(({ body }) => body.id)).size).toBe(1);
    const project = results[0].body;
    const lane = project.lanes[0];
    if (language === 'walzer') {
      // PortOS Synth tracks open live (no baked audio clip) so the DAW compiles and expands every sub-track.
      expect(lane).toMatchObject({ kind: 'synth', synthSource: source, clips: [] });
    } else if (language === 'supercollider') {
      expect(lane).toMatchObject({ kind: 'supercollider', scSource: source });
      expect(lane.clips[0]).toMatchObject({ audioFilename, sourceTrackId: track.id, sourceRenderId: track.renders[0].id });
    } else {
      // Tone.js and Strudel preserve their source code alongside the rendered clip.
      expect(lane).toMatchObject({ kind: language, codeSource: source });
      expect(lane.clips[0]).toMatchObject({ audioFilename, sourceTrackId: track.id, sourceRenderId: track.renders[0].id });
    }
    await api('patch', `/sessions/${project.id}`, { title: 'Edited project', bpm: 111 });
    expect((await api('post', '/projects/open-track', { trackId: track.id })).body).toMatchObject({ id: project.id, title: 'Edited project', bpm: 111 });
    expect(await getTrack(track.id)).toEqual(track);
  }
  expect(jobs.size).toBe(jobCount);
  const after = (await api('get', '/projects')).body;
  expect(after.sessions.filter(({ trackId }) => ids.includes(trackId))).toHaveLength(4);
  expect(after.sessions.find(({ trackId }) => trackId === ids[0]).kinds).toEqual(['synth']);
  expect(after.library.some(({ trackId }) => ids.includes(trackId))).toBe(false);
  const first = after.sessions.find(({ trackId }) => trackId === ids[0]);
  await api('delete', `/sessions/${first.id}`);
  expect((await api('post', '/projects/open-track', { trackId: ids[0] })).body).toMatchObject({ id: first.id, revision: expect.any(Number) });
});

it.skipIf(!ffmpeg || !ffprobe)('upgrades legacy single-clip synth and tonejs track sessions on reopen', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const audioFilename = 'upgrade-code.wav';
  const tone = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=1', join(PATHS.music, audioFilename)],
  });
  expect(tone.ok).toBe(true);

  const synthTrack = await createTrack({ title: 'Legacy baked synth' });
  const synthSource = 'import { note, song } from "portos-synth"; export default song({ bpm: 118, bars: 8 }, { kick: note("c2"), lead: note("c4") });';
  await mutateTrackRenders(synthTrack.id, (current) => buildRenderAppend(current, {
    audioFilename, source: 'code-render', engine: 'synth', durationSec: 1,
    codeProvenance: { source: synthSource, language: 'synth', settings: { tempoBpm: 118 } },
  }));
  const loadedSynth = await getTrack(synthTrack.id);
  const initialSynth = await api('post', '/projects/open-track', { trackId: synthTrack.id });
  expect(initialSynth.status).toBe(200);
  // Simulate the legacy codex session shape where the single rendered WAV clip was attached to the synth lane.
  await api('patch', `/sessions/${initialSynth.body.id}`, {
    lanes: [{
      id: 'lane-legacy-synth', name: 'Legacy baked synth', kind: 'synth', synthSource,
      clips: [{ id: 'clip-1', label: 'Legacy baked synth', audioFilename, sourceTrackId: synthTrack.id, sourceRenderId: loadedSynth.renders[0].id, startSec: 0, durationSec: 1, outSec: 1 }],
    }],
  });

  const upgradedSynth = await api('post', '/projects/open-track', { trackId: synthTrack.id });
  expect(upgradedSynth.status).toBe(200);
  expect(upgradedSynth.body.id).toBe(initialSynth.body.id);
  expect(upgradedSynth.body.lanes[0]).toMatchObject({ kind: 'synth', synthSource, clips: [] });

  const toneTrack = await createTrack({ title: 'Legacy audio tonejs' });
  const toneSource = 'const synth = new Tone.Synth().toDestination(); synth.triggerAttackRelease("C4", "8n");';
  await mutateTrackRenders(toneTrack.id, (current) => buildRenderAppend(current, {
    audioFilename, source: 'code-render', engine: 'tonejs', durationSec: 1,
    codeProvenance: { source: toneSource, language: 'tonejs', settings: { tempoBpm: 120 } },
  }));
  const loadedTone = await getTrack(toneTrack.id);
  const initialTone = await api('post', '/projects/open-track', { trackId: toneTrack.id });
  expect(initialTone.status).toBe(200);
  // Simulate the legacy codex session shape where Tone.js was imported as plain kind: 'audio' with no codeSource.
  await api('patch', `/sessions/${initialTone.body.id}`, {
    lanes: [{
      id: 'lane-legacy-tone', name: 'Legacy audio tonejs', kind: 'audio',
      clips: [{ id: 'clip-2', label: 'Legacy audio tonejs', audioFilename, sourceTrackId: toneTrack.id, sourceRenderId: loadedTone.renders[0].id, startSec: 0, durationSec: 1, outSec: 1 }],
    }],
  });

  const upgradedTone = await api('post', '/projects/open-track', { trackId: toneTrack.id });
  expect(upgradedTone.status).toBe(200);
  expect(upgradedTone.body.id).toBe(initialTone.body.id);
  expect(upgradedTone.body.lanes[0]).toMatchObject({ kind: 'tonejs', codeSource: toneSource });
  expect(upgradedTone.body.lanes[0].clips).toHaveLength(1);
});

it('lists draft tracks with no audio in /projects and opens them directly as linked projects', async () => {
  const draft = await createTrack({ title: 'Empty Draft Idea', artist: 'Test Artist' });
  const listed = (await api('get', '/projects')).body;
  expect(listed.library).toContainEqual(expect.objectContaining({
    trackId: draft.id, title: 'Empty Draft Idea', artist: 'Test Artist',
  }));
  const opened = await api('post', '/projects/open-track', { trackId: draft.id });
  expect(opened.status).toBe(200);
  expect(opened.body).toMatchObject({ trackId: draft.id, title: 'Empty Draft Idea', lanes: [] });
});

it('gives a track a fresh project after its project is deleted', async () => {
  const track = await createTrack({ title: 'Deleted then reopened' });
  const open = () => api('post', '/projects/open-track', { trackId: track.id });
  const inLibrary = async () => (await api('get', '/projects')).body.library.some((item) => item.trackId === track.id);
  const first = (await open()).body;
  await api('patch', `/sessions/${first.id}`, { bpm: 97 });
  expect(await inLibrary()).toBe(false);
  expect((await api('delete', `/sessions/${first.id}`)).status).toBe(200);
  expect(await inLibrary()).toBe(true);

  const reopened = await Promise.all([open(), open()]);
  expect(reopened.map((result) => result.status)).toEqual([200, 200]);
  expect(reopened[1].body).toEqual(reopened[0].body);
  // Above the deleted row's revision (2), so a page still holding the old project cannot save over it.
  expect(reopened[0].body).toMatchObject({ id: first.id, trackId: track.id, bpm: 120, revision: 3 });
  expect(await inLibrary()).toBe(false);

  await api('patch', `/sessions/${first.id}`, { bpm: 101 });
  expect((await open()).body).toMatchObject({ bpm: 101, revision: 4 });
});

it.skipIf(!ffmpeg || !ffprobe)('offers a named take an existing project does not hold, without changing the project', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const names = ['pending-1.wav', 'pending-2.wav'];
  for (const name of names) {
    const tone = await runFfmpegProcess({
      bin: ffmpeg,
      args: ['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=1', join(PATHS.music, name)],
    });
    expect(tone.ok).toBe(true);
  }
  const track = await createTrack({ title: 'Harbor Lights' });
  const append = (audioFilename) => mutateTrackRenders(track.id, (current) => {
    const { renders } = buildRenderAppend(current, { audioFilename, durationSec: 1 });
    return { renders, patch: { audioFilename, durationSec: 1 } };
  });
  await append(names[0]);
  const open = (renderId) => api('post', '/projects/open-track', { trackId: track.id, ...(renderId && { renderId }) });
  const first = (await open()).body;
  const { renders } = await append(names[1]);
  const [held, added] = renders.map(({ id }) => id);

  const offered = await open(added);
  expect(offered.status).toBe(200);
  expect(offered.body).toEqual({ ...first, pendingTake: { trackId: track.id, renderId: added, title: 'Harbor Lights' } });
  expect((await open()).body).toEqual(first);
  expect((await open(held)).body).toEqual(first);

  // Once a lane plays the take there is nothing left to offer.
  await api('post', `/sessions/${first.id}/import-track`, { trackId: track.id, renderId: added });
  expect((await open(added)).body).not.toHaveProperty('pendingTake');
});

it.skipIf(!ffmpeg || !ffprobe)('places a generated take as the only clip of its own lane', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const audioFilename = 'generated.wav';
  const tone = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2', join(PATHS.music, audioFilename)],
  });
  expect(tone.ok).toBe(true);
  const track = await createTrack({ title: 'Generated lane', audioFilename });
  const lane = { id: 'lane-sc', name: 'Texture', kind: 'supercollider', scSource: 'Pbind(\\degree, 0)', clips: [] };
  const { id } = await create({ title: 'Generated', lanes: [lane, { id: 'lane-ai', name: 'Keys', kind: 'ai', clips: [] }] });
  const base = `/sessions/${id}`;

  const placed = await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-sc' });
  expect(placed.status).toBe(200);
  expect(placed.body.lanes).toHaveLength(2);
  expect(placed.body.lanes[0]).toMatchObject({
    id: 'lane-sc', kind: 'supercollider', scSource: lane.scSource,
    clips: [expect.objectContaining({ audioFilename, sourceTrackId: track.id, startSec: 0, durationSec: 2 })],
  });
  // A second take replaces the first rather than stacking clips.
  const again = await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-sc' });
  expect(again.body.lanes[0].clips).toHaveLength(1);
  expect(again.body.lanes[0].clips[0].id).not.toBe(placed.body.lanes[0].clips[0].id);

  expect((await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-missing' })).status).toBe(404);
  expect((await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-sc', stems: [{ audioFilename, stemRole: 'lead' }] })).status).toBe(400);
});

it('queues a frozen arrangement, opens its event stream and cancels only DAW jobs', async () => {
  const { id } = await create({ title: 'Bounce original' });
  const base = `/sessions/${id}`;
  expect((await api('post', `${base}/bounce`, { laneIds: ['missing'] })).status).toBe(400);
  const queued = await api('post', `${base}/bounce`, { range: { startSec: 1, endSec: 2 }, format: 'flac' });
  expect(queued.status).toBe(202);
  const { jobId } = queued.body;
  await api('patch', base, { title: 'Later revision' });
  expect(jobs.get(jobId)).toMatchObject({
    kind: 'daw-bounce',
    params: {
      arrangementVersion: LOCAL_MUSIC_SCHEMA_VERSIONS.dawSessions,
      arrangement: { title: 'Bounce original' },
      bounceOptions: { format: 'flac', scope: 'mix' },
    },
  });
  const events = await api('get', `/bounces/${jobId}/events`);
  expect(events.headers['content-type']).toMatch(/text\/event-stream/);
  expect(events.text).toContain('"type":"queued"');
  expect((await api('post', `/bounces/${jobId}/cancel`)).body).toEqual({ ok: true, status: 'canceled' });
  jobs.set('other', { kind: 'audio' });
  expect((await api('get', '/bounces/other/events')).status).toBe(404);
  expect((await api('post', '/bounces/other/cancel')).status).toBe(404);
  expect(cancelJob.mock.calls).toEqual([[jobId]]);
});

const { bounceDaw } = await import('../services/dawSessions/bounce.js');
const { renderLocalSongSynth } = await import('../lib/songSynth/songSynthLocalRenderer.js');
const { findFfmpegWithLimiterLatency } = await import('../lib/ffmpeg/discovery.js');
const { probeVideoDuration } = await import('../lib/ffmpeg/probe.js');
const { SONG_SYNTH_DEMOS } = await import('../lib/songSynth/songSynthDemo.js');
const { compileSongSynth } = await import('../lib/songSynth/songSynthLanguage.js');
const { validateStudioScore } = await import('../lib/songSynth/songSynthStudio.js');

// The score the page sends: the sandbox frame's compile result after a JSON round trip.
const browserScore = (source) => JSON.parse(JSON.stringify(compileSongSynth(source)));
const synthLane = (id, synthSource) => ({ id, name: `Synth ${id}`, kind: 'synth', clips: [], synthSource });
// Run a queued bounce as the media queue would, with the real Synth worker and FFmpeg.
const runQueued = (jobId) => bounceDaw({ jobId, ...jobs.get(jobId).params });
const limiterFfmpeg = await findFfmpegWithLimiterLatency();

describe.skipIf(!limiterFfmpeg)('bouncing Synth lanes from the score the browser compiled', () => {
  const bounceDemo = async (song, range) => {
    const { id } = await create({ title: 'Synth demo', lanes: [synthLane('demo', song)] });
    const queued = await api('post', `/sessions/${id}/bounce`, { format: 'wav', ...(range && { range }), synthScores: { demo: browserScore(song) } });
    expect(queued.status).toBe(202);
    return runQueued(queued.body.jobId);
  };

  it.each(SONG_SYNTH_DEMOS)('bounces the first 8 s of the "$title" demo', async ({ song }) => {
    const { seconds } = validateStudioScore(browserScore(song), song).score;
    expect(seconds).toBeGreaterThan(8);
    const result = await bounceDemo(song, { startSec: 0, endSec: 8 });
    expect(result.durationSec).toBeCloseTo(8, 3);
    expect(await probeVideoDuration(join(PATHS.music, result.audioFilename))).toBeCloseTo(8, 2);
  }, 60_000);

  it('bounces the "Kanal (Fable)" demo to a mix of its full length', async () => {
    const demo = SONG_SYNTH_DEMOS.find(({ id }) => id === 'kanal-fable');
    if (!demo) throw new Error('SONG_SYNTH_DEMOS has no "kanal-fable" entry');
    const { seconds } = validateStudioScore(browserScore(demo.song), demo.song).score;
    const result = await bounceDemo(demo.song);
    expect(result.durationSec).toBeCloseTo(seconds, 3);
    expect(await probeVideoDuration(join(PATHS.music, result.audioFilename))).toBeCloseTo(seconds, 2);
  }, 120_000);

  it('completes a bounce started while another Synth render runs', async () => {
    const song = 'import { note, song } from "portos-synth"; export default song({ bpm: 120, bars: 4 }, { lead: note("c4 e4 d4 g4") });';
    const { id } = await create({ title: 'Overlap', lanes: [synthLane('lead', song)] });
    const sketch = renderLocalSongSynth(song);
    const queued = await api('post', `/sessions/${id}/bounce`, { range: { startSec: 0, endSec: 4 }, synthScores: { lead: browserScore(song) } });
    expect(queued.status).toBe(202);
    const [rendered, bounced] = await Promise.all([sketch, runQueued(queued.body.jobId)]);
    expect(rendered.durationSeconds).toBe(8);
    expect(await probeVideoDuration(join(PATHS.music, bounced.audioFilename))).toBeCloseTo(4, 3);
  }, 60_000);

  it('applies per-track synthMix mute, solo, levels, and intensity during bounce', async () => {
    const song = 'import { note, song } from "portos-synth"; export default song({ bpm: 120, bars: 2 }, { kick: note("c2"), lead: note("c4 e4 g4 c5") });';
    const lane = {
      ...synthLane('multi', song),
      synthMix: { intensity: 0.75, levels: { kick: 0.6, lead: 1.2 }, muted: ['kick'], solo: ['lead'] },
    };
    const { id } = await create({ title: 'Multi-track mix', lanes: [lane] });
    const queued = await api('post', `/sessions/${id}/bounce`, { format: 'wav', synthScores: { multi: browserScore(song) } });
    expect(queued.status).toBe(202);
    const result = await runQueued(queued.body.jobId);
    expect(result.durationSec).toBeCloseTo(4, 2);
    expect(await probeVideoDuration(join(PATHS.music, result.audioFilename))).toBeCloseTo(4, 2);
  }, 60_000);
});

describe('bouncing Synth lanes no browser compiled', () => {
  // Sparse, so 96 seconds render quickly.
  const longSong = `import { note, chord, sine, song } from "portos-synth";
const lead = note("<c4 e4> ~ ~ ~").sound("sine").lpf(sine.range(400, 4000).slow(8)).gain(1 / 4);
const pad = chord("<Am7 F>").slow(8).sound("triangle").release(0.2);
export default song({ bpm: 120, bars: 48 }, { lead, 0.5: { pad } });`;
  const queueBounce = async (lanes, body = {}) => {
    const { id } = await create({ title: 'Headless', lanes });
    return api('post', `/sessions/${id}/bounce`, { format: 'wav', ...body });
  };

  it.skipIf(!limiterFfmpeg)('renders a lane over 90 seconds to the WAV the ordinary compiler\'s score gives', async () => {
    const lane = { ...synthLane('lead', longSong), synthMix: { levels: { pad: 0.5 } } };
    const wavs = [];
    for (const body of [{}, { synthScores: { lead: browserScore(longSong) } }]) {
      const queued = await queueBounce([lane], body);
      expect(queued.status).toBe(202);
      const result = await runQueued(queued.body.jobId);
      expect(result.durationSec).toBeCloseTo(96, 3);
      wavs.push(await readFile(join(PATHS.music, result.audioFilename)));
    }
    // Audible past the sketch limit: the last six seconds of 24-bit stereo.
    expect(wavs[0].subarray(-48_000 * 6 * 6).some((byte) => byte !== 0)).toBe(true);
    expect(wavs[0].equals(wavs[1])).toBe(true);
  }, 60_000);

  it('queues the ordinary compiler\'s score of a full arrangement, for the lanes that need one', async () => {
    const { song } = SONG_SYNTH_DEMOS.find(({ title }) => title === 'Relay Choir');
    const supplied = { ...browserScore(longSong), title: 'From the browser' };
    const queued = await queueBounce([
      synthLane('demo', song), synthLane('sent', longSong), { ...synthLane('quiet', 'not a song'), muted: true },
    ], { synthScores: { sent: supplied } });
    expect(queued.status).toBe(202);
    expect(jobs.get(queued.body.jobId).params.bounceOptions.synthScores).toEqual({ demo: browserScore(song), sent: supplied });
  });

  it.each([
    ['removed', ['lead', 'pad']],
    ['lead', ['lead']],
  ])('resolves a headless Synth track solo for %s before selecting lanes', async (solo, expected) => {
    const source = 'import { note, song } from "portos-synth"; export default song({ bpm: 120, bars: 1 }, { lead: note("c4") });';
    const queued = await queueBounce([
      { ...synthLane('lead', source), synthMix: { solo: [solo] } },
      synthLane('pad', source),
    ]);
    expect(queued.status).toBe(202);
    expect(Object.keys(jobs.get(queued.body.jobId).params.bounceOptions.synthScores)).toEqual(expected);
  });

  it.each([
    ['JavaScript the server would have to run', longSong.replace('chord("<Am7 F>")', '(() => chord("Am7"))()'), 'Line 3:'],
    ['a song over the session limit', longSong.replace('bars: 48', 'bars: 10801'), 'at most 21600 seconds'],
  ])('refuses %s, naming the lane', async (_kind, source, message) => {
    const before = jobs.size;
    const refused = await queueBounce([synthLane('lead', source)]);
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'DAW_SYNTH_SCORE_MISSING' });
    expect(refused.body.error).toContain('Synth lane "Synth lead"');
    expect(refused.body.error).toContain(message);
    expect(jobs.size).toBe(before);
  });
});

it.skipIf(!limiterFfmpeg)('records a bounce and carries its mix, stems and output track through a bundle', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const sourceName = `fictional-${randomUUID()}.wav`;
  expect((await runFfmpegProcess({ bin: limiterFfmpeg,
    args: ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', join(PATHS.music, sourceName)] })).ok).toBe(true);
  const session = await create({ title: 'Fictional bounce project', lanes: [{ id: 'tone', name: 'Tone', kind: 'audio', clips: [{
    id: 'clip', label: 'Tone', audioFilename: sourceName, startSec: 0, durationSec: 1, outSec: 1,
  }] }] });
  const queued = await api('post', `/sessions/${session.id}/bounce`, { format: 'wav', scope: 'stems', createTrackTitle: 'Fictional output' });
  expect(queued.status).toBe(202);
  const result = await runQueued(queued.body.jobId);
  const saved = (await api('get', `/sessions/${session.id}`)).body;
  expect(saved.revision).toBe(session.revision + 1);
  expect(saved.bounces).toEqual([expect.objectContaining({ id: queued.body.jobId, audioFilename: result.audioFilename,
    trackId: result.trackId, renderId: result.renderId, scope: 'stems', stems: [expect.objectContaining({ audioFilename: result.stems[0].audioFilename })] })]);
  expect((await api('patch', `/sessions/${session.id}`, { bounces: [] })).status).toBe(400);
  const server = await startLoopbackServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/daw`;
    const exported = await fetch(`${base}/sessions/${session.id}/bundle`);
    expect(exported.status).toBe(200);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()]), 'daw.zip');
    const imported = await fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    const restored = await imported.json();
    expect(imported.status, JSON.stringify(restored)).toBe(201);
    const [bounce] = restored.bounces;
    expect(bounce).toMatchObject({ id: queued.body.jobId, trackId: result.trackId, renderId: result.renderId, scope: 'stems' });
    expect(await probeVideoDuration(join(PATHS.music, bounce.audioFilename))).toBeCloseTo(1, 2);
    expect(await probeVideoDuration(join(PATHS.music, bounce.stems[0].audioFilename))).toBeCloseTo(1, 2);
  } finally { await closeLoopbackServer(server); }
}, 30000);

it('refuses a malformed, oversized or misplaced Synth score before queueing', async () => {
  const song = 'import { note, song } from "portos-synth"; export default song({ bpm: 120, bars: 1 }, { lead: note("c4") });';
  const { id } = await create({
    title: 'Refusals', lanes: [synthLane('lead', song), { id: 'vox', name: 'Vox', kind: 'audio', clips: [] }, { ...synthLane('quiet', song), muted: true }],
  });
  const bounce = (body) => api('post', `/sessions/${id}/bounce`, body);
  const before = jobs.size;

  // The server could compile this lane, but never replaces a score it was sent.
  const malformed = await bounce({ synthScores: { lead: { format: 'portos-song-synth', version: 1, bpm: 0 } } });
  expect(malformed.status).toBe(422);
  expect(malformed.body).toMatchObject({ code: 'DAW_SYNTH_SCORE_INVALID' });
  expect(malformed.body.error).toContain('no usable tempo');

  const tooLong = await bounce({ synthScores: { lead: { ...browserScore(song), bpm: 30, beats: 16, bars: 1400 } } });
  expect(tooLong.status).toBe(422);
  expect(tooLong.body.error).toContain('session limit of 6 hours');

  expect((await bounce({ synthScores: { lead: 'not a score' } })).status).toBe(400);
  expect((await bounce({ synthScores: { vox: browserScore(song), lead: browserScore(song) } })).status).toBe(400);
  // A muted lane renders nothing, so it needs no score.
  expect((await bounce({ synthScores: { lead: browserScore(song) } })).status).toBe(202);
  expect(jobs.size).toBe(before + 1);
});

it('no longer serves the retired Synth preview render', async () => {
  expect((await api('post', '/synth-render', { source: 'export default 1;' })).status).toBe(404);
});
