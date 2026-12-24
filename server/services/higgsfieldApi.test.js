import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';

vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: vi.fn() }));
vi.mock('../lib/maintenanceAdmission.js', () => ({ maintenance: { markCurrentUnsettled: vi.fn() } }));
const { fetchWithTimeout } = await import('../lib/fetchWithTimeout.js');
const { maintenance } = await import('../lib/maintenanceAdmission.js');
const {
  awaitHiggsfieldRequest, createHiggsfieldRequestEntry, submitHiggsfieldRequest, uploadHiggsfieldFile, uploadHiggsfieldImage,
} = await import('./higgsfieldApi.js');

const json = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload, body: { cancel: async () => {} } });

beforeEach(() => {
  fetchWithTimeout.mockReset();
  maintenance.markCurrentUnsettled.mockReset();
});

describe('submitHiggsfieldRequest', () => {
  it('sends the key and an idempotency key, and returns the queue handles', async () => {
    fetchWithTimeout.mockResolvedValueOnce(json(200, { status: 'queued', request_id: 'r1', status_url: 'https://api.higgsfield.ai/requests/r1/status' }));
    const out = await submitHiggsfieldRequest({ apiKey: 'id:secret', endpoint: 'bytedance/seedance-2.5/text-to-video', body: { prompt: 'p' } });
    const [url, init] = fetchWithTimeout.mock.calls[0];
    expect(url).toBe('https://api.higgsfield.ai/bytedance/seedance-2.5/text-to-video');
    expect(init.headers.Authorization).toBe('Key id:secret');
    expect(init.headers['Idempotency-Key']).toMatch(/[0-9a-f-]{36}/);
    expect(out).toEqual({ requestId: 'r1', statusUrl: 'https://api.higgsfield.ai/requests/r1/status', cancelUrl: 'https://api.higgsfield.ai/requests/r1/cancel' });
  });

  it.each([
    ['a lost response', () => { throw new Error('socket hang up'); }, 'socket hang up', { unsettled: true }],
    ['an HTTP 503', () => json(503, {}), 'HTTP 503', { unsettled: true }],
    ['a success without a request id', () => json(200, {}), 'HTTP 200', { unsettled: true }],
    ['an HTTP 429', () => json(429, {}), 'HTTP 429', { notRendered: true }],
    ['an HTTP 422', () => json(422, { detail: [{ loc: ['body', 'duration'], msg: 'too long' }] }), 'HTTP 422 — duration: too long', {}],
  ])('reports what %s says about the paid request', async (_answer, answer, message, { unsettled = false, notRendered }) => {
    fetchWithTimeout.mockImplementationOnce(async () => answer());
    const error = await submitHiggsfieldRequest({ apiKey: 'k', endpoint: 'e', body: {} }).catch((err) => err);
    expect(error.message).toContain(message);
    expect(error.notRendered).toBe(notRendered);
    expect(maintenance.markCurrentUnsettled).toHaveBeenCalledTimes(unsettled ? 1 : 0);
  });
});

describe('uploadHiggsfieldFile', () => {
  it('puts the bytes to the signed URL without the API key', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(json(200, { public_url: 'https://cdn.example.com/a.png', upload_url: 'https://upload.example.com/a', upload_headers: { 'x-amz-acl': 'public-read' } }))
      .mockResolvedValueOnce(json(200, {}));
    const url = await uploadHiggsfieldFile({ apiKey: 'k', bytes: Buffer.from('x'), contentType: 'image/png' });
    expect(url).toBe('https://cdn.example.com/a.png');
    const [, put] = fetchWithTimeout.mock.calls[1];
    expect(put.method).toBe('PUT');
    expect(put.headers).toEqual({ 'Content-Type': 'image/png', 'x-amz-acl': 'public-read' });
  });

  const target = { public_url: 'https://cdn.example.com/a.png', upload_url: 'https://upload.example.com/a' };
  it.each([
    ['is refused', json(429, target), 'HTTP 429'],
    ['has no upload URL', json(200, { public_url: target.public_url }), 'HTTP 200'],
    ['has no public URL', json(200, { upload_url: target.upload_url }), 'HTTP 200'],
  ])('sends no picture when the upload request %s', async (_answer, answer, status) => {
    fetchWithTimeout.mockResolvedValueOnce(answer).mockResolvedValueOnce(json(200, {}));
    await expect(uploadHiggsfieldFile({ apiKey: 'k', bytes: Buffer.from('x'), contentType: 'image/png' })).rejects.toMatchObject({
      message: `Higgsfield upload could not start: ${status}`, code: 'HIGGSFIELD_UPLOAD_FAILED',
    });
    expect(fetchWithTimeout).toHaveBeenCalledOnce();
  });

  it('rejects a picture the storage refuses with its HTTP status', async () => {
    fetchWithTimeout.mockResolvedValueOnce(json(200, target)).mockResolvedValueOnce(json(403, {}));
    await expect(uploadHiggsfieldFile({ apiKey: 'k', bytes: Buffer.from('x'), contentType: 'image/png' })).rejects.toMatchObject({
      message: 'Higgsfield upload failed: HTTP 403', code: 'HIGGSFIELD_UPLOAD_FAILED',
    });
  });
});

