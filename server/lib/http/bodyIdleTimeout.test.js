import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { createApp, json, raw } from './index.js';
import { errorMiddleware } from '../errorHandler.js';
import { uploadSingle } from '../multipart.js';
import { closeLoopbackServer, startLoopbackServer } from '../testHelper.js';
import { REQUEST_BODY_IDLE_MS } from '../uploadLimits.js';
import { REFUSED_BODY_DRAIN_MS } from './refusedBodyDrain.js';

const { tmpdir } = await vi.importActual('node:os');

const temp = vi.hoisted(() => ({ dir: undefined }));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal(),
  tmpdir: () => temp.dir,
}));

const boundary = 'fixture';
const multipartType = `multipart/form-data; boundary=${boundary}`;
const fileStart = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.bin"\r\n\r\n`);
const fileEnd = Buffer.from(`\r\n--${boundary}--\r\n`);
let server;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (server) {
    server.closeAllConnections();
    await closeLoopbackServer(server);
    server = undefined;
  }
  if (temp.dir) {
    await rm(temp.dir, { recursive: true, force: true });
    temp.dir = undefined;
  }
});

async function openUpload(parser, handler, headers) {
  const app = createApp();
  let incoming;
  let start;
  const started = new Promise(resolve => { start = resolve; });
  app.post('/upload/:id', (req, res, next) => {
    incoming = req;
    start();
    next();
  }, parser, handler);
  app.use(errorMiddleware);
  server = await startLoopbackServer(app);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  let client;
  const reply = new Promise((resolve, reject) => {
    client = request({
      host: '127.0.0.1', port: server.address().port, path: '/upload/example',
      method: 'POST', headers, agent: false,
    }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    });
    client.on('error', reject);
  });
  const closed = once(client, 'close');
  client.flushHeaders();
  await started;
  return {
    async send(chunk) {
      const received = once(incoming, 'data');
      client.write(chunk);
      await received;
    },
    end: chunk => client.end(chunk),
    serverSocket: incoming.socket,
    reply,
    closed,
  };
}

describe('request body idle bound', () => {
  it('allows a multipart upload active for 330 seconds of the request clock', async () => {
    temp.dir = await mkdtemp(join(tmpdir(), 'body-idle-'));
    const upload = await openUpload(uploadSingle('file', { limits: { fileSize: 512 * 1024 } }), async (req, res) => {
      await unlink(req.file.path);
      res.json({ size: req.file.size });
    }, { 'content-type': multipartType });
    await upload.send(fileStart);
    const chunk = Buffer.alloc(1024);
    for (let i = 0; i < 330; i++) {
      vi.advanceTimersByTime(1000);
      await upload.send(chunk);
    }
    upload.end(fileEnd);
    await expect(upload.reply).resolves.toMatchObject({ status: 200, body: { size: 330 * 1024 } });
  });

  it('returns 408 on a stalled upload, closes the connection, and removes its temp file', async () => {
    temp.dir = await mkdtemp(join(tmpdir(), 'body-idle-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const upload = await openUpload(uploadSingle('file'), (req, res) => res.json({}), { 'content-type': multipartType });
    await upload.send(Buffer.concat([fileStart, Buffer.alloc(1024)]));
    await vi.waitFor(async () => expect(await readdir(temp.dir)).toHaveLength(1));
    vi.advanceTimersByTime(REQUEST_BODY_IDLE_MS);
    await expect(upload.reply).resolves.toMatchObject({
      status: 408,
      headers: { connection: 'close' },
      body: { code: 'REQUEST_BODY_IDLE', error: 'Upload stalled: no data received for 2 minutes' },
    });
    await upload.closed;
    await vi.waitFor(async () => expect(await readdir(temp.dir)).toEqual([]));
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`POST /upload/:id] after ${fileStart.length + 1024} bytes`));
  });

  it.each([
    ['JSON', json(), { 'content-type': 'application/json' }, Buffer.from('{"value":')],
    ['raw', raw(), { 'content-type': 'application/octet-stream' }, Buffer.from('example')],
    ['gzip', raw(), { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' }, Buffer.from([0x1f, 0x8b])],
  ])('returns the same 408 for a stalled %s body', async (_name, parser, headers, chunk) => {
    const upload = await openUpload(parser, (req, res) => res.json({}), headers);
    await upload.send(chunk);
    vi.advanceTimersByTime(REQUEST_BODY_IDLE_MS);
    await expect(upload.reply).resolves.toMatchObject({ status: 408, body: { code: 'REQUEST_BODY_IDLE' } });
  });

  it.each([
    ['raw', raw({ limit: 8 }), 'application/octet-stream', Buffer.alloc(9)],
    ['multipart', uploadSingle('file', { limits: { fileSize: 8 } }), multipartType,
      Buffer.concat([fileStart, Buffer.alloc(32)])],
  ])('still refuses an oversized %s body before the sender finishes', async (_name, parser, contentType, chunk) => {
    temp.dir = await mkdtemp(join(tmpdir(), 'body-idle-'));
    const upload = await openUpload(parser, (req, res) => res.json({}), { 'content-type': contentType });
    await upload.send(chunk);
    await expect(upload.reply).resolves.toMatchObject({ status: 413, headers: { connection: 'close' } });
    // The refusal leaves the connection draining, never waiting on the rest of the body.
    expect(upload.serverSocket.destroyed).toBe(false);
    const serverClosed = once(upload.serverSocket, 'close');
    vi.advanceTimersByTime(REFUSED_BODY_DRAIN_MS);
    await serverClosed;
  });
});
