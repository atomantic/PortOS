import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { findFfmpeg } from '../lib/ffmpeg.js';
import { maintenance } from '../lib/maintenanceAdmission.js';

vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: vi.fn() }));
// The real check loads the install's persisted model catalog.
vi.mock('./runwayModelCatalog.js', () => ({ assertRunwayCatalogModel: async () => {} }));
const { fetchWithTimeout } = await import('../lib/fetchWithTimeout.js');
const { awaitRunwayTask, createRunwayTaskEntry, submitRunwayTask, uploadRunwayVideo } = await import('./runwayApi.js');

const ffmpeg = await findFfmpeg();
let dir;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'portos-runway-api-test-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('submitRunwayTask', () => {
  it('does not start a paid POST for a job canceled before submission', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(submitRunwayTask({ apiKey: 'k', endpoint: 'text_to_image', body: { model: 'gpt_image_2' }, signal: controller.signal })).rejects.toThrow();
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it.each([
    ['a lost response', () => { throw new Error('socket hang up'); }, { unsettled: true }],
    ['an HTTP 503', () => new Response('{}', { status: 503 }), { unsettled: true }],
    ['a success without a task id', () => new Response('{}'), { unsettled: true }],
    ['an HTTP 429', () => new Response('{}', { status: 429 }), { notRendered: true }],
    ['an HTTP 400', () => new Response('{}', { status: 400 }), {}],
  ])('reports what %s says about the paid task', async (_answer, answer, { unsettled = false, notRendered }) => {
    const mark = vi.spyOn(maintenance, 'markCurrentUnsettled');
    fetchWithTimeout.mockReset().mockImplementation(async () => answer());
    const error = await submitRunwayTask({ apiKey: 'k', endpoint: 'text_to_image', body: { model: 'gpt_image_2' } }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.notRendered).toBe(notRendered);
    expect(mark).toHaveBeenCalledTimes(unsettled ? 1 : 0);
    mark.mockRestore();
  });
});

describe('awaitRunwayTask', () => {
  it('gives up on a task Runway refuses to show, and cancels it once', async () => {
    const calls = [];
    fetchWithTimeout.mockReset().mockImplementation(async (_url, init) => {
      calls.push(init.method || 'GET');
      return { ok: init.method === 'DELETE', status: init.method === 'DELETE' ? 204 : 401, body: { cancel: async () => {} } };
    });
    const entry = createRunwayTaskEntry('k');
    entry.taskId = 'task-1';
    await expect(awaitRunwayTask({ entry, apiKey: 'k', deadline: Date.now() + 10_000, timeoutMs: 10_000, pollIntervalMs: 1 }))
      .resolves.toEqual({ outcome: 'failed', reason: expect.stringContaining('HTTP 401') });
    expect(calls).toEqual(['GET', 'GET', 'GET', 'DELETE']);
  });
});

describe.skipIf(!ffmpeg)('uploadRunwayVideo', () => {
  it('strips container/location/device metadata and original filename before uploading to Runway', async () => {
    const src = join(dir, 'private-home-video.mp4');
    execFileSync(ffmpeg, [
      '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.4:r=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-movflags', '+use_metadata_tags',
      '-metadata', 'location=+37.7749-122.4194/',
      '-metadata', 'com.apple.quicktime.make=SecretPhone',
      '-metadata', 'artist=PrivateName',
      '-y', src,
    ]);
    const originalBytes = await readFile(src);
    expect(originalBytes.includes(Buffer.from('SecretPhone'))).toBe(true);

    let registeredBody = null;
    let uploadedBytes = null;
    let uploadedFilename = null;
    fetchWithTimeout.mockReset().mockImplementation(async (url, init) => {
      if (url.endsWith('/v1/uploads')) {
        registeredBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            uploadUrl: 'https://storage.example/runway-upload',
            runwayUri: 'runway://ephemeral-123',
            fields: { key: 'val' },
          }),
        };
      }
      const file = init.body.get('file');
      uploadedFilename = file.name;
      uploadedBytes = Buffer.from(await file.arrayBuffer());
      return { ok: true, status: 204, body: { cancel: async () => {} } };
    });

    const uri = await uploadRunwayVideo({ apiKey: 'test-key', filePath: src });
    expect(uri).toBe('runway://ephemeral-123');
    expect(registeredBody).toEqual({ filename: 'upload.mp4', type: 'ephemeral' });
    expect(uploadedFilename).toBe('upload.mp4');
    expect(uploadedBytes.includes(Buffer.from('SecretPhone'))).toBe(false);
    expect(uploadedBytes.includes(Buffer.from('PrivateName'))).toBe(false);
    expect(uploadedBytes.includes(Buffer.from('37.7749'))).toBe(false);
    expect(await readFile(src)).toEqual(originalBytes);
  });

  it('fails closed without contacting Runway when the video cannot be stripped', async () => {
    const bad = join(dir, 'corrupt.mp4');
    await writeFile(bad, Buffer.alloc(1024, 0x41));
    fetchWithTimeout.mockReset();
    await expect(uploadRunwayVideo({ apiKey: 'test-key', filePath: bad })).rejects.toMatchObject({
      status: 500,
      code: 'MEDIA_METADATA_STRIP_FAILED',
    });
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });
});
