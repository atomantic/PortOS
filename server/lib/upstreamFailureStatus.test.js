/**
 * A stalled or refused upstream is not a PortOS fault: through a real route, real
 * sockets and the real helpers, it answers 504 or 502 rather than 500.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from './http/index.js';
import { withAbortTimeout } from './abortTimeout.js';
import { asyncHandler, errorMiddleware } from './errorHandler.js';
import { fetchWithTimeout } from './fetchWithTimeout.js';
import { createHttpClient } from './httpClient.js';
import { peerFetch, peerStreamRequest } from './peer/peerHttpClient.js';
import { closeLoopbackServer, request, startLoopbackServer } from './testHelper.js';

let silent;
let stalledUrl;
let refusedUrl;

beforeAll(async () => {
  silent = await startLoopbackServer(() => {}); // accepts the request, never answers
  stalledUrl = `http://127.0.0.1:${silent.address().port}`;
  const closed = await startLoopbackServer(() => {});
  refusedUrl = `http://127.0.0.1:${closed.address().port}`;
  await closeLoopbackServer(closed);
});

afterAll(async () => {
  silent.closeAllConnections();
  await closeLoopbackServer(silent);
});

const answer = async (call) => {
  const app = express();
  app.get('/probe', asyncHandler(async (req, res) => { await call(); res.json({}); }));
  app.use(errorMiddleware);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const res = await request(app).get('/probe');
  vi.restoreAllMocks();
  return res;
};

describe('upstream failure statuses', () => {
  it.each([
    ['fetchWithTimeout', () => fetchWithTimeout(stalledUrl, {}, 20)],
    ['withAbortTimeout', () => withAbortTimeout(20, (signal) => fetch(stalledUrl, { signal }))],
  ])('answers 504 when %s gives up on a stalled upstream', async (_name, call) => {
    const res = await answer(call);

    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      code: 'GATEWAY_TIMEOUT',
      error: 'A service PortOS called did not answer in time. Try again in a moment.',
    });
  });

  it('answers 502 when the upstream refuses the connection', async () => {
    const res = await answer(() => fetchWithTimeout(refusedUrl, {}, 5000));

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'UPSTREAM_UNREACHABLE' });
  });

  it.each([
    ['the self-signed client', () => createHttpClient({ baseURL: refusedUrl.replace('http:', 'https:'), allowSelfSigned: true }).get('/')],
    ['an HTTPS peerFetch', () => peerFetch(refusedUrl.replace('http:', 'https:'))],
    ['peerStreamRequest', () => peerStreamRequest(refusedUrl)],
  ])('answers 502 without the address when %s is refused', async (_name, call) => {
    const res = await answer(call);

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'UPSTREAM_UNREACHABLE' });
    expect(JSON.stringify(res.body)).not.toMatch(/127\.0\.0\.1|ECONNREFUSED/);
  });

  it('keeps a caller cancel an AbortError', async () => {
    const controller = new AbortController();
    const pending = fetchWithTimeout(stalledUrl, { signal: controller.signal }, 5000);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
