// @vitest-environment node
/**
 * previewLoraInstall's body-serialization boundary — a curated video LoRA
 * card without a `file` (buildCard's `file: entry.file || null`) must not
 * serialize a literal `null`: the route schema's `.optional()` accepts an
 * ABSENT key, not `null`, and JSON.stringify keeps `null` while it drops
 * `undefined`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./apiCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  request: vi.fn(),
}));

let request;
let getVideoHistoryByIds;
let previewLoraInstall;
let upscaleVideo;
let getUpscalePlan;
let upscaleAdapterDownloadUrl;

beforeEach(async () => {
  vi.resetModules();
  ({ request } = await import('./apiCore.js'));
  ({ getVideoHistoryByIds, previewLoraInstall, upscaleVideo, getUpscalePlan, upscaleAdapterDownloadUrl } = await import('./apiImageVideo.js'));
  request.mockReset();
});

it('sends every filter of a media page to the server', async () => {
  const { listMediaGalleryPage } = await import('./apiImageVideo.js');
  listMediaGalleryPage({ before: '2026-01-04T00:00:00.000Z', use: 'unused' });
  const { searchParams } = new URL(request.mock.calls[0][0], 'https://example.test');
  expect(Object.fromEntries(searchParams)).toEqual({ limit: '60', offset: '0', q: '', media: 'true', kind: 'all', use: 'unused', before: '2026-01-04T00:00:00.000Z' });
});

it.each([false, true])('passes the release archive filter (%s) as a query parameter, keeping request options separate', async archived => {
  const { listMediaReleases } = await import('./apiImageVideo.js');
  const signal = new AbortController().signal;
  await listMediaReleases(25, { archived, signal, silent: true });
  const [path, options] = request.mock.calls[0];
  const { pathname, searchParams } = new URL(path, 'https://example.test');
  expect(pathname).toBe('/video-timeline/releases');
  expect(Object.fromEntries(searchParams)).toEqual({ limit: '25', offset: '25', archived: String(archived) });
  expect(options).toEqual({ signal, silent: true });
});

it('passes a nonempty release search as one query parameter', async () => {
  const { listMediaReleases } = await import('./apiImageVideo.js');
  const signal = new AbortController().signal;
  await listMediaReleases(0, { archived: true, search: 'A & B / 2', signal });
  const [path, options] = request.mock.calls[0];
  const { searchParams } = new URL(path, 'https://example.test');
  expect(Object.fromEntries(searchParams)).toEqual({ limit: '25', offset: '0', archived: 'true', search: 'A & B / 2' });
  expect(options).toEqual({ signal });
});

it.each(['active', 'unprepared', 'completed', 'archived'])('requests the explicit release view %s without the legacy archive filter', async view => {
  const { listMediaReleases } = await import('./apiImageVideo.js');
  await listMediaReleases(25, { view, search: 'My edit', silent: true });
  const [path, options] = request.mock.calls[0];
  const { searchParams } = new URL(path, 'https://example.test');
  expect(Object.fromEntries(searchParams)).toEqual({ limit: '25', offset: '25', view, search: 'My edit' });
  expect(options).toEqual({ silent: true });
});

it('serializes the exact master source in an archive request', async () => {
  const { setMediaReleaseArchived } = await import('./apiImageVideo.js');
  const source = { timelineId: 'cut', filename: 'final edit.mp4' };
  await setMediaReleaseArchived('mp-original', true, { source, silent: true });
  expect(request).toHaveBeenCalledWith('/video-timeline/releases/mp-original/archive', {
    silent: true, method: 'PATCH', body: JSON.stringify({ archived: true, source }),
  });
});

it('renames a release with its exact master source', async () => {
  const { setMediaReleaseName } = await import('./apiImageVideo.js');
  const source = { timelineId: 'cut', filename: 'final edit.mp4' };
  await setMediaReleaseName('mp-original', 'Film title', { source, silent: true });
  expect(request).toHaveBeenCalledWith('/video-timeline/releases/mp-original/name', {
    silent: true, method: 'PATCH', body: JSON.stringify({ name: 'Film title', source }),
  });
});

describe('getVideoHistoryByIds', () => {
  it('deduplicates references before chunking, and skips empty requests', async () => {
    const options = { silent: true };
    const ids = Array.from({ length: 201 }, (_, i) => `clip-${i}`);
    request.mockResolvedValueOnce([{ id: ids[0] }]).mockResolvedValueOnce([{ id: ids[200] }]);

    expect(await getVideoHistoryByIds([' '], options)).toEqual([]);
    expect(await getVideoHistoryByIds([ids[0], ...ids], options)).toEqual([{ id: ids[0] }, { id: ids[200] }]);
    expect(request.mock.calls).toEqual([
      [`/video-gen/history?${new URLSearchParams({ ids: ids.slice(0, 200).join(',') })}`, options],
      [`/video-gen/history?ids=${ids[200]}`, options],
    ]);
  });
});

describe('previewLoraInstall', () => {
  it('omits family/file from the body when the card carries them as null', async () => {
    request.mockResolvedValue({ verdict: 'ok' });
    await previewLoraInstall({ url: 'https://huggingface.co/org/repo', source: 'huggingface', family: null, file: null });

    const body = JSON.parse(request.mock.calls[0][1].body);
    expect(body).toEqual({ url: 'https://huggingface.co/org/repo', source: 'huggingface' });
    expect(body).not.toHaveProperty('family');
    expect(body).not.toHaveProperty('file');
  });

  it('includes family/file when the caller provides them', async () => {
    request.mockResolvedValue({ verdict: 'ok' });
    await previewLoraInstall({ url: 'https://huggingface.co/org/repo', source: 'huggingface', family: 'ltx-video', file: 'weights.safetensors' });

    const body = JSON.parse(request.mock.calls[0][1].body);
    expect(body).toEqual({
      url: 'https://huggingface.co/org/repo',
      source: 'huggingface',
      family: 'ltx-video',
      file: 'weights.safetensors',
    });
  });
});

describe('upscaleVideo', () => {
  it('sends a bare POST with no body when method is omitted (#6510 back-compat)', async () => {
    request.mockResolvedValue({ ok: true, video: {} });
    await upscaleVideo('abc', { silent: true });

    expect(request).toHaveBeenCalledWith('/video-gen/upscale/abc', { method: 'POST', silent: true });
    expect(request.mock.calls[0][1]).not.toHaveProperty('body');
  });

  it('sends { method: "lanczos" } in the body when explicitly chosen', async () => {
    request.mockResolvedValue({ ok: true, video: {} });
    await upscaleVideo('abc', { method: 'lanczos', silent: true });

    const [url, opts] = request.mock.calls[0];
    expect(url).toBe('/video-gen/upscale/abc');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toEqual({ method: 'lanczos' });
    expect(opts.silent).toBe(true);
  });

  it('sends { method: "ltx" } in the body for the generative method', async () => {
    request.mockResolvedValue({ ok: true, video: {} });
    await upscaleVideo('abc', { method: 'ltx', silent: true });

    const opts = request.mock.calls[0][1];
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toEqual({ method: 'ltx' });
  });
});

describe('getUpscalePlan', () => {
  it('is a silent GET against the read-only plan endpoint', async () => {
    request.mockResolvedValue({ ok: true, plan: {} });
    await getUpscalePlan('abc', 'ltx');

    expect(request).toHaveBeenCalledWith('/video-gen/upscale/abc/plan?method=ltx', { silent: true });
  });
});

describe('upscaleAdapterDownloadUrl', () => {
  it('builds the shared IC-LoRA download URL for a given key', () => {
    expect(upscaleAdapterDownloadUrl('pixel-upscale')).toBe('/api/video-gen/ic-loras/pixel-upscale/download');
  });

  it('returns null with no key rather than a malformed URL', () => {
    expect(upscaleAdapterDownloadUrl(null)).toBeNull();
  });
});

describe('buildFormData', () => {
  // The route's promptAdditions schema parses one JSON field (#11317); per-item
  // String() would have sent "[object Object]".
  it('sends a list of records as one JSON field and keeps scalar lists repeated', async () => {
    const { buildFormData } = await import('./apiImageVideo.js');
    const additions = [{ id: 'style-1', label: 'Universe style', text: 'muted earth tones' }];
    const fd = buildFormData({ promptAdditions: additions, loraScales: [0.8, 1] });
    expect(fd.getAll('promptAdditions')).toEqual([JSON.stringify(additions)]);
    expect(fd.getAll('loraScales')).toEqual(['0.8', '1']);
  });

  // The route's visualProfileOverride schema parses one JSON field; String() would
  // have sent "[object Object]" and failed validation.
  it('sends a plain record as one JSON field', async () => {
    const { buildFormData } = await import('./apiImageVideo.js');
    const profile = { version: 1, generation: { enabled: true } };
    const fd = buildFormData({ visualProfileOverride: profile });
    expect(fd.getAll('visualProfileOverride')).toEqual([JSON.stringify(profile)]);
  });
});

describe('image-gen setup and video-gen request() wrappers', () => {
  it('checkImageGenSetup passes silent/signal to request, returns null on non-401/403 HTTP errors, and rethrows abort/auth/network errors', async () => {
    const { checkImageGenSetup } = await import('./apiImageVideo.js');
    const signal = new AbortController().signal;

    request.mockResolvedValueOnce({ missing: [] });
    expect(await checkImageGenSetup({ pythonPath: '/usr/bin/python3', signal })).toEqual({ missing: [] });
    expect(request).toHaveBeenCalledWith(
      '/image-gen/setup/check?pythonPath=%2Fusr%2Fbin%2Fpython3',
      { silent: true, signal },
    );

    request.mockRejectedValueOnce(Object.assign(new Error('Internal error'), { status: 500 }));
    expect(await checkImageGenSetup({ pythonPath: 'python3' })).toBeNull();

    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    request.mockRejectedValueOnce(abortErr);
    await expect(checkImageGenSetup({ pythonPath: 'python3', signal })).rejects.toBe(abortErr);

    request.mockRejectedValueOnce(Object.assign(new Error('Auth required'), { status: 401, code: 'AUTH_REQUIRED' }));
    await expect(checkImageGenSetup({ pythonPath: 'python3' })).rejects.toMatchObject({
      message: 'Auth required', status: 401, code: 'AUTH_REQUIRED',
    });

    request.mockRejectedValueOnce(Object.assign(new Error('Host control required'), { status: 403, code: 'HOST_CONTROL_FORBIDDEN' }));
    await expect(checkImageGenSetup({ pythonPath: 'python3' })).rejects.toMatchObject({
      message: 'Host control required', status: 403, code: 'HOST_CONTROL_FORBIDDEN',
    });

    request.mockRejectedValueOnce(Object.assign(new Error('Server unreachable'), { code: 'SERVER_UNREACHABLE' }));
    await expect(checkImageGenSetup({ pythonPath: 'python3' })).rejects.toMatchObject({
      code: 'SERVER_UNREACHABLE',
    });
  });

  it('detectImageGenPython uses silent request, returns null on non-401/403 HTTP errors, and rethrows 401/403', async () => {
    const { detectImageGenPython } = await import('./apiImageVideo.js');

    request.mockResolvedValueOnce({ path: '/opt/homebrew/bin/python3' });
    expect(await detectImageGenPython()).toEqual({ path: '/opt/homebrew/bin/python3' });
    expect(request).toHaveBeenCalledWith('/image-gen/setup/python', { silent: true });

    request.mockRejectedValueOnce(Object.assign(new Error('Server error'), { status: 500 }));
    expect(await detectImageGenPython()).toBeNull();

    request.mockRejectedValueOnce(Object.assign(new Error('Auth required'), { status: 401, code: 'AUTH_REQUIRED' }));
    await expect(detectImageGenPython()).rejects.toMatchObject({
      message: 'Auth required', status: 401, code: 'AUTH_REQUIRED',
    });
  });

  it('createImageGenVenv delegates to request() with POST and forwards options', async () => {
    const { createImageGenVenv } = await import('./apiImageVideo.js');

    request.mockResolvedValueOnce({ pythonPath: '/venv/bin/python' });
    expect(await createImageGenVenv({ silent: true })).toEqual({ pythonPath: '/venv/bin/python' });
    expect(request).toHaveBeenCalledWith('/image-gen/setup/create-venv', {
      method: 'POST',
      body: JSON.stringify({}),
      silent: true,
    });

    request.mockRejectedValueOnce(Object.assign(new Error('Host control required'), { status: 403, code: 'HOST_CONTROL_FORBIDDEN' }));
    await expect(createImageGenVenv()).rejects.toMatchObject({
      message: 'Host control required', status: 403, code: 'HOST_CONTROL_FORBIDDEN',
    });
  });

  it('generateVideo sends FormData through request() and forwards options', async () => {
    const { generateVideo } = await import('./apiImageVideo.js');

    request.mockResolvedValueOnce({ jobId: 'vid-1' });
    expect(await generateVideo({ prompt: 'ocean waves', fps: 24 }, { silent: true })).toEqual({ jobId: 'vid-1' });

    const [path, init] = request.mock.calls[0];
    expect(path).toBe('/video-gen');
    expect(init.method).toBe('POST');
    expect(init.silent).toBe(true);
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.body.get('prompt')).toBe('ocean waves');
    expect(init.body.get('fps')).toBe('24');
  });
});

describe('credential writes go through the one setter (#21638)', () => {
  it('saves and clears the Hugging Face token via PUT /settings/credentials/huggingface', async () => {
    request.mockResolvedValue({ id: 'huggingface', configured: true, source: 'env' });
    const { saveHfToken, clearHfToken } = await import('./apiImageVideo.js');

    expect(await saveHfToken('hf_example')).toEqual({ ok: true, hfTokenPresent: true, source: 'env' });
    expect(await clearHfToken()).toMatchObject({ ok: true, hfTokenPresent: true });
    expect(request.mock.calls.map(([path, init]) => [path, init.method, init.body])).toEqual([
      ['/settings/credentials/huggingface', 'PUT', JSON.stringify({ value: 'hf_example' })],
      ['/settings/credentials/huggingface', 'PUT', JSON.stringify({ value: '' })],
    ]);
  });

  it('maps the Civitai credential row back to the { hasKey, source } shape', async () => {
    const { setCivitaiAuth, clearCivitaiAuth } = await import('./apiImageVideo.js');
    request.mockResolvedValueOnce({ id: 'civitai', configured: true, source: 'settings' });
    expect(await setCivitaiAuth('example-key', { silent: true })).toEqual({ hasKey: true, source: 'settings' });
    request.mockResolvedValueOnce({ id: 'civitai', configured: true, source: 'env-file' });
    expect(await clearCivitaiAuth({ silent: true })).toEqual({ hasKey: true, source: 'env' });
    request.mockResolvedValueOnce({ id: 'civitai', configured: false, source: 'none' });
    expect(await clearCivitaiAuth()).toEqual({ hasKey: false, source: 'none' });
    expect(request.mock.calls[0][0]).toBe('/settings/credentials/civitai');
    expect(request.mock.calls[0][1]).toMatchObject({ method: 'PUT', silent: true });
  });
});
