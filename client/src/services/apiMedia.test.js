// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { cleanImage, fetchCleanResult, saveCleanResult, listUploads } from './apiMedia.js';

// Exercise the real raw transport and HTTP error handling. The gallery save
// call uses the JSON request wrapper instead.
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./apiCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  request,
}));

beforeEach(() => {
  request.mockReset();
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Minimal fetch Response stub. `blob()` returns a Blob-like with a `.type`.
const makeResponse = ({ status = 200, ok = status < 400, headers = {}, json = null, blobType = 'image/png' } = {}) => ({
  status,
  ok,
  headers: { get: (k) => headers[k] ?? headers[k.toLowerCase()] ?? null },
  json: async () => json,
  blob: async () => ({ type: blobType, size: 123 }),
});

const fakeFile = { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, type: 'image/png', name: 'x.png' };

describe('cleanImage', () => {
  it('threads GPU-only strength + maxMp into the query string', async () => {
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 200, headers: { 'X-Clean-Report': '{"format":"png"}' } }));
    await cleanImage(fakeFile, { metadata: true, diffusion: 'gpu', strength: 0.35, maxMp: 1.5 });
    const url = globalThis.fetch.mock.calls[0][0];
    expect(url).toContain('diffusion=gpu');
    expect(url).toContain('strength=0.35');
    expect(url).toContain('maxMp=1.5');
  });

  it('returns { gpu:true, job } on a 202 enqueue response', async () => {
    const job = { mode: 'gpu', jobId: 'j1', modelId: 'flux2-klein-4b', strength: 0.25 };
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 202, json: job }));
    const out = await cleanImage(fakeFile, { diffusion: 'gpu' });
    expect(out.gpu).toBe(true);
    expect(out.job.jobId).toBe('j1');
  });

  it('returns the blob + parsed report on a 200 sync response', async () => {
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 200, headers: { 'X-Clean-Report': '{"format":"png","c2paStripped":true}' } }));
    const out = await cleanImage(fakeFile, { metadata: true });
    expect(out.gpu).toBeUndefined();
    expect(out.report.c2paStripped).toBe(true);
    expect(out.mimeType).toBe('image/png');
  });

  it('throws with the server code on an error response', async () => {
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 400, ok: false, json: { error: 'No FLUX', code: 'REGEN_BACKEND_UNAVAILABLE' } }));
    await expect(cleanImage(fakeFile, { diffusion: 'gpu' })).rejects.toMatchObject({ code: 'REGEN_BACKEND_UNAVAILABLE' });
  });

  it('forwards structured error.context through the direct-fetch wrapper', async () => {
    const context = { jobId: 'j1', retryable: false };
    globalThis.fetch.mockResolvedValue(
      makeResponse({ status: 409, ok: false, json: { error: 'busy', code: 'ERR_BUSY', context } }),
    );
    await expect(cleanImage(fakeFile, { diffusion: 'gpu' })).rejects.toMatchObject({ context });
  });

  it('honors session expiry the same way request() does (401 AUTH_REQUIRED)', async () => {
    const replace = vi.fn();
    vi.stubGlobal('window', { location: { pathname: '/media', search: '?tab=clean', replace } });
    const response = makeResponse({ status: 401, ok: false, json: { error: 'auth required', code: 'AUTH_REQUIRED' } });
    globalThis.fetch.mockResolvedValue(response);
    await expect(cleanImage(fakeFile, { diffusion: 'gpu' })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(replace).toHaveBeenCalledWith('/login?next=%2Fmedia%3Ftab%3Dclean');
  });
});

describe('fetchCleanResult', () => {
  it('returns { pending:true } while the job is still rendering (409 RESULT_NOT_READY)', async () => {
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 409, ok: false, json: { code: 'RESULT_NOT_READY' } }));
    const out = await fetchCleanResult('j1');
    expect(out.pending).toBe(true);
  });

  it('returns the finished blob + report on 200', async () => {
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 200, headers: { 'X-Clean-Report': '{"mode":"gpu","width":8}' } }));
    const out = await fetchCleanResult('j1');
    expect(out.report.mode).toBe('gpu');
    expect(out.mimeType).toBe('image/png');
  });

  it('throws on a hard failure (JOB_FAILED)', async () => {
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 409, ok: false, json: { error: 'runner OOM', code: 'JOB_FAILED' } }));
    await expect(fetchCleanResult('j1')).rejects.toMatchObject({ code: 'JOB_FAILED' });
  });

  it('throws on a 404 (result gone / unknown id)', async () => {
    globalThis.fetch.mockResolvedValue(makeResponse({ status: 404, ok: false, json: { error: 'not found', code: 'NOT_FOUND' } }));
    await expect(fetchCleanResult('j1')).rejects.toMatchObject({ status: 404 });
  });
});

describe('saveCleanResult', () => {
  it('POSTs to the save endpoint (silent) and returns the gallery record', async () => {
    request.mockResolvedValue({ filename: 'upload-abc.png', path: '/data/images/upload-abc.png' });
    const out = await saveCleanResult('j1');
    expect(request).toHaveBeenCalledWith('/image-clean/result/j1/save', expect.objectContaining({ method: 'POST' }));
    expect(out.filename).toBe('upload-abc.png');
  });
});
// @vitest-environment node

describe('listUploads', () => {
  it('sends limit and offset as query params, not fetch options', async () => {
    request.mockResolvedValue({ items: [], total: 0 });
    await listUploads({ limit: 50, offset: 0, silent: true });
    expect(request).toHaveBeenCalledWith('/uploads?limit=50&offset=0', { silent: true });
  });

  it('keeps an unpaginated call on the bare path', async () => {
    request.mockResolvedValue({ uploads: [] });
    await listUploads();
    expect(request).toHaveBeenCalledWith('/uploads', {});
  });
});
