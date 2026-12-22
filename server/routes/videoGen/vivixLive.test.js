import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { isHostControlRoute } from '../../lib/hostControlRoutes.js';
import { closeLoopbackServer, startLoopbackServer } from '../../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), settings: { videoGen: { vivix: { apiKey: 'fixture-key' } } }, upload: vi.fn(), ready: vi.fn(), load: vi.fn(), ffmpeg: vi.fn(), saveFile: vi.fn(),
}));
vi.mock('../../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: mocks.fetch }));
vi.mock('../../services/settings.js', () => ({ getSettings: vi.fn(async () => mocks.settings) }));
vi.mock('../../lib/pathSafety.js', async (importOriginal) => ({
  ...await importOriginal(), resolveGalleryImage: vi.fn((name) => (name === 'portrait.png' ? '/gallery/portrait.png' : null)),
}));
vi.mock('../../services/videoGen/vivixApi.js', async (importOriginal) => ({ ...await importOriginal(), uploadVivixImage: mocks.upload }));
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({ ...await importOriginal(), findFfmpeg: vi.fn(async () => 'ffmpeg'), runFfmpegProcess: mocks.ffmpeg }));
vi.mock('../../services/videoUpload.js', () => ({ saveUploadedGalleryVideoFile: mocks.saveFile }));
vi.mock('../../services/optionalRuntimes/npmRuntime.js', () => ({ isOptionalNpmRuntimeReady: mocks.ready, loadOptionalNpmRuntime: mocks.load }));

const { default: vivixLive } = await import('./vivixLive.js');

const mount = '/api/video-gen/vivix-live';
const envelope = (data, code = 0, status = 200) => ({ ok: status < 300, status, json: async () => ({ code, message: code ? 'refused' : 'ok', data }) });
const created = (media) => ({
  session_id: 'sess_1', status: 'created', expires_at: '2026-12-22T12:00:00Z',
  control: { url: 'wss://control.example.test/s', client_secret: 'secret' },
  delivery: { media },
});
const trtc = { transport: 'trtc', trtc: { sdk_app_id: '1400000000', room_id: 'room', user_id: 'viewer', user_sig: 'sig', publisher_user_id: 'avatar' } };
const start = { imageFile: 'portrait.png', persona: 'A calm narrator.', voiceId: 'voice_1' };

let http;
let baseUrl;
const post = (path, body) => fetch(`${baseUrl}${mount}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(mount, vivixLive);
  app.use(errorMiddleware);
  http = await startLoopbackServer(app);
  baseUrl = `http://127.0.0.1:${http.address().port}`;
});
afterAll(async () => { if (http) await closeLoopbackServer(http); });
beforeEach(() => {
  for (const mock of [mocks.fetch, mocks.upload, mocks.ready, mocks.load]) mock.mockReset();
  mocks.upload.mockResolvedValue('https://files.example.test/portrait.png');
});

