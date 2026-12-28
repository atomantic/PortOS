import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: vi.fn() }));
vi.mock('../../lib/maintenanceAdmission.js', () => ({ maintenance: { markCurrentUnsettled: vi.fn() } }));
vi.mock('../../lib/ffmpeg.js', () => ({ stripMediaContainerMetadata: vi.fn() }));
const { stripMediaContainerMetadata } = await import('../../lib/ffmpeg.js');
const { fetchWithTimeout } = await import('../../lib/fetchWithTimeout.js');
const { maintenance } = await import('../../lib/maintenanceAdmission.js');
const { awaitVivixVideoJob, createVivixJobEntry, resolveVivixApiKey, submitVivixAvatarJob, submitVivixVideoJob, uploadVivixAudio, uploadVivixFile, vivixGet } = await import('./vivixApi.js');

const json = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });

beforeEach(() => {
  fetchWithTimeout.mockReset();
  maintenance.markCurrentUnsettled.mockReset();
  stripMediaContainerMetadata.mockReset().mockImplementation((_from, to) => writeFile(to, 'stripped'));
});

describe('resolveVivixApiKey', () => {
  it('prefers the stored key over the env var', () => {
    vi.stubEnv('VIVIX_API_KEY', 'env-key');
    expect(resolveVivixApiKey({ videoGen: { vivix: { apiKey: ' stored ' } } })).toBe('stored');
    expect(resolveVivixApiKey({})).toBe('env-key');
    vi.unstubAllEnvs();
  });
});

describe('vivixGet', () => {
  it('unwraps the envelope and names a nonzero code with its remedy', async () => {
    fetchWithTimeout.mockResolvedValueOnce(json(200, { code: 0, message: 'ok', data: { models: [] } }));
    await expect(vivixGet({ apiKey: 'k', path: '/v1/models' })).resolves.toEqual({ models: [] });
    expect(fetchWithTimeout.mock.calls[0][1].headers.Authorization).toBe('Bearer k');
    fetchWithTimeout.mockResolvedValueOnce(json(402, { code: 10005, message: 'Insufficient credits', data: null }));
    await expect(vivixGet({ apiKey: 'k', path: '/v1/balance' })).rejects.toThrow(/code 10005: not enough credits on this ledger/);
  });
});

describe('awaitVivixVideoJob', () => {
  const poll = () => awaitVivixVideoJob({
    entry: createVivixJobEntry('k'), apiKey: 'k', jobId: 'j1', deadline: Date.now() + 10_000, timeoutMs: 10_000, pollIntervalMs: 1,
  });

  it('waits out an outage but gives up on a job Vivix refuses to show', async () => {
    const unreadable = { ok: true, status: 200, json: async () => { throw new TypeError('terminated'); } };
    fetchWithTimeout
      .mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(json(502, null)).mockResolvedValueOnce(unreadable)
      .mockResolvedValueOnce(json(200, { code: 0, data: { status: 'succeeded', video_url: 'https://cdn.example/v.mp4' } }));
    await expect(poll()).resolves.toEqual({ outcome: 'completed', outputUrl: 'https://cdn.example/v.mp4' });
    fetchWithTimeout.mockReset().mockResolvedValue(json(404, { code: 10011, message: 'job not found' }));
    await expect(poll()).resolves.toEqual({ outcome: 'failed', reason: expect.stringContaining('HTTP 404') });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
  });
});

describe.each([['W1.2', submitVivixVideoJob], ['A1', submitVivixAvatarJob]])('a paid %s submit', (_model, submit) => {
  it.each([
    ['a lost response', () => { throw new Error('socket hang up'); }, 'socket hang up', { unsettled: true }],
    ['an HTTP 503', () => json(503, null), 'HTTP 503', { unsettled: true }],
    ['a success without an id', () => json(200, { code: 0, data: {} }), 'HTTP 200', { unsettled: true }],
    ['an HTTP 429', () => json(429, null), 'HTTP 429', { notRendered: true }],
    ['an HTTP 400', () => json(400, { code: 20004, message: 'keyframes cannot mix with refs' }), 'HTTP 400 — code 20004: keyframes', {}],
  ])('reports what %s says about the render', async (_answer, answer, message, { unsettled = false, notRendered }) => {
    fetchWithTimeout.mockImplementationOnce(async () => answer());
    const error = await submit({ apiKey: 'k', body: {} }).catch((err) => err);
    expect(error.message).toContain(message);
    expect(error.notRendered).toBe(notRendered);
    expect(maintenance.markCurrentUnsettled).toHaveBeenCalledTimes(unsettled ? 1 : 0);
  });
});

