import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-suno-api-' });
vi.mock('../lib/fileUtils.js', async (original) => makeProxy(await original()));
vi.mock('../services/instances.js', async (original) => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async (original) => mockNoPeerSync(await original()));
vi.mock('../services/mediaJobQueue/index.js', () => ({ enqueueJob: vi.fn(), cancelJob: vi.fn(), getJob: vi.fn(), attachSseClient: vi.fn() }));

// Decoded audio per bounced file: { seconds, peak }. FFmpeg is not needed to judge length and silence here.
const decoded = new Map();
vi.mock('../lib/audioBeatDsp.js', async (original) => ({
  ...await original(),
  decodeAudioToPcm: vi.fn(async (path) => {
    const audio = decoded.get(path.split('/').at(-1));
    if (!audio) return null;
    const samples = new Float32Array(Math.round(audio.seconds * 100));
    samples[1] = audio.peak;
    return { samples, sampleRate: 100 };
  }),
}));
const submitSunoSong = vi.fn();
vi.mock('../services/sunoMcp/music.js', () => ({ submitSunoSong }));
const submitSunoIngredientDraft = vi.fn();
vi.mock('../services/sunoBrowser/ingredientUpload.js', () => ({ submitSunoIngredientDraft }));

const { PATHS } = await import('../lib/fileUtils.js');
const { createTrack } = await import('../services/tracks/index.js');
const { default: routes } = await import('./daw.js');
const app = express();
app.use(express.json());
app.use('/api/daw', routes);
app.use(errorMiddleware);
afterAll(cleanup);

const SONG_A = '22222222-2222-4222-8222-222222222222';
const SONG_B = '33333333-3333-4333-8333-333333333333';
const api = (method, path, body) => request(app)[method](`/api/daw${path}`).send(body);
const clip = (fields) => ({ id: `clip-${randomUUID()}`, label: 'Take', audioFilename: 'take.wav', startSec: 0, durationSec: 8, outSec: 8, ...fields });

async function bounced({ seconds = 8, peak = 0.5, ext = 'wav' } = {}) {
  const name = `daw-${randomUUID()}.${ext}`;
  await mkdir(PATHS.music, { recursive: true });
  await writeFile(join(PATHS.music, name), 'audio');
  decoded.set(name, { seconds, peak });
  return name;
}

async function session(fields = {}) {
  const result = await api('post', '/sessions', {
    title: 'Loop sketch', bpm: 96, key: 'A minor', timeSignature: [3, 4],
    lanes: [{ id: 'drums', name: 'Drums', kind: 'audio', clips: [clip()] }, { id: 'bass', name: 'Bass', kind: 'synth', synthSource: 'x' }],
    ...fields,
  });
  expect(result.status).toBe(201);
  return result.body;
}

const range = { startSec: 4, endSec: 12 };

beforeEach(() => {
  submitSunoSong.mockReset();
  submitSunoIngredientDraft.mockReset();
});

describe('POST /api/daw/sessions/:id/ingredients/prepare', () => {
  it('records an audible bounce of a 6-120 s loop on the session', async () => {
    const { id } = await session();
    const audioFilename = await bounced();
    const result = await api('post', `/sessions/${id}/ingredients/prepare`, { audioFilename, range, laneIds: ['drums'] });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ audioFilename, range, laneIds: ['drums'], target: 'suno', id: expect.stringMatching(/^ingredient-/) });
    expect((await api('get', `/sessions/${id}`)).body.ingredients).toEqual([result.body]);
  });

  it('refuses silence, a bounce outside the window, foreign files and missing lanes', async () => {
    const { id } = await session();
    const prepare = (body) => api('post', `/sessions/${id}/ingredients/prepare`, { range, laneIds: ['drums'], ...body });
    const silent = await prepare({ audioFilename: await bounced({ peak: 0.0001 }) });
    expect([silent.status, silent.body.code]).toEqual([422, 'DAW_INGREDIENT_SILENT']);
    const short = await prepare({ audioFilename: await bounced({ seconds: 3 }) });
    expect([short.status, short.body.code]).toEqual([422, 'DAW_INGREDIENT_LENGTH']);
    const audioFilename = await bounced();
    expect((await prepare({ audioFilename, range: { startSec: 0, endSec: 121 } })).status).toBe(400);
    expect((await prepare({ audioFilename: 'song.wav' })).status).toBe(400);
    expect((await prepare({ audioFilename, laneIds: ['missing'] })).status).toBe(400);
    expect((await prepare({ audioFilename: `daw-${randomUUID()}.wav` })).status).toBe(404);
    expect((await api('get', `/sessions/${id}`)).body.ingredients).toEqual([]);
  });
});

