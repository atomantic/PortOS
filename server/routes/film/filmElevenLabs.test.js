// A direct ElevenLabs account through the Film routes, with a fake provider: nothing here spends credits.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const KEY = 'example-elevenlabs-key';
const mocks = vi.hoisted(() => ({ settings: {}, save: vi.fn(), findFfmpeg: vi.fn() }));
vi.mock('../../services/settings.js', async (original) => ({ ...await original(), getSettings: async () => mocks.settings }));
vi.mock('../../services/pipeline/generatedAudioImport.js', () => ({ importGeneratedAudio: mocks.save }));
// CI machines may have no FFmpeg, so the discovery result is faked for every test.
vi.mock('../../lib/ffmpeg.js', async (original) => ({ ...await original(), findFfmpeg: mocks.findFfmpeg }));

const { default: router } = await import('../writersRoom.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
const base = '/api/writers-room/works/example/film/elevenlabs';
const line = { text: 'Bring her about — slowly.', voiceId: 'voice-1', modelId: 'multi' };

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const models = [
  { model_id: 'multi', name: 'Multilingual', can_do_text_to_speech: true, maximum_text_length_per_request: 40, model_rates: { character_cost_multiplier: 0.5 } },
  { model_id: 'new', name: 'New', can_do_text_to_speech: true },
  { model_id: 'convert', name: 'Voice changer', can_do_text_to_speech: false },
];
let provider;
const spoken = () => provider.mock.calls.filter(([url]) => String(url).includes('/v1/text-to-speech/'));

beforeEach(() => {
  vi.stubEnv('ELEVENLABS_API_KEY', '');
  mocks.settings = { elevenlabs: { apiKey: KEY } };
  mocks.save.mockReset().mockResolvedValue({ trackId: 'track-1', filename: 'read.mp3', mediaSec: 1.75 });
  mocks.findFfmpeg.mockReset().mockResolvedValue('/fake/ffmpeg');
  provider = vi.fn(async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/v1/models') return json(models);
    if (pathname === '/v2/voices') {
      return searchParams.get('next_page_token')
        ? json({ voices: [{ voice_id: 'voice-2', name: 'Second' }], has_more: false })
        : json({ voices: [{ voice_id: 'voice-1', name: 'First', category: 'premade' }], has_more: true, next_page_token: 'page 2' });
    }
    if (pathname === '/v1/user/subscription') return json({ tier: 'starter', character_count: 100, character_limit: 1000 });
    return new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200 });
  });
  // The test client reaches the app over loopback; only provider calls are faked.
  const loopback = globalThis.fetch;
  vi.stubGlobal('fetch', (url, init) => (String(url).startsWith('https://api.elevenlabs.io') ? provider(url, init) : loopback(url, init)));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Film ElevenLabs reads (#25167)', () => {
  it('reports a missing key without contacting the provider, and refuses to speak', async () => {
    mocks.settings = {};
    expect((await request(app).get(base)).body).toEqual({ connected: false, voices: [], models: [], credits: null });
    expect(await request(app).post(`${base}/read`).send(line)).toMatchObject({ status: 422, body: { code: 'ELEVENLABS_NOT_CONFIGURED' } });
    expect(provider).not.toHaveBeenCalled();
  });

  it('lists every page of voices and only speech models, leaves unknown rates unknown, and never returns the key', async () => {
    const account = await request(app).get(base);
    expect(account.body).toEqual({
      connected: true,
      voices: [{ id: 'voice-1', label: 'First', category: 'premade' }, { id: 'voice-2', label: 'Second', category: null }],
      models: [{ id: 'multi', label: 'Multilingual', maxText: 40, creditsPerCharacter: 0.5 }, { id: 'new', label: 'New', maxText: null, creditsPerCharacter: null }],
      credits: { tier: 'starter', remaining: 900 },
    });
    expect(spoken()).toHaveLength(0);
    expect(JSON.stringify(account.body)).not.toContain(KEY);
  });

  it('still lists voices when the key cannot read the plan', async () => {
    const answer = provider.getMockImplementation();
    provider.mockImplementation(async (url) => (String(url).includes('subscription') ? json({ detail: { message: 'Missing permission' } }, 401) : answer(url)));
    expect((await request(app).get(base)).body).toMatchObject({ connected: true, credits: null, voices: [{ id: 'voice-1' }, { id: 'voice-2' }] });
  });

  it('sends exactly the line once, refuses a second read while it runs, and returns a take with its provenance', async () => {
    const answer = provider.getMockImplementation();
    const held = Promise.withResolvers();
    const sending = Promise.withResolvers();
    provider.mockImplementation(async (url, init) => {
      if (String(url).includes('/v1/text-to-speech/')) { sending.resolve(); await held.promise; }
      return answer(url, init);
    });
    const first = request(app).post(`${base}/read`).send(line).then((result) => result);
    await sending.promise;
    expect(await request(app).post(`${base}/read`).send(line)).toMatchObject({ status: 409, body: { code: 'ELEVENLABS_BUSY' } });
    held.resolve();
    const read = await first;
    expect(read.status, JSON.stringify(read.body)).toBe(201);
    expect(read.body).toEqual({ filename: 'read.mp3', label: line.text, origin: 'generated', durationSec: 1.75,
      generation: { provider: 'ElevenLabs', model: 'multi · voice-1', input: line.text } });
    expect(spoken()).toHaveLength(1);
    const [url, init] = spoken()[0];
    expect(String(url)).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice-1?output_format=mp3_44100_128');
    expect(JSON.parse(init.body)).toEqual({ text: line.text, model_id: 'multi' });
    expect(JSON.stringify([read.body, mocks.save.mock.calls])).not.toContain(KEY);
  });

  it('refuses a line the model cannot take and an unavailable model before spending anything', async () => {
    expect((await request(app).post(`${base}/read`).send({ ...line, text: 'a'.repeat(41) })).body.error).toContain('up to 40 characters');
    expect((await request(app).post(`${base}/read`).send({ ...line, modelId: 'convert' })).body.code).toBe('ELEVENLABS_MODEL');
    expect((await request(app).post(`${base}/read`).send({ ...line, voiceId: '../history' })).status).toBe(400);
    expect(spoken()).toHaveLength(0);
  });

  it('refuses a read without FFmpeg before any text-to-speech request, then speaks once FFmpeg is present', async () => {
    mocks.findFfmpeg.mockResolvedValue(null);
    const refused = await request(app).post(`${base}/read`).send(line);
    expect(refused).toMatchObject({ status: 503, body: { code: 'FFMPEG_MISSING' } });
    expect(refused.body.error).toMatch(/no credits were used/);
    expect(refused.body.error).toMatch(/Settings → Software/);
    expect(spoken()).toHaveLength(0);
    expect(mocks.save).not.toHaveBeenCalled();
    mocks.findFfmpeg.mockResolvedValue('/fake/ffmpeg');
    expect((await request(app).post(`${base}/read`).send(line)).status).toBe(201);
    expect(spoken()).toHaveLength(1);
  });

  it.each([
    ['a lost connection', async () => { throw new TypeError('fetch failed'); }, 502, /history before trying again/],
    ['a refusal', async () => json({ detail: { status: 'quota_exceeded', message: 'You have 0 credits remaining.' } }, 401), 422, /You have 0 credits remaining/],
    ['a rate limit', async () => json({}, 429), 429, /limiting requests/],
  ])('never retries or saves after %s, and frees the next read', async (_name, respond, status, message) => {
    const answer = provider.getMockImplementation();
    provider.mockImplementation(async (url, init) => (String(url).includes('/v1/text-to-speech/') ? respond() : answer(url, init)));
    const failed = await request(app).post(`${base}/read`).send(line);
    expect(failed.status).toBe(status);
    expect(failed.body.error).toMatch(message);
    expect(spoken()).toHaveLength(1);
    expect(mocks.save).not.toHaveBeenCalled();
    provider.mockImplementation(answer);
    expect((await request(app).post(`${base}/read`).send(line)).status).toBe(201);
  });
});