describe('submitVivixVideoJob', () => {
  it('returns the job id', async () => {
    fetchWithTimeout.mockResolvedValueOnce(json(200, { code: 0, data: { results: [{ job_id: 'j1' }] } }));
    await expect(submitVivixVideoJob({ apiKey: 'k', body: { model: 'vivix-w1.2', jobs: [] } })).resolves.toEqual({ jobId: 'j1' });
  });
});

describe('submitVivixAvatarJob', () => {
  it('treats a nonzero data.error_code on HTTP 200 as a refusal', async () => {
    fetchWithTimeout.mockResolvedValueOnce(json(200, { code: 0, data: { video_id: '', error_code: 10005, message: 'no credits' } }));
    await expect(submitVivixAvatarJob({ apiKey: 'k', body: {} })).rejects.toThrow(/code 10005/);
    fetchWithTimeout.mockResolvedValueOnce(json(200, { code: 0, data: { video_id: 'v1', error_code: 0 } }));
    await expect(submitVivixAvatarJob({ apiKey: 'k', body: {} })).resolves.toEqual({ videoId: 'v1' });
  });
});

describe('uploadVivixFile', () => {
  it('refuses a file over 10 MB before any request', async () => {
    await expect(uploadVivixFile({ apiKey: 'k', kind: 'audios', bytes: Buffer.alloc(11 * 1024 * 1024), contentType: 'audio/wav', filename: 'a.wav' }))
      .rejects.toThrow(/up to 10 MB/);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('accepts only an https url back', async () => {
    fetchWithTimeout.mockResolvedValueOnce(json(200, { code: 0, data: { url: 'http://insecure' } }));
    await expect(uploadVivixFile({ apiKey: 'k', kind: 'images', bytes: Buffer.from('x'), contentType: 'image/png', filename: 'r.png' })).rejects.toThrow(/upload failed/);
  });
});

describe('uploadVivixAudio', () => {
  it('names the upload by its bytes, not its temp path, and refuses other formats', async () => {
    fetchWithTimeout.mockResolvedValue(json(200, { code: 0, data: { url: 'https://cdn.example/a' } }));
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(20)]);
    await expect(uploadVivixAudio({ apiKey: 'k', bytes: mp3, name: 'voice' })).resolves.toBe('https://cdn.example/a');
    expect(fetchWithTimeout.mock.calls[0][1].body.get('file').type).toBe('audio/mpeg');
    expect(fetchWithTimeout.mock.calls[0][1].body.get('file').name).toBe('voice.mp3');
    await expect(uploadVivixAudio({ apiKey: 'k', bytes: Buffer.from('OggS0000000000000000') })).rejects.toThrow(/WAV, MP3 or M4A/);
  });

  it('uploads only the stripped bytes, from owner-only temp files it then removes', async () => {
    fetchWithTimeout.mockResolvedValue(json(200, { code: 0, data: { url: 'https://cdn.example/a' } }));
    let dir;
    stripMediaContainerMetadata.mockImplementationOnce(async (from, to, options) => {
      dir = dirname(from);
      expect(options).toMatchObject({ kind: 'audio' });
      expect(await readFile(from, 'utf8')).toBe('ID3-example-private-tags');
      if (process.platform !== 'win32') {
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
        expect((await stat(from)).mode & 0o777).toBe(0o600);
      }
      await writeFile(to, 'stripped');
    });
    await uploadVivixAudio({ apiKey: 'k', bytes: Buffer.from('ID3-example-private-tags') });
    await expect(fetchWithTimeout.mock.calls[0][1].body.get('file').text()).resolves.toBe('stripped');
    expect(existsSync(dir)).toBe(false);
  });

  it('uploads nothing when stripping fails, and still removes its temp dir', async () => {
    let dir;
    stripMediaContainerMetadata.mockImplementationOnce(async (from) => {
      dir = dirname(from);
      throw new Error('strip failed');
    });
    await expect(uploadVivixAudio({ apiKey: 'k', bytes: Buffer.from('ID3-example-private-tags') })).rejects.toThrow('strip failed');
    expect(fetchWithTimeout).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
  });
});
