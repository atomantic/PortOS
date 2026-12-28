import { expect, it, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { closeLoopbackServer, request, startLoopbackServer, waitForAbort } from '../lib/testHelper.js';
import { defaultRequestBody } from '../lib/defaultRequestBody.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import router from './voiceAvatar.js';
import { getAvatarStatus, manageAvatar, renderAvatar, renderAvatarIdle } from '../services/voice/avatarRuntime.js';
import * as callableRuntime from '../services/voice/callableRuntime.js';
import { avatarError } from '../services/voice/avatarWorker.js';

vi.mock('../services/voice/avatarRuntime.js', () => ({
  getAvatarStatus: vi.fn(), manageAvatar: vi.fn(), renderAvatar: vi.fn(), renderAvatarIdle: vi.fn(),
}));

const base = '/api/voice/avatar';
const canned = { supported: true, installed: true, updateAvailable: false, phase: 'running', detail: '' };
const app = express();
app.use(express.json());
app.use(defaultRequestBody);
app.use(base, router);
app.use(errorMiddleware);
beforeEach(() => {
  vi.resetAllMocks();
  getAvatarStatus.mockResolvedValue(canned);
  manageAvatar.mockResolvedValue(canned);
});

it('requires host control and allows install and update without a second terms gate', async () => {
  expect(isHostControlRoute('GET', base + '/status')).toBe(true);
  expect(isHostControlRoute('POST', base + '/runtime')).toBe(true);
  expect(isHostControlRoute('POST', base + '/frames')).toBe(true);
  expect(isHostControlRoute('POST', base + '/idle')).toBe(true);
  expect((await request(app).get(base + '/status')).body).toEqual(canned);
  expect((await request(app).post(base + '/runtime').send({ action: 'start', binary: '/bin/sh' })).status).toBe(400);
  expect(manageAvatar).not.toHaveBeenCalled();
  expect((await request(app).post(base + '/runtime').send({ action: 'install' })).status).toBe(200);
  expect(manageAvatar).toHaveBeenCalledWith('install');
  expect((await request(app).post(base + '/runtime').send({ action: 'update' })).status).toBe(200);
  expect(manageAvatar).toHaveBeenCalledWith('update');
});

it('accepts binary output WAV and incrementally serializes only the timestamped frames', async () => {
  const wave = Buffer.alloc(44);
  wave.write('RIFF', 0);
  wave.write('WAVE', 8);
  const frame = { index: 0, timeMs: 0, jpeg: 'fixture' };
  renderAvatar.mockImplementation(async (_bytes, { onFrame }) => { onFrame(frame); });
  const res = await request(app).post(base + '/frames').set('Content-Type', 'audio/wav').send(wave);
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['content-type']).toContain('application/x-ndjson');
  expect(res.text).toBe(JSON.stringify(frame) + '\n');
  expect(renderAvatar.mock.calls[0][0]).toEqual(wave);
});

it('rejects invalid and oversized wave bodies before using the renderer', async () => {
  expect((await request(app).post(base + '/frames').set('Content-Type', 'audio/wav').send(Buffer.alloc(44))).status).toBe(400);
  expect((await request(app).post(base + '/frames').set('Content-Type', 'audio/wav').send(Buffer.alloc(2 * 1024 * 1024 + 1))).status).toBe(413);
  expect(renderAvatar).not.toHaveBeenCalled();
});

it('streams continuous idle avatar frames for valid stages and rejects unknown stages', async () => {
  const frame = { index: 0, timeMs: 0, jpeg: 'idle-fixture' };
  renderAvatarIdle.mockImplementation(async ({ onFrame }) => { onFrame(frame); });
  const res = await request(app).post(base + '/idle').send({ stage: 'listening' });
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['content-type']).toContain('application/x-ndjson');
  expect(res.text).toBe(JSON.stringify(frame) + '\n');
  expect(renderAvatarIdle).toHaveBeenCalledWith(expect.objectContaining({ stage: 'listening' }));

  expect((await request(app).post(base + '/idle').send({ stage: 'dancing' })).status).toBe(400);
});

it('cancels a running idle render when its stream client disconnects', async () => {
  const frame = { index: 0, timeMs: 0, jpeg: 'idle-fixture' };
  const cancelled = vi.fn();
  renderAvatarIdle.mockImplementationOnce(async ({ onFrame, signal }) => {
    onFrame(frame);
    await waitForAbort(signal);
    cancelled();
  });
  const server = await startLoopbackServer(app);
  const client = new AbortController();
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${base}/idle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'idle' }),
      signal: client.signal,
    });
    expect(response.status).toBe(200);
    expect(cancelled).not.toHaveBeenCalled();
    client.abort();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledExactlyOnceWith());
    expect(manageAvatar).not.toHaveBeenCalled();
  } finally {
    client.abort();
    await closeLoopbackServer(server);
  }
});

