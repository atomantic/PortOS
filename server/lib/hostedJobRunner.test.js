import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostedJobRunner } from './hostedJobRunner.js';
import { closeLoopbackServer, startLoopbackServer } from './testHelper.js';

const url = 'https://cdn.example.com/clip.mp4';
const runner = createHostedJobRunner({ name: 'example', label: 'example', events: new EventEmitter(), failedPayload: () => ({}) });
const entry = () => ({ controller: new AbortController() });
const download = (job, from, timeoutMs = 60_000) => runner.download(job, from, { timeoutMs, label: 'Example video' });
const dropped = () => { throw new TypeError('fetch failed', { cause: { code: 'ENETUNREACH' } }); };

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('downloading a finished paid render', () => {
  it('starts a transfer cut off partway over and returns every byte', async () => {
    const clip = Buffer.alloc(200_000, 7);
    let requests = 0;
    const server = await startLoopbackServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { 'Content-Length': clip.length });
      if (requests > 1) res.end(clip);
      else res.write(clip.subarray(0, 100_000), () => setTimeout(() => res.socket.resetAndDestroy(), 20));
    });
    try {
      expect((await download(entry(), `http://127.0.0.1:${server.address().port}/clip.mp4`)).equals(clip)).toBe(true);
      expect(requests).toBe(2);
    } finally {
      await closeLoopbackServer(server);
    }
  });

  // Each case runs the whole download on fake time and reports how often the host was asked, and for how long.
  const settle = async (fetch, timeoutMs) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetch);
    const startedAt = Date.now();
    let elapsedMs;
    const result = download(entry(), url, timeoutMs).then((bytes) => bytes.toString(), (err) => err.message)
      .finally(() => { elapsedMs = Date.now() - startedAt; });
    await vi.runAllTimersAsync();
    return { result: await result, requests: fetch.mock.calls.length, elapsedMs };
  };

  it('keeps asking through a connection outage', async () => {
    const fetch = vi.fn(async () => new Response('clip'));
    for (let i = 0; i < 6; i += 1) fetch.mockImplementationOnce(async () => dropped());
    expect(await settle(fetch)).toMatchObject({ result: 'clip', requests: 7 });
  });

  it('gives up on an outage within its time budget', async () => {
    const outcome = await settle(vi.fn(async () => dropped()), 60_000);
    expect(outcome.result).toBe('fetch failed');
    expect(outcome.elapsedMs).toBeLessThanOrEqual(60_000);
  });

  it('starts over with its whole budget after the computer slept through a transfer', async () => {
    const fetch = vi.fn(async () => new Response('clip')).mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 60 * 60_000);
      return dropped();
    });
    expect(await settle(fetch)).toMatchObject({ result: 'clip', requests: 2 });
  });

  it.each([[503, 10], [404, 1]])('reports HTTP %i after %i request(s)', async (status, requests) => {
    const canceled = vi.fn();
    const fetch = vi.fn(async () => new Response(new ReadableStream({ cancel: canceled }), { status }));
    expect(await settle(fetch, 10 * 60_000)).toMatchObject({ result: `Example video download failed: HTTP ${status}`, requests });
    expect(canceled).toHaveBeenCalledTimes(requests);
  });

  it('stops at once when canceled while waiting to ask again', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => dropped());
    vi.stubGlobal('fetch', fetch);
    const job = entry();
    const result = expect(download(job, url)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    job.controller.abort();
    await result;
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledOnce();
  });
});