describe('POST /api/daw/sessions/:id/suno/submit', () => {
  async function withIngredient() {
    const created = await session();
    const audioFilename = await bounced();
    const ingredient = (await api('post', `/sessions/${created.id}/ingredients/prepare`, { audioFilename, range, laneIds: ['drums'] })).body;
    return { id: created.id, ingredient };
  }

  it('uploads the ingredient with the exact composed style and records the private drafts', async () => {
    const { id, ingredient } = await withIngredient();
    submitSunoIngredientDraft.mockResolvedValue([SONG_A, SONG_B]);
    const submissionId = randomUUID();
    const body = {
      mode: 'browser-upload', submissionId, ingredientId: ingredient.id, title: 'Loop sketch',
      stylePrompt: '  dusty boom bap  ', chipIds: ['lanes', 'tempo', 'key'], lyrics: '[verse]\nhello',
    };
    const result = await api('post', `/sessions/${id}/suno/submit`, body);
    expect(result.status).toBe(202);
    const style = 'dusty boom bap, 96 BPM, key of A minor, built from Drums';
    expect(result.body).toMatchObject({ style, songs: [{ id: SONG_A, songUrl: `https://suno.com/song/${SONG_A}` }, { id: SONG_B }] });
    expect(submitSunoIngredientDraft).toHaveBeenCalledWith({
      audioPath: join(PATHS.music, ingredient.audioFilename), style, lyrics: '[verse]\nhello', title: 'Loop sketch',
    });
    const [stored] = (await api('get', `/sessions/${id}`)).body.ingredients;
    expect(stored).toMatchObject({ style, submissionId, songIds: [SONG_A, SONG_B], externalSongId: SONG_A });

    const retry = await api('post', `/sessions/${id}/suno/submit`, body);
    expect(retry.body).toMatchObject({ reused: true, style, songs: [{ id: SONG_A }, { id: SONG_B }] });
    expect(submitSunoIngredientDraft).toHaveBeenCalledTimes(1);
  });

  it('refuses an over-limit style, a missing ingredient and an upload without one, sending nothing', async () => {
    const { id, ingredient } = await withIngredient();
    const base = { mode: 'browser-upload', submissionId: randomUUID(), ingredientId: ingredient.id, title: 'Loop sketch' };
    const long = await api('post', `/sessions/${id}/suno/submit`, { ...base, stylePrompt: 'x'.repeat(995), chipIds: ['tempo'] });
    expect([long.status, long.body.code]).toEqual([422, 'DAW_SUNO_PROMPT_TOO_LONG']);
    expect((await api('post', `/sessions/${id}/suno/submit`, { ...base, ingredientId: 'ingredient-missing', stylePrompt: 'lofi' })).status).toBe(404);
    expect((await api('post', `/sessions/${id}/suno/submit`, { ...base, ingredientId: undefined, stylePrompt: 'lofi' })).status).toBe(400);
    expect((await api('post', `/sessions/${id}/suno/submit`, { ...base, stylePrompt: '', chipIds: [] })).status).toBe(400);
    expect(submitSunoIngredientDraft).not.toHaveBeenCalled();
  });

  it('sends Suno MCP create, cover and extend requests with the retry key and no ingredient', async () => {
    const { id } = await session();
    submitSunoSong.mockResolvedValue({ songs: [{ id: SONG_A }] });
    const submissionId = randomUUID();
    const send = (body) => api('post', `/sessions/${id}/suno/submit`, { submissionId, stylePrompt: 'warm keys', chipIds: ['meter'], title: 'Bed', ...body });
    const shared = { submissionId, title: 'Bed' };
    expect((await send({ mode: 'mcp-create' })).status).toBe(202);
    expect(submitSunoSong).toHaveBeenLastCalledWith({ ...shared, operation: 'create', prompt: 'warm keys, 3/4 time', instrumental: true });
    expect((await send({ mode: 'mcp-create', lyrics: 'Line one' })).status).toBe(202);
    expect(submitSunoSong).toHaveBeenLastCalledWith({ ...shared, operation: 'create', prompt: 'warm keys, 3/4 time', lyrics: 'Line one' });
    expect((await send({ mode: 'mcp-cover', sourceSunoSongId: SONG_B, lyrics: '  ' })).status).toBe(202);
    expect(submitSunoSong).toHaveBeenLastCalledWith({ ...shared, operation: 'cover', id: SONG_B, style: 'warm keys, 3/4 time' });
    expect((await send({ mode: 'mcp-extend', sourceSunoSongId: SONG_B, continueAt: 30 })).status).toBe(202);
    expect(submitSunoSong).toHaveBeenLastCalledWith({ ...shared, operation: 'extend', id: SONG_B, style: 'warm keys, 3/4 time', continueAt: 30 });
    expect((await send({ mode: 'mcp-cover' })).status).toBe(400);
    expect((await send({ mode: 'mcp-create', ingredientId: 'ingredient-x' })).status).toBe(400);
    expect(submitSunoSong).toHaveBeenCalledTimes(4);
  });
});

it('lists the Suno songs the session clips were imported from', async () => {
  const track = await createTrack({ title: 'Imported song', audioFilename: 'suno-take.wav', renders: [{ audioFilename: 'suno-take.wav', sunoSongId: SONG_A }] });
  const plain = await createTrack({ title: 'Local take', audioFilename: 'local.wav' });
  const { id } = await session({
    lanes: [
      { id: 'suno', name: 'Suno lane', kind: 'audio', clips: [clip({ audioFilename: 'suno-take.wav', sourceTrackId: track.id }), clip({ audioFilename: 'suno-take.wav', sourceTrackId: track.id })] },
      { id: 'local', name: 'Local lane', kind: 'audio', clips: [clip({ audioFilename: 'local.wav', sourceTrackId: plain.id })] },
    ],
  });
  const result = await api('get', `/sessions/${id}/suno/sources`);
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ songs: [{ sunoSongId: SONG_A, laneId: 'suno', laneName: 'Suno lane', title: 'Imported song' }] });
});
