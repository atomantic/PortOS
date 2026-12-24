/** Dictation reaches the managed whisper-server through its private prefix, and nothing else does. */
import { statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot();
vi.mock('../../lib/paths.js', async (importOriginal) => makeProxy(await importOriginal()));
vi.mock('../../lib/processEnv.js', () => ({ whichFirst: vi.fn(async () => '/opt/example/whisper-server') }));
vi.mock('../../lib/childProcess.js', () => ({
  execFile: vi.fn((_bin, _args, _options, done) => done(null, '', '  --request-path PATH  Request path for all requests')),
  spawn: vi.fn((_bin, args) => {
    void serve(args);
    return { on: () => {}, kill: () => { void stop(); } };
  }),
}));
vi.mock('../../lib/voice/modelAssets.js', async (importOriginal) => ({
  ...(await importOriginal()),
  inspectVoiceAsset: () => ({ state: 'verified', reason: '' }),
  inspectVoiceAssetAsync: async () => ({ state: 'verified', reason: '' }),
}));

// A stand-in PM2 that "runs" whisper-server as an HTTP listener with the same prefix routing.
const running = { server: null, args: null };
const stop = () => new Promise((resolve) => {
  if (!running.server) return resolve();
  running.server.close(resolve);
  running.server.closeAllConnections();
  running.server = null;
  running.args = null;
});
const serve = async (args) => {
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : '');
  const prefix = value('--request-path');
  running.args = args;
  running.server = createServer((req, res) => {
    req.resume();
    if (req.url === `${prefix}/`) return res.end('ok');
    if (req.url === `${prefix}/inference`) return res.end(JSON.stringify({ text: ' heard ' }));
    res.statusCode = 404;
    res.end(`File Not Found (${req.url})`);
  });
  await new Promise((resolve) => running.server.listen(Number(value('--port')), value('--host'), resolve));
};
const status = async () => (running.args ? { status: 'online', args: running.args } : { status: 'not_found' });
vi.mock('../pm2.js', () => ({
  clearJlistCache: vi.fn(),
  getAppStatus: vi.fn(status),
  getAppStatusStrict: vi.fn(status),
  execPm2: vi.fn(async (args) => {
    if (args[0] === 'start') await serve(args.slice(args.indexOf('--') + 1));
    else await stop();
    return {};
  }),
}));

const { startTemporaryWhisperServer } = await import('../musicVideo/lyrics/lyricTranscriber.js');
const { startWhisper, stopWhisper } = await import('./bootstrap.js');
const { transcribe } = await import('./stt.js');
const { VOICE_DEFAULTS } = await import('./config.js');
const { execPm2, getAppStatusStrict } = await import('../pm2.js');
const { whisperBaseUrl } = await import('./whisperEndpoint.js');

const freePort = () => new Promise((resolve) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const hear = (endpoint) => transcribe(Buffer.from('audio'), { endpoint, language: 'en', prompt: '' });
const keyPath = join(tempRoot, 'cache', 'local-server-keys', 'whisper');

afterAll(async () => { await stop(); cleanup(); });
beforeEach(stop);

describe('managed whisper-server key', () => {
  it('is required by the server, sent by dictation and kept owner-only', async () => {
    const endpoint = `http://127.0.0.1:${await freePort()}`;
    const started = await startWhisper({ ...VOICE_DEFAULTS, stt: { ...VOICE_DEFAULTS.stt, endpoint } });
    const prefix = running.args[running.args.indexOf('--request-path') + 1];

    expect(prefix).toMatch(/^\/portos-local-[0-9a-f]{48}$/);
    // What a web page can ask for without the prefix answers nothing from the model.
    expect((await fetch(`${endpoint}/inference`, { method: 'POST', headers: { origin: 'https://example.com' } })).status).toBe(404);
    await expect(hear(endpoint)).resolves.toMatchObject({ text: 'heard' });
    expect(JSON.stringify(started)).not.toContain('portos-local-');
    if (process.platform !== 'win32') expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    await stopWhisper();
    expect(() => statSync(keyPath)).toThrow();
  });

  it('is never sent to a server PortOS did not launch with it', async () => {
    const port = await freePort();
    const endpoint = `http://127.0.0.1:${port}`;
    await startWhisper({ ...VOICE_DEFAULTS, stt: { ...VOICE_DEFAULTS.stt, endpoint } });
    await stop();
    // The state file survives, but PM2 no longer runs the keyed server: a user's own server gets the plain path.
    await serve(['--host', '127.0.0.1', '--port', String(port)]);
    running.args = null;
    await expect(hear(endpoint)).resolves.toMatchObject({ text: 'heard' });
    // A server still running under the old launch line is reached the same way.
    running.args = ['--host', '127.0.0.1', '--port', String(port), '--model', '/models/ggml-base.en.bin'];
    await expect(hear(endpoint)).resolves.toMatchObject({ text: 'heard' });
  });

  it('keeps the prefix for its own address when PM2 cannot be read, and for no other', async () => {
    const endpoint = `http://127.0.0.1:${await freePort()}`;
    await startWhisper({ ...VOICE_DEFAULTS, stt: { ...VOICE_DEFAULTS.stt, endpoint } });
    getAppStatusStrict.mockResolvedValueOnce(null);
    await expect(hear(endpoint)).resolves.toMatchObject({ text: 'heard' });
    getAppStatusStrict.mockResolvedValueOnce(null);
    await expect(whisperBaseUrl('http://127.0.0.1:1')).resolves.toBe('http://127.0.0.1:1');
    await stopWhisper();
  });

  it('keys the short-lived lyric alignment server too', async () => {
    const server = await startTemporaryWhisperServer({ bin: '/opt/example/whisper-server', modelPath: '/models/large.bin' });
    expect(server.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/portos-local-[0-9a-f]{48}$/);
    expect((await fetch(`${new URL(server.endpoint).origin}/inference`, { method: 'POST' })).status).toBe(404);
    await expect(hear(server.endpoint)).resolves.toMatchObject({ text: 'heard' });
  });

  it('stays out of a launch failure message', async () => {
    const endpoint = `http://127.0.0.1:${await freePort()}`;
    execPm2.mockImplementationOnce(async () => ({})).mockImplementationOnce(async (args) => {
      throw new Error(`Command failed: pm2 ${args.join(' ')}`);
    });
    const failure = await startWhisper({ ...VOICE_DEFAULTS, stt: { ...VOICE_DEFAULTS.stt, endpoint } }).catch((err) => err);
    expect(failure.message).toContain('--request-path /[REDACTED]');
    expect(failure.message).not.toContain('portos-local-');
  });
});
