import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { pcmToWavBuffer } from '../../lib/chiptuneRender.js';

const ROOT = () => lazyTempDataRoot('portos-film-voice-lines-');
const isolated = { dataRoot: ROOT };
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
// The film's linked Catalog cast; the database stays out of this suite.
const linked = vi.hoisted(() => []);
vi.mock('../../services/catalog/catalogDB.js', async importOriginal => ({
  ...await importOriginal(), listIngredientsForRef: async () => linked, listRefsForIngredient: async () => [], listMediaForIngredients: async () => new Map(),
}));
vi.mock('../../services/videoGen/history.js', async importOriginal => ({ ...await importOriginal(), loadHistory: async () => [] }));
// The stubbed voice renderer: every line speaks for exactly one second.
const synthesize = vi.fn(async () => ({ wav: pcmToWavBuffer(new Float32Array(24000), { sampleRate: 24000 }) }));
vi.mock('../../services/voice/tts.js', async importOriginal => ({
  ...await importOriginal(),
  synthesize: (...args) => synthesize(...args),
  listVoices: async engine => ({ voices: engine === 'piper' ? [{ voice: 'alpha' }, { voice: 'beta' }, { voice: 'gamma', downloaded: false }] : [] }),
}));
// FFmpeg stand-in: records each mix and writes a silent stereo WAV of the requested sample count.
const mixes = [];
vi.mock('../../lib/ffmpeg.js', async importOriginal => ({
  ...await importOriginal(),
  findFfmpeg: async () => 'ffmpeg',
  runFfmpegProcess: async ({ args }) => {
    mixes.push(args);
    const samples = Number(args.join(' ').match(/end_sample=(\d+)/)[1]);
    await writeFile(args.at(-1), pcmToWavBuffer([new Float32Array(samples), new Float32Array(samples)], { sampleRate: 48000 }));
    return { ok: true };
  },
}));

const { default: router } = await import('../writersRoom.js');
const { getProject } = await import('../../services/videoTimeline/local.js');
const { wavDurationMs } = await import('../../lib/wavAudioFile.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
afterAll(cleanupTempDataRoots);

const script = last => 'INT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nADA\nHello there.\n\nBEN (V.O.)\n(quietly)\nHi.\n\n'
  + `EXT. FIELD\n[[SHOT b 3s]]\n[[TAKE b.png]]\nADA (CONT'D)\n${last}`;

it('speaks each speaker with their saved voice as one Dialogue stem on the Film clock', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const active = async () => {
    const data = (await request(app).get(base)).body;
    return data.drafts.find(draft => draft.id === data.activeDraftVersionId);
  };
  await request(app).put(`${base}/draft`).send({ body: script('Goodbye.') });
  let draft = await active();
  const render = () => request(app).post(`${base}/versions/${draft.id}/soundtrack/voice-lines`)
    .send({ contentHash: draft.contentHash, baseRevision: draft.soundtrack?.revision ?? null });
  const voices = async (map) => {
    const saved = await request(app).put(`${base}/versions/${draft.id}/soundtrack`)
      .send({ tracks: draft.soundtrack?.tracks ?? [], voices: map, baseRevision: draft.soundtrack?.revision ?? null });
    expect(saved.status).toBe(200);
    draft = await active();
  };

  // Unvoiced and uninstalled speakers are named, nothing is synthesized and nothing is bound.
  const unvoiced = await render();
  expect(unvoiced.status).toBe(422);
  expect(unvoiced.body).toMatchObject({ code: 'FILM_VOICE_MISSING', context: { speakers: ['ADA', 'BEN'] } });
  expect(await active()).not.toHaveProperty('soundtrack');
  await voices({ ADA: 'piper:gamma', BEN: 'piper:beta' });
  const uninstalled = await render();
  expect(uninstalled.body).toMatchObject({ code: 'FILM_VOICE_UNAVAILABLE', context: { speakers: ['ADA'] } });
  expect(uninstalled.body.error).toContain('Settings → Voice');
  expect((await active()).soundtrack.tracks).toEqual([]);
  expect(synthesize).not.toHaveBeenCalled();

  await voices({ ADA: 'piper:alpha', BEN: 'piper:beta' });
  const first = await render();
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(synthesize.mock.calls.map(([text, { voice }]) => [voice, text])).toEqual([['alpha', 'Hello there.'], ['beta', 'Hi.'], ['alpha', 'Goodbye.']]);
  // Lines start at their shot, stacked after earlier lines; the second runs past shot a, which keeps its length.
  expect(first.body.overruns).toEqual([{ sceneId: 'a', overSec: 0.3 }]);
  expect(mixes.at(-1).join(' ')).toMatch(/adelay=0:all=1.*adelay=1250:all=1.*adelay=2000:all=1/);
  const stem = await readFile(join(ROOT(), 'music', first.body.filename));
  expect(wavDurationMs(stem)).toBe(5000);
  draft = await active();
  expect(draft.soundtrack).toEqual(first.body.soundtrack);
  expect(draft.soundtrack.tracks).toEqual([{ role: 'dialogue', filename: first.body.filename, label: 'Voice lines', origin: 'generated', durationSec: 5, offsetSec: 0, gain: 1, muted: false,
    source: expect.stringMatching(/^[a-f0-9]+$/), lines: [
      { shotId: 'a', speaker: 'ADA', text: 'Hello there.', startSec: 0, durationSec: 1 },
      { shotId: 'a', speaker: 'BEN', text: 'Hi.', startSec: 1.25, durationSec: 1 },
      { shotId: 'b', speaker: 'ADA', text: 'Goodbye.', startSec: 2, durationSec: 1 },
    ] }]);
  expect(draft.soundtrack.voices).toEqual({ ADA: 'piper:alpha', BEN: 'piper:beta' });

  // Prepare cut carries the bound stem.
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await Promise.all(['a.png', 'b.png'].map(name => writeFile(join(ROOT(), 'images', name), 'fixture')));
  const cut = await request(app).post(`${base}/film-chapter-cut`)
    .send({ target: 'film', draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: draft.soundtrack.revision });
  expect(cut.status, JSON.stringify(cut.body)).toBe(201);
  expect((await getProject(cut.body.id)).audio.tracks).toMatchObject([{ assetKind: 'music', assetFile: first.body.filename, startSec: 0, durationSec: 5 }]);

  // A changed line replaces the stem; unchanged lines come from the voice cache.
  await request(app).put(`${base}/draft`).send({ body: script('Farewell.'), baseDraft: { id: draft.id, contentHash: draft.contentHash } });
  draft = await active();
  const second = await render();
  expect(second.status).toBe(200);
  expect(synthesize).toHaveBeenCalledTimes(4);
  expect(synthesize.mock.calls.at(-1)[0]).toBe('Farewell.');
  expect(second.body.filename).not.toBe(first.body.filename);
  expect(second.body.soundtrack.tracks).toEqual([expect.objectContaining({ role: 'dialogue', filename: second.body.filename })]);

  // A stale script is refused, and New version carries the speaker voices.
  expect((await render()).body.code).toBe('FILM_VOICE_LINES_STALE');
  await request(app).post(`${base}/versions`).send({});
  expect((await active()).soundtrack.voices).toEqual({ ADA: 'piper:alpha', BEN: 'piper:beta' });
});