describe('Vivix live avatar routes', () => {
  it('needs host control for every key-spending call', () => {
    for (const path of ['player', 'sessions', 'sessions/sess_1/close', 'audio', 'recordings']) {
      expect(isHostControlRoute('POST', `${mount}/${path}`)).toBe(true);
    }
    expect(isHostControlRoute('GET', `${mount}/voices`)).toBe(true);
  });

  it('opens a capped TRTC session and hands the browser only that session', async () => {
    mocks.fetch.mockResolvedValueOnce(envelope(created(trtc)));
    const res = await post('sessions', { ...start, aspectRatio: '9:16' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      sessionId: 'sess_1', maxDurationSeconds: 300, aspectRatio: '9:16', resolution: '720p',
      control: { url: 'wss://control.example.test/s', clientSecret: 'secret' },
      trtc: { sdkAppId: 1400000000, roomId: 'room', userId: 'viewer', userSig: 'sig', publisherUserId: 'avatar' },
    });
    expect(JSON.stringify(body)).not.toContain('fixture-key');
    const [url, init] = mocks.fetch.mock.calls[0];
    expect(url).toBe('https://api.vivix.ai/v1/realtime-avatar/sessions');
    expect(init.headers.Authorization).toBe('Bearer fixture-key');
    expect(JSON.parse(init.body)).toMatchObject({
      model: 'vivix-a1-stream', output: { aspect_ratio: '9:16', resolution: '720p' }, max_duration_seconds: 300,
      avatars: [{ persona: 'A calm narrator.', visual: { source_images: [{ url: 'https://files.example.test/portrait.png' }] } }],
      pipeline_config: { tts_config: { tts_voice_id: 'voice_1' } }, auto_close: { disconnected_timeout_seconds: 60 },
    });
  });

  it('closes a session it cannot show instead of leaving it billing', async () => {
    mocks.fetch.mockResolvedValueOnce(envelope(created({ transport: 'agora', agora: {} })));
    mocks.fetch.mockResolvedValueOnce(envelope({ status: 'closing' }));
    const res = await post('sessions', start);
    expect(res.status).toBe(502);
    expect(mocks.fetch.mock.calls[1][0]).toBe('https://api.vivix.ai/v1/realtime-avatar/sessions/sess_1/close');
  });

  it('refuses a session past the length cap or without a gallery portrait, before calling Vivix', async () => {
    expect((await post('sessions', { ...start, maxDurationSeconds: 5000 })).status).toBe(400);
    expect((await post('sessions', { ...start, imageFile: 'missing.png' })).status).toBe(400);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('closes a session by id and names a Vivix refusal', async () => {
    mocks.fetch.mockResolvedValueOnce(envelope({ status: 'closed' }));
    await expect((await post('sessions/sess_1/close', {})).json()).resolves.toEqual({ sessionId: 'sess_1', status: 'closed' });
    mocks.fetch.mockResolvedValueOnce(envelope(null, 10010, 403));
    const refused = await post('sessions', start);
    expect(refused.status).toBe(502);
    expect((await refused.json()).error).toMatch(/code 10010/);
  });

  it('lists voices', async () => {
    mocks.fetch.mockResolvedValueOnce(envelope({ voices: [{ voice_id: 'v1', name: 'Warm', language: 'en' }, { name: 'no id' }] }));
    await expect((await fetch(`${baseUrl}${mount}/voices`)).json()).resolves.toEqual({ voices: [{ id: 'v1', name: 'Warm', language: 'en' }] });
  });

  it('converts a recorded take and publishes the MP4 from disk with its session details', async () => {
    mocks.ffmpeg.mockResolvedValueOnce({ ok: true });
    mocks.saveFile.mockResolvedValueOnce({ id: 'upload-1', filename: 'upload-1.mp4' });
    const form = new FormData();
    form.append('sessionId', 'sess_1');
    form.append('persona', 'A calm narrator.');
    form.append('script', 'Hello there.');
    form.append('file', new Blob([Buffer.from('fixture-webm')], { type: 'video/webm' }), 'take.webm');
    const res = await fetch(`${baseUrl}${mount}/recordings`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const [args] = mocks.ffmpeg.mock.calls[0];
    expect(args.args).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-c:a', 'aac']));
    const [path, title, options] = mocks.saveFile.mock.calls[0];
    expect(path).toBe(args.args.at(-1));
    expect(title).toBe('Vivix live avatar');
    expect(options).toEqual({
      generationPrompt: 'Persona: A calm narrator.\nScript: Hello there.',
      generation: { modelId: 'vivix:vivix-a1-stream', vivixSessionId: 'sess_1' },
    });
  });

  it('serves the player only after the explicit setup call installed it', async () => {
    mocks.ready.mockResolvedValueOnce(false);
    expect((await fetch(`${baseUrl}${mount}/player.js`)).status).toBe(409);
    expect(mocks.load).not.toHaveBeenCalled();
    mocks.load.mockResolvedValueOnce({ playerScript: new URL(import.meta.url).pathname });
    expect((await post('player', {})).status).toBe(200);
    expect(mocks.load).toHaveBeenCalledWith('vivix-live');
  });
});
