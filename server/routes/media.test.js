import { request as httpRequest } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  getVideoStream: vi.fn(),
  getAudioStream: vi.fn(),
  startVideoStream: vi.fn(),
  startAudioStream: vi.fn(),
  isVideoStreaming: vi.fn(),
  isAudioStreaming: vi.fn(),
}));

vi.mock('../services/mediaService.js', () => ({
  default: {
    listDevices: vi.fn(),
    isVideoStreaming: (...args) => mocks.isVideoStreaming(...args),
    isAudioStreaming: (...args) => mocks.isAudioStreaming(...args),
    startVideoStream: (...args) => mocks.startVideoStream(...args),
    startAudioStream: (...args) => mocks.startAudioStream(...args),
    stopAll: vi.fn(),
    addViewer: () => vi.fn(),
    getVideoStream: (...args) => mocks.getVideoStream(...args),
    getAudioStream: (...args) => mocks.getAudioStream(...args),
  },
}));

const { default: router } = await import('./media.js');

const servers = [];

// Serve the router on a real loopback socket so the route sees a real client
// connect and disconnect.
async function openStream(path) {
  const app = express();
  let serverRes;
  app.use((_req, res, next) => {
    serverRes = res;
    next();
  });
  app.use('/api/media', router);
  const server = await startLoopbackServer(app);
  servers.push(server);
  const chunks = [];
  let client;
  const ended = new Promise((resolve, reject) => {
    client = httpRequest({ host: '127.0.0.1', port: server.address().port, path: `/api/media${path}`, agent: false }, (res) => {
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', resolve);
      res.on('error', () => resolve());
    });
    client.on('error', (err) => (err.code === 'ECONNRESET' ? resolve() : reject(err)));
    client.end();
  });
  return { client, ended, body: () => Buffer.concat(chunks), getRes: () => serverRes };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeLoopbackServer));
});

describe('media stream client cleanup', () => {
  it('detaches video data and end listeners when the client disconnects', async () => {
    const source = new PassThrough();
    mocks.getVideoStream.mockReturnValue(source);

    const { client } = await openStream('/video');
    await vi.waitFor(() => expect(source.listenerCount('data')).toBe(1));
    expect(source.listenerCount('end')).toBe(1);

    client.destroy();

    await vi.waitFor(() => expect(source.listenerCount('data')).toBe(0));
    expect(source.listenerCount('end')).toBe(0);
  });

  it('unpipes the audio source when the client disconnects', async () => {
    const source = new PassThrough();
    mocks.getAudioStream.mockReturnValue(source);

    const { client } = await openStream('/audio');
    await vi.waitFor(() => expect(source.listenerCount('data')).toBeGreaterThan(0));

    client.destroy();

    await vi.waitFor(() => expect(source.listenerCount('data')).toBe(0));
  });
});