it('cancels rendering when a frame write throws and drops subsequent frames', async () => {
  const frame = { index: 0, timeMs: 0, jpeg: 'fixture' };
  const write = vi.fn(() => { throw new Error('Socket closed'); });
  const observedAbort = vi.fn();
  const writeFailureApp = express();
  writeFailureApp.use(express.json());
  writeFailureApp.use((_req, res, next) => {
    res.write = write;
    next();
  });
  writeFailureApp.use(base, router);
  writeFailureApp.use(errorMiddleware);
  renderAvatarIdle.mockImplementationOnce(async ({ onFrame, signal }) => {
    onFrame(frame);
    observedAbort(signal.aborted);
    onFrame({ ...frame, index: 1 });
  });

  await expect(request(writeFailureApp).post(base + '/idle').send({ stage: 'idle' })).rejects.toThrow();
  expect(observedAbort).toHaveBeenCalledWith(true);
  expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify(frame) + '\n');
});

it('propagates pre-header stream errors as JSON and closes cleanly on mid-stream errors', async () => {
  renderAvatarIdle.mockRejectedValueOnce(avatarError('Start AvatarForcing before animating.', 503));
  const preHeader = await request(app).post(base + '/idle').send({ stage: 'idle' });
  expect(preHeader.status).toBe(503);
  expect(preHeader.body).toMatchObject({ code: 'VOICE_AVATAR', error: expect.stringContaining('Start AvatarForcing') });

  const frame = { index: 0, timeMs: 0, jpeg: 'partial-frame' };
  renderAvatarIdle.mockImplementationOnce(async ({ onFrame }) => {
    onFrame(frame);
    throw avatarError('Worker stopped mid-stream.', 503);
  });
  const midStream = await request(app).post(base + '/idle').send({ stage: 'idle' });
  expect(midStream.status).toBe(200);
  expect(midStream.text).toBe(JSON.stringify(frame) + '\n');
});

it('keeps optional Callable status, install, removal and immutable asset reads operator-only', async () => {
  expect(isHostControlRoute('GET', base + '/callable/status')).toBe(true);
  expect(isHostControlRoute('POST', base + '/callable/install')).toBe(true);
  expect(isHostControlRoute('DELETE', base + '/callable')).toBe(true);
  expect(isHostControlRoute('GET', base + '/callable/assets/models/tiny/fe.onnx')).toBe(true);
  expect(isHostControlRoute('HEAD', base + '/callable/assets/js/index.js')).toBe(true);
  expect((await request(app).post(base + '/callable/install').send({ url: 'https://example.com/' })).status).toBe(400);
  expect((await request(app).delete(base + '/callable?force=1')).status).toBe(400);
  expect((await request(app).get(base + '/callable/assets/private/credentials.json')).status).toBe(404);
  // The notices remain installed on disk; the browser has no root asset caller.
  expect((await request(app).get(base + '/callable/assets/LICENSE')).status).toBe(404);
});

it('exposes verified availability without an install and performs setup or removal only for an explicit operator request', async () => {
  const status = vi.spyOn(callableRuntime, 'callableRuntimeStatus').mockResolvedValue({ available: true, installed: false });
  const install = vi.spyOn(callableRuntime, 'installCallableRuntime').mockResolvedValue({ available: true, installed: true });
  const remove = vi.spyOn(callableRuntime, 'removeCallableRuntime').mockResolvedValue({ available: true, installed: false, version: '0.9.0' });
  try {
    expect((await request(app).get(base + '/callable/status')).body).toMatchObject({ available: true, installed: false });
    expect(install).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect((await request(app).post(base + '/callable/install').send({})).body).toMatchObject({ available: true, installed: true });
    expect(install).toHaveBeenCalledOnce();
    expect((await request(app).delete(base + '/callable')).body).toMatchObject({ available: true, installed: false, version: '0.9.0' });
    expect(remove).toHaveBeenCalledOnce();
  } finally { status.mockRestore(); install.mockRestore(); remove.mockRestore(); }
});


it('serves even pinned JS and WASM as non-executable same-origin bytes', async () => {
  const read = vi.spyOn(callableRuntime, 'readCallableAsset').mockResolvedValue(Buffer.from([1, 2, 3]));
  try {
    for (const name of ['js/index.js', 'dist/ort-wasm-simd-threaded.wasm']) {
      const res = await request(app).get(base + '/callable/assets/' + name);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('application/octet-stream');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(read).toHaveBeenLastCalledWith(name);
    }
  } finally { read.mockRestore(); }
});