describe('uploadHiggsfieldImage', () => {
  it('uploads upright JPEG pixels and leaves EXIF out of the signed upload', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(json(200, { public_url: 'https://cdn.example.com/portrait.jpg', upload_url: 'https://upload.example.com/portrait' }))
      .mockResolvedValueOnce(json(200, {}));
    const bytes = await sharp({ create: { width: 96, height: 64, channels: 3, background: 'orange' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    await expect(uploadHiggsfieldImage({ apiKey: 'k', bytes })).resolves.toBe('https://cdn.example.com/portrait.jpg');
    const [, put] = fetchWithTimeout.mock.calls[1];
    expect(put.headers['Content-Type']).toBe('image/jpeg');
    const meta = await sharp(put.body).metadata();
    expect(meta).toMatchObject({ width: 64, height: 96 });
    expect(meta).not.toHaveProperty('exif');
  });
});

describe('awaitHiggsfieldRequest', () => {
  const poll = (entry, overrides = {}) => awaitHiggsfieldRequest({
    entry, apiKey: 'k', statusUrl: 'https://api.higgsfield.ai/requests/r1/status', kind: 'video',
    deadline: Date.now() + 10_000, timeoutMs: 10_000, pollIntervalMs: 1, ...overrides,
  });

  it('rides out a transient status failure and returns the output URL', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValueOnce(json(200, { status: 'in_progress' }))
      .mockResolvedValueOnce(json(200, { status: 'completed', video: { url: 'https://cdn.example.com/v.mp4' } }));
    const onStatus = vi.fn();
    const out = await poll(createHiggsfieldRequestEntry('k'), { onStatus });
    expect(out).toEqual({ outcome: 'completed', outputUrl: 'https://cdn.example.com/v.mp4' });
    expect(onStatus).toHaveBeenCalledWith('in_progress');
  });

  it('gives up on a status check Higgsfield refuses for good', async () => {
    fetchWithTimeout.mockResolvedValue(json(401, {}));
    expect(await poll(createHiggsfieldRequestEntry('k'))).toEqual({
      outcome: 'failed', reason: expect.stringMatching(/^Higgsfield status checks failed 3 times in a row: Higgsfield status check failed: HTTP 401\./),
    });
  });

  it('reports moderation and failure reasons', async () => {
    fetchWithTimeout.mockResolvedValueOnce(json(200, { status: 'nsfw' }));
    expect(await poll(createHiggsfieldRequestEntry('k'))).toEqual({ outcome: 'failed', reason: 'Higgsfield moderation rejected the output (nsfw)' });
    fetchWithTimeout.mockResolvedValueOnce(json(200, { status: 'failed', error: 'bad frame' }));
    expect((await poll(createHiggsfieldRequestEntry('k'))).reason).toBe('Higgsfield render failed: bad frame');
  });

  it('cancels a still-queued request once when the local job is aborted, and marks it unsettled', async () => {
    const entry = createHiggsfieldRequestEntry('k');
    entry.cancelUrl = 'https://api.higgsfield.ai/requests/r1/cancel';
    entry.aborted = true;
    fetchWithTimeout.mockResolvedValueOnce(json(202, {}));
    expect(await poll(entry)).toEqual({ outcome: 'canceled' });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(fetchWithTimeout.mock.calls[0][0]).toBe('https://api.higgsfield.ai/requests/r1/cancel');
    expect(maintenance.markCurrentUnsettled).toHaveBeenCalled();
  });
});