it('keeps a recorded dialogue take beside the rendered one, and speaks a single line into the library without binding it (#25167)', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example takes', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: script('Goodbye.') })).body;
  const draft = saved.drafts.find(entry => entry.id === saved.activeDraftVersionId);
  const url = `${base}/versions/${draft.id}/soundtrack`;
  await mkdir(join(ROOT(), 'music'), { recursive: true });
  await writeFile(join(ROOT(), 'music', 'scratch.wav'), pcmToWavBuffer(new Float32Array(24000), { sampleRate: 24000 }));
  const scratch = { filename: 'scratch.wav', label: 'Scratch', origin: 'microphone', durationSec: 1 };
  const bound = (await request(app).put(url).send({ tracks: [{ role: 'dialogue', ...scratch, gain: 0.7 }],
    voices: { ADA: 'piper:alpha', BEN: 'piper:beta' }, baseRevision: null })).body;
  const render = (baseRevision) => request(app).post(`${url}/voice-lines`).send({ contentHash: draft.contentHash, baseRevision });
  const first = await render(bound.revision);
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body.soundtrack.tracks).toEqual([expect.objectContaining({ role: 'dialogue', filename: first.body.filename, gain: 0.7, takes: [scratch] })]);
  // Rendering again replaces the render and keeps the recording.
  const second = await render(first.body.soundtrack.revision);
  expect(second.body.soundtrack.tracks[0].takes).toEqual([scratch]);

  const read = await request(app).post(`${base}/film/voice-read`).send({ text: 'Try this line.', voice: 'piper:alpha' });
  expect(read.status, JSON.stringify(read.body)).toBe(201);
  expect(read.body).toEqual({ filename: expect.stringMatching(/^film-read-.*\.wav$/), label: 'Try this line.', origin: 'generated', durationSec: 1,
    generation: { provider: 'Local voice', model: 'piper:alpha', input: 'Try this line.' } });
  expect(wavDurationMs(await readFile(join(ROOT(), 'music', read.body.filename)))).toBe(1000);
  expect((await request(app).get(base)).body.drafts[0].soundtrack).toEqual(second.body.soundtrack);
  synthesize.mockRejectedValueOnce(new Error('Voice engine stopped'));
  const failed = await request(app).post(`${base}/film/voice-read`).send({ text: 'Another line.', voice: 'piper:alpha' });
  expect(failed.status).toBe(422);
  expect((await request(app).post(`${base}/film/voice-read`).send({ text: 'Hi.', voice: '../escape' })).status).toBe(400);
});

