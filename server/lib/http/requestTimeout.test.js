import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import express from './index.js';
import { createRequestTimeoutMiddleware, isTimeoutExemptRequest } from './requestTimeout.js';

const listen = (server) => new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

const close = (server) => new Promise((resolve) => {
  if (!server?.listening) return resolve();
  server.close(() => resolve());
});

const httpRequest = (port, path, { method = 'GET', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({
      status: res.statusCode,
      headers: res.headers,
      text: Buffer.concat(chunks).toString('utf8'),
    }));
  });
  req.on('error', reject);
  if (body) req.write(body);
  req.end();
});

describe('createRequestTimeoutMiddleware', () => {
  const servers = [];

  afterEach(async () => {
    while (servers.length) {
      await close(servers.pop());
    }
  });

  const startApp = async (timeoutMs = 80) => {
    const app = express();
    app.use('/api', createRequestTimeoutMiddleware({ timeoutMs }));
    app.get('/api/fast', (_req, res) => {
      res.json({ ok: true });
    });
    app.get('/api/hang', (_req, _res) => {
      // Intentionally never responds.
    });
    app.get('/api/events', (_req, res) => {
      setTimeout(() => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.write('data: hello\n\n');
        res.end();
      }, timeoutMs + 50);
    });
    app.get('/api/ndjson', (_req, res) => {
      setTimeout(() => {
        res.setHeader('Content-Type', 'application/x-ndjson');
        res.write('{"line":1}\n');
        res.end();
      }, timeoutMs + 50);
    });
    app.post('/api/upload', (req, res) => {
      req.resume();
      req.on('end', () => {
        setTimeout(() => {
          res.json({ uploaded: true });
        }, timeoutMs + 50);
      });
    });

    const server = http.createServer(app);
    servers.push(server);
    const port = await listen(server);
    return { port, server };
  };

  it('returns HTTP 408 JSON REQUEST_TIMEOUT when a standard /api route stalls', async () => {
    const { port } = await startApp(80);
    const res = await httpRequest(port, '/api/hang');
    expect(res.status).toBe(408);
    expect(JSON.parse(res.text)).toEqual({
      error: 'Request timed out',
      code: 'REQUEST_TIMEOUT',
    });
  });

  it('serves normal fast routes without interference', async () => {
    const { port } = await startApp(80);
    const res = await httpRequest(port, '/api/fast');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ ok: true });
  });

  it('exempts SSE, NDJSON, and multipart upload requests from the short API timeout', async () => {
    const { port } = await startApp(60);

    const sse = await httpRequest(port, '/api/events', { headers: { Accept: 'text/event-stream' } });
    expect(sse.status).toBe(200);
    expect(sse.text).toContain('data: hello');

    const ndjson = await httpRequest(port, '/api/ndjson', { headers: { Accept: 'application/x-ndjson' } });
    expect(ndjson.status).toBe(200);
    expect(ndjson.text).toContain('{"line":1}');

    const upload = await httpRequest(port, '/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=----test' },
      body: '------test--\r\n',
    });
    expect(upload.status).toBe(200);
    expect(JSON.parse(upload.text)).toEqual({ uploaded: true });
  });

  it('identifies exempt streaming and upload paths in isTimeoutExemptRequest', () => {
    expect(isTimeoutExemptRequest({ headers: { accept: 'text/event-stream' }, path: '/x' })).toBe(true);
    expect(isTimeoutExemptRequest({ headers: { 'content-type': 'multipart/form-data; boundary=abc' }, path: '/x' })).toBe(true);
    expect(isTimeoutExemptRequest({ headers: { upgrade: 'websocket' }, path: '/x' })).toBe(true);
    expect(isTimeoutExemptRequest({ headers: {}, path: '/ask/stream' })).toBe(true);
    expect(isTimeoutExemptRequest({ headers: {}, path: '/apps/status' })).toBe(false);
  });
});
