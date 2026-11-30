import { request as httpRequest } from 'node:http';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { closeLoopbackServer, startLoopbackServer } from '../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  getVideoStream: vi.fn(),
  getAudioStream: vi.fn(),
}));

vi.mock('../services/mediaService.js', () => ({
  default: {
    listDevices: vi.fn(),
    isVideoStreaming: vi.fn(),
    isAudioStreaming: vi.fn(),
    startVideoStream: vi.fn(),
    startAudioStream: vi.fn(),
    stopAll: vi.fn(),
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
  return { client, ended, body: () => Buffer.concat(chunks) };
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
});
