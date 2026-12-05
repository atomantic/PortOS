import { afterEach, describe, expect, it } from 'vitest';
import { request as httpRequest } from 'node:http';
import { createApp, raw } from './index.js';
import { errorMiddleware } from '../errorHandler.js';
import { closeLoopbackServer, startLoopbackServer } from '../testHelper.js';

// The reset that hid the 413 is a race, so each client repeats the upload; on
// macOS a socket closed straight after the response lost it in a third or more.
const ATTEMPTS = 20;
const LIMIT = 1024 * 1024;
const oversized = Buffer.alloc(4 * LIMIT);
let server;

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await closeLoopbackServer(server);
    server = undefined;
  }
});

async function serveRaw() {
  const app = createApp();
  app.post('/upload', raw({ type: '*/*', limit: LIMIT }), (req, res) => res.json({ stored: true }));
  app.use(errorMiddleware);
  server = await startLoopbackServer(app);
  return `http://127.0.0.1:${server.address().port}/upload`;
}

function postWithClosingAgent(url) {
  return new Promise((resolve, reject) => {
    const client = httpRequest(url, {
      method: 'POST', agent: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': oversized.length },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    client.on('error', reject);
    client.end(oversized);
  });
}

describe('refusing a declared oversized body', () => {
  it('delivers a readable 413 to a fetch client still writing the body', async () => {
    const url = await serveRaw();
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: oversized });
      expect(res.status).toBe(413);
      expect(res.headers.get('connection')).toBe('close');
      expect(await res.text()).toContain('request entity too large');
    }
  });

  it('delivers a readable 413 to a client that asked to close the connection', async () => {
    const url = await serveRaw();
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      await expect(postWithClosingAgent(url)).resolves.toMatchObject({ status: 413, body: expect.stringContaining('request entity too large') });
    }
  });
});
