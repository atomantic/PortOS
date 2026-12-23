// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The real Toast default export is callable (`toast(msg, opts)`) AND carries
// `.error`/`.success`/etc, mirroring react-hot-toast's API — a plain object
// mock would make request()'s `toast(err.message, { icon })` call throw.
vi.mock('../components/ui/Toast', () => {
  const toastFn = vi.fn();
  toastFn.error = vi.fn();
  toastFn.success = vi.fn();
  return { default: toastFn };
});

import toast from '../components/ui/Toast';
import { throwApiError, throwStreamApiError, request, uploadBody, isServerUnreachable } from './apiCore.js';
import { isDatabaseUnavailable, resetDatabaseStatus } from './databaseStatus.js';
import { getSettings, getCapabilities } from './apiSystem.js';
import { getVoiceConfig } from './apiVoice.js';

const makeResponse = ({ status = 400, ok = false, json = null } = {}) => ({
  status,
  ok,
  json: json === null ? async () => { throw new Error('not json'); } : async () => json,
});

beforeEach(() => {
  global.fetch = vi.fn();
  toast.mockReset();
  toast.error.mockReset();
  resetDatabaseStatus();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('request failures the user was shown', () => {
  it('marks a toasted failure so it is not reported as a client defect, and leaves a silent one unmarked', async () => {
    const refused = () => makeResponse({ status: 404, json: { error: 'not found', code: 'NOT_FOUND' } });
    fetch.mockResolvedValueOnce(refused()).mockResolvedValueOnce(refused());
    expect((await request('/x').catch((e) => e)).toasted).toBe(true);
    expect((await request('/x', { silent: true }).catch((e) => e)).toasted).not.toBe(true);
  });
});

describe('throwApiError', () => {
  it('throws with the server message, code, and status', async () => {
    const response = makeResponse({ status: 404, json: { error: 'not found', code: 'NOT_FOUND' } });
    await expect(throwApiError(response)).rejects.toMatchObject({
      message: 'not found',
      code: 'NOT_FOUND',
      status: 404,
    });
  });

  it('forwards structured error.context onto the thrown error', async () => {
    const context = { universeId: 'u1', seriesId: 's1', arcAlreadyPersisted: true };
    const response = makeResponse({
      status: 409,
      json: { error: 'partial commit', code: 'ERR_PARTIAL_COMMIT_ISSUES', context },
    });
    await expect(throwApiError(response)).rejects.toMatchObject({ context });
  });

  it('includes field details in the shared message and preserves the structured context', async () => {
    const context = { details: [
      { path: 'website', message: 'must be an http(s) URL' },
      { path: 'name', message: 'required' },
    ] };
    const response = makeResponse({ status: 400, json: { error: 'Validation failed', code: 'VALIDATION', context } });
    await expect(throwApiError(response)).rejects.toMatchObject({
      message: 'Validation failed — website: must be an http(s) URL; name: required',
      code: 'VALIDATION', status: 400, context,
    });
  });

  it('keeps streaming validation messages identical to the shared API error', async () => {
    const response = makeResponse({ status: 400, json: {
      error: 'Validation failed', context: { details: [{ path: 'title', message: 'required' }] },
    } });
    await expect(throwStreamApiError(response)).rejects.toMatchObject({ message: 'Validation failed — title: required' });
  });

  it('omits context when the server did not send any', async () => {
    const response = makeResponse({ status: 500, json: { error: 'boom' } });
    const err = await throwApiError(response).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.context).toBeUndefined();
  });

  it('falls back to an HTTP-status message when the body is not JSON', async () => {
    const response = makeResponse({ status: 500 }); // json:null → makeResponse's json() rejects
    await expect(throwApiError(response)).rejects.toMatchObject({ message: 'HTTP 500' });
  });

  it('falls back to an HTTP-status message when the body is valid JSON but not an object', async () => {
    // response.json() resolves successfully with `null` here — a real case
    // (an endpoint that responds 500 with a bare `null` body) distinct from
    // "body isn't JSON at all" above, which rejects instead of resolving.
    const response = { status: 500, ok: false, json: async () => null };
    await expect(throwApiError(response)).rejects.toMatchObject({ message: 'HTTP 500' });
  });
});

describe('request() error path (now delegating to throwApiError)', () => {
  it('shows the server message when a multipart upload stalls', async () => {
    const message = 'Upload stalled: no data received for 2 minutes';
    fetch.mockResolvedValueOnce(makeResponse({ status: 408, json: { error: message, code: 'REQUEST_BODY_IDLE' } }));
    const body = uploadBody(new Blob(['test']), 'example.bin');
    await expect(request('/uploads', { method: 'POST', body })).rejects.toMatchObject({
      status: 408,
      code: 'REQUEST_BODY_IDLE',
      message,
    });
    expect(toast.error).toHaveBeenCalledWith(message);
  });

  it('shows a timeout message when a 408 has no JSON error body', async () => {
    fetch.mockResolvedValueOnce(makeResponse({ status: 408 }));
    await expect(request('/uploads')).rejects.toMatchObject({ status: 408, message: 'Request timed out' });
  });

  it('rejects with the same shape throwApiError produces, context included', async () => {
    const context = { retryable: false };
    global.fetch.mockResolvedValue(
      makeResponse({ status: 422, json: { error: 'bad input', code: 'VALIDATION', context } }),
    );
    await expect(request('/x')).rejects.toMatchObject({ code: 'VALIDATION', status: 422, context });
    expect(toast.error).toHaveBeenCalledWith('bad input');
  });

  it('warns instead of toasting an error for PLATFORM_UNAVAILABLE', async () => {
    global.fetch.mockResolvedValue(
      makeResponse({ status: 503, json: { error: 'offline', code: 'PLATFORM_UNAVAILABLE' } }),
    );
    await expect(request('/x')).rejects.toMatchObject({ code: 'PLATFORM_UNAVAILABLE' });
    expect(toast).toHaveBeenCalledWith('offline', { icon: '⚠️' });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('stays silent when { silent: true } is passed', async () => {
    global.fetch.mockResolvedValue(makeResponse({ status: 500, json: { error: 'boom' } }));
    await expect(request('/x', { silent: true })).rejects.toMatchObject({ status: 500 });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('suppresses the PLATFORM_UNAVAILABLE warning toast too when { silent: true } is passed', async () => {
    global.fetch.mockResolvedValue(
      makeResponse({ status: 503, json: { error: 'offline', code: 'PLATFORM_UNAVAILABLE' } }),
    );
    await expect(request('/x', { silent: true })).rejects.toMatchObject({ code: 'PLATFORM_UNAVAILABLE' });
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('toasts a host-control refusal even for a silent caller, unless the read is marked optional', async () => {
    const refusal = { error: 'Host control requires an operator session.', code: 'HOST_CONTROL_FORBIDDEN' };
    global.fetch.mockResolvedValue(makeResponse({ status: 403, json: refusal }));
    await expect(request('/x', { silent: true })).rejects.toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN', status: 403 });
    expect(toast.error).toHaveBeenCalledWith(refusal.error);
    toast.error.mockClear();
    await expect(request('/x', { silent: true, hostControlOptional: true })).rejects.toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('rethrows a caller-owned abort without toasting it as an outage', async () => {
    global.fetch.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    const controller = new AbortController();
    const pending = request('/x', { signal: controller.signal }).catch((err) => err);
    controller.abort();
    const err = await pending;
    expect(err.name).toBe('AbortError');
    expect(err.code).not.toBe('SERVER_UNREACHABLE');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('explains a bodyless proxy 502 instead of toasting a bare status code', async () => {
    global.fetch.mockResolvedValue(makeResponse({ status: 502 }));
    await expect(request('/x')).rejects.toMatchObject({ status: 502, code: 'SERVER_UNREACHABLE' });
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('No response from the PortOS server (HTTP 502)'));
  });

  it('suppresses error toasts and marks database status unavailable on DATABASE_UNAVAILABLE', async () => {
    const dbError = {
      error: 'PostgreSQL is not reachable, so features that use the database are unavailable.',
      code: 'DATABASE_UNAVAILABLE',
    };
    global.fetch.mockResolvedValue(makeResponse({ status: 503, json: dbError }));

    const err = await request('/brain/notes').catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: 'DATABASE_UNAVAILABLE', toasted: true });
    expect(isDatabaseUnavailable()).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('rejects with SERVER_UNREACHABLE code when fetch fails to connect', async () => {
    global.fetch.mockRejectedValue(new Error('Connection refused'));
    await expect(request('/x', { silent: true })).rejects.toMatchObject({
      message: expect.stringContaining('Server unreachable'),
      code: 'SERVER_UNREACHABLE',
    });
  });
});

describe('isServerUnreachable', () => {
  it('identifies server unreachable error codes and messages', () => {
    expect(isServerUnreachable(new Error('Server unreachable — check your connection and try again'))).toBe(true);
    expect(isServerUnreachable(Object.assign(new Error('down'), { code: 'SERVER_UNREACHABLE' }))).toBe(true);
    expect(isServerUnreachable(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isServerUnreachable(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }))).toBe(true);
    expect(isServerUnreachable(Object.assign(new Error('gateway timeout'), { status: 504 }))).toBe(true);
    expect(isServerUnreachable(Object.assign(new Error('bad gateway'), { status: 502 }))).toBe(true);
    expect(isServerUnreachable(Object.assign(new Error('service unavailable'), { status: 503 }))).toBe(true);
    expect(isServerUnreachable(new TypeError('Failed to fetch'))).toBe(true);
    expect(isServerUnreachable(new TypeError('NetworkError when attempting to fetch resource'))).toBe(true);
  });

  it('returns false for reachable server errors and empty values', () => {
    expect(isServerUnreachable(null)).toBe(false);
    expect(isServerUnreachable(undefined)).toBe(false);
    expect(isServerUnreachable(new Error('Invalid password'))).toBe(false);
    expect(isServerUnreachable(Object.assign(new Error('Not found'), { status: 404 }))).toBe(false);
    expect(isServerUnreachable(Object.assign(new Error('Unauthorized'), { status: 401 }))).toBe(false);
  });
});


it('streams Blob uploads with a browser boundary and retains legacy JSON callers', async () => {
  const file = new Blob(['video bytes'], { type: 'video/mp4' });
  global.fetch.mockResolvedValue({ ok: true, json: async () => ({ filename: 'saved.mp4' }) });
  await request('/video-gen/upload', { method: 'POST', body: uploadBody(file, 'clip.mp4') });
  const [, options] = global.fetch.mock.calls[0];
  expect(options.headers).not.toHaveProperty('Content-Type');
  expect(options.body.get('file').name).toBe('clip.mp4');
  expect(await options.body.get('file').text()).toBe('video bytes');
  expect(JSON.parse(uploadBody('YWJj', 'old.mp4'))).toEqual({ data: 'YWJj', filename: 'old.mp4' });
});

describe('shell bootstrap reads are single-flight', () => {
  it('shares one request across concurrent consumers, then refetches after settle', async () => {
    global.fetch.mockImplementation(async () => makeResponse({ status: 200, ok: true, json: { n: 1 } }));
    const [a, b] = await Promise.all([getSettings({ silent: true }), getSettings({ silent: true })]);
    await Promise.all([getVoiceConfig(), getVoiceConfig(), getCapabilities(), getCapabilities()]);
    expect(global.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/settings', '/api/voice/config', '/api/capabilities']);
    expect(a).toEqual({ n: 1 });
    expect(a).not.toBe(b);
    await getSettings();
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps silent and non-silent callers on separate flights so error handling is not inherited', async () => {
    global.fetch.mockImplementation(async () => makeResponse({ status: 500, json: { error: 'boom' } }));
    const results = await Promise.allSettled([getSettings(), getSettings({ silent: true }), getSettings({ silent: true })]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('isolates a caller-owned abort from concurrent shared bootstrap readers', async () => {
    global.fetch.mockImplementation((_url, { signal }) => {
      if (!signal) return Promise.resolve(makeResponse({ status: 200, ok: true, json: { theme: 'classic-midnight' } }));
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    const controller = new AbortController();
    const abandoned = getSettings({ silent: true, signal: controller.signal }).catch((err) => err);
    const readers = Promise.allSettled([getSettings({ silent: true }), getSettings({ silent: true })]);
    controller.abort();

    await expect(readers).resolves.toEqual([
      { status: 'fulfilled', value: { theme: 'classic-midnight' } },
      { status: 'fulfilled', value: { theme: 'classic-midnight' } },
    ]);
    await expect(abandoned).resolves.toMatchObject({ name: 'AbortError' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failure', async () => {
    global.fetch.mockResolvedValueOnce(makeResponse({ status: 500, json: { error: 'boom' } }));
    await expect(getSettings({ silent: true })).rejects.toMatchObject({ status: 500 });
    global.fetch.mockResolvedValueOnce(makeResponse({ status: 200, ok: true, json: { ok: 1 } }));
    await expect(getSettings({ silent: true })).resolves.toEqual({ ok: 1 });
  });
});