describe('MJPEG framing recovery', () => {
  it('preserves split markers and recovers after garbage and an oversized incomplete frame', async () => {
    const source = new PassThrough();
    mocks.getVideoStream.mockReturnValue(source);
    const stream = await openStream('/video');
    await vi.waitFor(() => expect(source.listenerCount('data')).toBe(1));

    source.write(Buffer.alloc(9 * 1024 * 1024, 0x61));
    source.write(Buffer.from([0xFF]));
    source.write(Buffer.from([0xD8, 1, 0xFF]));
    source.write(Buffer.from([0xD9]));
    source.write(Buffer.from([0xFF, 0xD8]));
    source.write(Buffer.alloc(9 * 1024 * 1024, 0x62));
    // A new start marker supersedes a malformed incomplete frame.
    source.write(Buffer.from([0xFF, 0xD8, 2, 0xFF, 0xD8, 3, 0xFF]));
    source.write(Buffer.from([0xD9]));
    source.end();
    await stream.ended;

    const payload = stream.body();
    expect(payload.toString('latin1').match(/Content-Length: 5/g)).toHaveLength(2);
    expect(payload.includes(Buffer.from([0xFF, 0xD8, 1, 0xFF, 0xD9]))).toBe(true);
    expect(payload.includes(Buffer.from([0xFF, 0xD8, 3, 0xFF, 0xD9]))).toBe(true);
    expect(payload.length).toBeLessThan(200);
  });

  it('detaches video listeners without throwing when res.write fails', async () => {
    const source = new PassThrough();
    mocks.getVideoStream.mockReturnValue(source);
    const stream = await openStream('/video');
    await vi.waitFor(() => expect(source.listenerCount('data')).toBe(1));

    const res = stream.getRes();
    vi.spyOn(res, 'write').mockImplementationOnce(() => {
      throw new Error('broken pipe');
    });

    expect(() => source.write(Buffer.from([0xFF, 0xD8, 1, 0xFF, 0xD9]))).not.toThrow();
    expect(source.listenerCount('data')).toBe(0);
    expect(source.listenerCount('end')).toBe(0);

    stream.client.destroy();
    await stream.ended;
  });

  it('detaches video listeners and skips writes when response is already ended or destroyed', async () => {
    const source = new PassThrough();
    mocks.getVideoStream.mockReturnValue(source);
    const stream = await openStream('/video');
    await vi.waitFor(() => expect(source.listenerCount('data')).toBe(1));

    const res = stream.getRes();
    Object.defineProperty(res, 'writableEnded', { value: true, configurable: true });
    const writeSpy = vi.spyOn(res, 'write');

    source.write(Buffer.from([0xFF, 0xD8, 2, 0xFF, 0xD9]));
    expect(writeSpy).not.toHaveBeenCalled();
    expect(source.listenerCount('data')).toBe(0);
    expect(source.listenerCount('end')).toBe(0);

    stream.client.destroy();
    await stream.ended;
  });

  it('drops intermediate MJPEG frames while res.writableNeedDrain is true', async () => {
    const source = new PassThrough();
    mocks.getVideoStream.mockReturnValue(source);
    const stream = await openStream('/video');
    await vi.waitFor(() => expect(source.listenerCount('data')).toBe(1));

    const res = stream.getRes();
    let needDrain = false;
    Object.defineProperty(res, 'writableNeedDrain', { get: () => needDrain, configurable: true });

    source.write(Buffer.from([0xFF, 0xD8, 1, 0xFF, 0xD9]));
    needDrain = true;
    source.write(Buffer.from([0xFF, 0xD8, 2, 0xFF, 0xD9]));
    needDrain = false;
    source.write(Buffer.from([0xFF, 0xD8, 3, 0xFF, 0xD9]));
    source.end();
    await stream.ended;

    const payload = stream.body();
    expect(payload.includes(Buffer.from([0xFF, 0xD8, 1, 0xFF, 0xD9]))).toBe(true);
    expect(payload.includes(Buffer.from([0xFF, 0xD8, 2, 0xFF, 0xD9]))).toBe(false);
    expect(payload.includes(Buffer.from([0xFF, 0xD8, 3, 0xFF, 0xD9]))).toBe(true);
  });
});

describe('POST /api/media/start validation', () => {
  const startApp = () => {
    const app = express();
    app.use(express.json());
    app.use('/api/media', router);
    app.use(errorMiddleware);
    return app;
  };

  it('returns 400 VALIDATION_ERROR for non-numeric videoDeviceId or audioDeviceId', async () => {
    const app = startApp();
    for (const body of [
      { videoDeviceId: 'abc' },
      { audioDeviceId: '1:2' },
      { videoDeviceId: '' },
      { audioDeviceId: '-1' },
    ]) {
      const res = await request(app).post('/api/media/start').send(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    expect(mocks.startVideoStream).not.toHaveBeenCalled();
    expect(mocks.startAudioStream).not.toHaveBeenCalled();
  });

  it('starts streams when numeric device IDs are provided', async () => {
    mocks.isVideoStreaming.mockReturnValue(true);
    mocks.isAudioStreaming.mockReturnValue(true);
    const res = await request(startApp()).post('/api/media/start').send({ videoDeviceId: '0', audioDeviceId: '2' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, video: true, audio: true });
    expect(mocks.startVideoStream).toHaveBeenCalledWith('0');
    expect(mocks.startAudioStream).toHaveBeenCalledWith('2');
  });
});