it('speaks one line again as a new read that later renders keep, leaving other films alone (#28659)', async () => {
  const film = async (title) => {
    const work = (await request(app).post('/api/writers-room/works').send({ title, kind: 'screenplay' })).body;
    const base = `/api/writers-room/works/${work.id}`;
    const saved = (await request(app).put(`${base}/draft`).send({ body: script('Only once.') })).body;
    const draft = saved.drafts.find(entry => entry.id === saved.activeDraftVersionId);
    const url = `${base}/versions/${draft.id}/soundtrack`;
    const bound = (await request(app).put(url).send({ tracks: [], voices: { ADA: 'piper:alpha', BEN: 'piper:beta' }, baseRevision: null })).body;
    let revision = bound.revision;
    const render = async (extra = {}) => {
      const response = await request(app).post(`${url}/voice-lines`).send({ contentHash: draft.contentHash, baseRevision: revision, ...extra });
      revision = response.body.soundtrack?.revision ?? revision;
      return response;
    };
    return { base, render };
  };
  const first = await film('Redo');
  const other = await film('Neighbour');
  const original = (await first.render()).body;
  const neighbour = (await other.render()).body;
  synthesize.mockClear();

  // A silent read of another length, so the new stem is told apart by what it holds.
  synthesize.mockResolvedValueOnce({ wav: pcmToWavBuffer(new Float32Array(12000), { sampleRate: 24000 }) });
  const again = await first.render({ respeak: 2 });
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(synthesize.mock.calls.map(([text]) => text)).toEqual(['Only once.']);
  expect(again.body.filename).not.toBe(original.filename);
  expect(again.body.soundtrack.tracks[0].lines.map(line => [line.take, line.durationSec])).toEqual([[undefined, 1], [undefined, 1], [1, 0.5]]);

  expect((await first.render()).body.filename).toBe(again.body.filename);
  expect((await other.render()).body.filename).toBe(neighbour.filename);
  // The other film's redo does not take over the read this one chose.
  const second = (await other.render({ respeak: 2 })).body;
  expect(second.soundtrack.tracks[0].lines[2].take).toBe(2);
  expect(synthesize).toHaveBeenCalledTimes(2);

  // A single read is redone the same way.
  const read = payload => request(app).post(`${first.base}/film/voice-read`).send({ text: 'Only once.', voice: 'piper:alpha', ...payload });
  const plain = (await read()).body;
  const redone = await read({ again: true });
  expect(redone.status, JSON.stringify(redone.body)).toBe(201);
  expect(redone.body.filename).not.toBe(plain.filename);
  expect(synthesize).toHaveBeenCalledTimes(3);
});

it('renders with the linked cast voices and no choice in the film (#28662)', async () => {
  const member = (id, name, payload) => ({ ingredient: { id, type: 'character', name, payload } });
  linked.push(member('cat-a', 'Ada', { voiceId: 'piper:alpha' }), member('cat-b', 'Benjamin', { aliases: ['Ben'], voiceId: 'piper:beta' }));
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Cast voices', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: script('From the cast.') })).body;
  const draft = saved.drafts.find(entry => entry.id === saved.activeDraftVersionId);
  const response = await request(app).post(`${base}/versions/${draft.id}/soundtrack/voice-lines`).send({ contentHash: draft.contentHash, baseRevision: null });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.soundtrack.tracks[0].lines.map(line => line.speaker)).toEqual(['ADA', 'BEN', 'ADA']);
  expect(response.body.soundtrack).not.toHaveProperty('voices');
  linked.length = 0;
});

it('refuses voices that are not catalog voice ids', async () => {
  const response = await request(app).put('/api/writers-room/works/wr-work-x/versions/wr-draft-x/soundtrack')
    .send({ tracks: [], voices: { ADA: '../escape' }, baseRevision: null });
  expect(response.status).toBe(400);
});

it('keeps directed takes separate, records exact inputs and rejects ambiguous or unconfirmed reads', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Direction', kind: 'screenplay' })).body;
  const read = payload => request(app).post(`/api/writers-room/works/${work.id}/film/voice-read`).send(payload);
  const line = { text: 'Wait.', engine: 'auk', instructions: 'Low alto', direction: 'Softly', seed: 0 };
  const wav = pcmToWavBuffer(new Float32Array(24000).fill(0.2), { sampleRate: 24000 });
  synthesize.mockResolvedValueOnce({ wav }).mockResolvedValueOnce({ wav });
  const a = await read(line);
  expect(a.status, JSON.stringify(a.body)).toBe(201);
  expect(synthesize).toHaveBeenLastCalledWith('Wait.', { engine: 'auk', instructions: 'Low alto\nSoftly', seed: 0, rate: 1, signal: expect.any(AbortSignal) });
  expect(a.body.generation.input).toBe('Low alto\nSoftly\nSeed 0\nWait.');
  const b = await read({ ...line, direction: 'Laughing' });
  expect(b.status).toBe(201);
  expect(b.body.filename).not.toBe(a.body.filename);
  expect(wavDurationMs(await readFile(join(ROOT(), 'music', a.body.filename)))).toBe(1000);
  expect((await read({ ...line, voice: 'piper:alpha' })).status).toBe(400);
  expect((await read({ ...line, engine: 'zonos-small', referenceId: 'sample' })).status).toBe(400);
  expect((await read({ ...line, engine: 'zonos-small', referenceId: '../sample', rightsConfirmed: true })).status).toBe(400);
});
