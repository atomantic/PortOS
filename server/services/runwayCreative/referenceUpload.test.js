import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { uploadCreativeImages, uploadCreativeReference } from './referenceUpload.js';

const mocks = vi.hoisted(() => ({ duration: vi.fn(), put: vi.fn(), resolve: vi.fn() }));
vi.mock('../../lib/ffmpeg.js', () => ({ probeVideoDuration: mocks.duration, probeVideoStreamInfo: async () => ({ width: 128 }) }));
vi.mock('../../lib/safeUrlFetch.js', () => ({ buildPinnedLookup: () => 'pinned-lookup', resolvePublicHttpUrl: mocks.resolve }));
vi.mock('../../lib/pinnedHttpRequest.js', () => ({ pinnedHttpRequest: mocks.put }));

const assetUrl = 'https://assets.runwayml.com/reference.mp4';
const url = index => `https://test.s3.us-east-1.amazonaws.com/file?partNumber=${index}&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${'0'.repeat(64)}`;
const init = { kind: 'upload_initialized', uploadId: 'fixture', numberOfParts: 2, partSizeBytes: 5, uploadUrls: [url(1), url(2)] };
const limits = { min: 4, max: 360 };
const mockClient = (upload = init) => ({ call: vi.fn().mockResolvedValueOnce(upload).mockResolvedValueOnce({ kind: 'upload_complete', assetUrl }) });
let dir;
let file;
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.duration.mockResolvedValue(9.25);
  mocks.resolve.mockResolvedValue({ safe: true, address: '192.0.2.1', family: 4 });
  mocks.put.mockImplementation(async raw => new Response(null, { headers: { etag: `"etag-${new URL(raw).searchParams.get('partNumber')}"` } }));
  dir = await mkdtemp(join(tmpdir(), 'portos-runway-upload-test-'));
  const path = join(dir, 'cut.mp4');
  await writeFile(path, '012345678');
  file = { path, size: 9 };
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('sends only selected byte ranges to pinned destinations and completes with those part ETags', async () => {
  const client = mockClient();
  expect(await uploadCreativeReference(client, file, limits, x => x)).toEqual({ url: assetUrl, durationSeconds: 9.25 });
  expect(mocks.put.mock.calls.map(([raw, { body }]) => [raw, body.toString()])).toEqual([[url(1), '01234'], [url(2), '5678']]);
  expect(mocks.put.mock.calls[0][1]).toMatchObject({
    method: 'PUT', headers: { 'Content-Length': '5', 'Content-Type': 'video/mp4' }, lookup: 'pinned-lookup',
  });
  expect(client.call.mock.calls[1]).toEqual(['complete_upload', expect.objectContaining({
    uploadId: 'fixture', parts: [{ partNumber: 1, etag: 'etag-1' }, { partNumber: 2, etag: 'etag-2' }],
  })]);
});

it('does not transfer any bytes if a destination is not a signed S3 URL', async () => {
  const client = mockClient({ ...init, uploadUrls: [url(1), 'https://s3.us-east-1.amazonaws.com.example.net/myasset'] });
  await expect(uploadCreativeReference(client, file, limits, x => x)).rejects.toThrow('private upload destination');
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
});

it('disallows an unverified DNS result and never forwards OAuth', async () => {
  mocks.resolve.mockResolvedValueOnce({ safe: false });
  await expect(uploadCreativeReference(mockClient(), file, limits, x => x)).rejects.toThrow('could not be verified');
  expect(mocks.resolve).toHaveBeenCalledWith(expect.any(URL), { blockPrivate: true });
  expect(mocks.put).not.toHaveBeenCalled();
});

it('does not finalize an upload after a redirect or missing ETag', async () => {
  mocks.put.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: 'https://example.net/' } }));
  const client = mockClient();
  await expect(uploadCreativeReference(client, file, limits, x => x)).rejects.toThrow('No generation was started');
  expect(client.call.mock.calls.map(([name]) => name)).toEqual(['init_upload']);
});

it('checks clip duration before asking Runway for storage', async () => {
  const client = mockClient();
  mocks.duration.mockResolvedValueOnce(361);
  await expect(uploadCreativeReference(client, file, limits, x => x)).rejects.toThrow('Split longer cuts into scenes');
  expect(client.call).not.toHaveBeenCalled();
});

it('stages gallery stills in order under generic names and their own image types', async () => {
  const single = { ...init, numberOfParts: 1, partSizeBytes: 9, uploadUrls: [url(1)] };
  const client = { call: vi.fn()
    .mockResolvedValueOnce(single).mockResolvedValueOnce({ kind: 'upload_complete', assetUrl: 'https://assets.runwayml.com/a.png' })
    .mockResolvedValueOnce(single).mockResolvedValueOnce({ kind: 'upload_complete', assetUrl: 'https://assets.runwayml.com/b.jpg' }) };
  const stills = [{ ...file, filename: 'previz.png', mimeType: 'image/png' }, { ...file, filename: 'cast.jpg', mimeType: 'image/jpeg' }];
  expect(await uploadCreativeImages(client, stills, x => x)).toEqual(['https://assets.runwayml.com/a.png', 'https://assets.runwayml.com/b.jpg']);
  expect(client.call.mock.calls.filter(([name]) => name === 'init_upload').map(([, args]) => [args.filename, args.mimeType]))
    .toEqual([['portos-reference.png', 'image/png'], ['portos-reference.jpg', 'image/jpeg']]);
  expect(mocks.put.mock.calls.map(([, { headers }]) => headers['Content-Type'])).toEqual(['image/png', 'image/jpeg']);
  expect(mocks.duration).not.toHaveBeenCalled();
});

it('stops before storing a still if Runway initializes a different file type', async () => {
  const client = mockClient({ ...init, mimeType: 'video/mp4' });
  await expect(uploadCreativeImages(client, [{ ...file, mimeType: 'image/png' }], x => x)).rejects.toThrow('did not initialize');
  expect(mocks.put).not.toHaveBeenCalled();
});

const single = { ...init, numberOfParts: 1, partSizeBytes: 9, uploadUrls: [url(1)] };
const complete = (assetUrl, assetId) => ({ call: vi.fn().mockResolvedValueOnce(single).mockResolvedValueOnce({ kind: 'upload_complete', assetUrl, ...(assetId ? { assetId } : {}) }) });
const cdn = 'https://d1example.cloudfront.net/still.png';

it('accepts a provider CloudFront asset URL for a still and never a lookalike host', async () => {
  expect(await uploadCreativeImages(complete(cdn), [{ ...file, mimeType: 'image/png' }], x => x)).toEqual([cdn]);
  await expect(uploadCreativeImages(complete('https://d1example.cloudfront.net.example.net/still.png'), [{ ...file, mimeType: 'image/png' }], x => x))
    .rejects.toThrow('supported reference asset');
});

it('accepts a completed CloudFront MP4 with its duration and asset identity, and still accepts Runway hosts', async () => {
  const mp4 = 'https://d1example.cloudfront.net/ref.mp4';
  const assetId = '3f2b8c1e-6a4d-4e8b-9c1d-0a1b2c3d4e5f';
  expect(await uploadCreativeReference(complete(mp4, assetId), file, limits, x => x)).toEqual({ url: mp4, durationSeconds: 9.25, assetId });
  expect(await uploadCreativeReference(complete(assetUrl), file, limits, x => x)).toEqual({ url: assetUrl, durationSeconds: 9.25 });
});

it.each([
  'https://d1example.cloudfront.net.example.net/ref.mp4',
  'https://evilcloudfront.net/ref.mp4',
  'https://user:pw@d1example.cloudfront.net/ref.mp4',
  'http://d1example.cloudfront.net/ref.mp4',
  'https://d1example.cloudfront.net:8443/ref.mp4',
  'https://d1example.cloudfront.net/ref.mp4#frag',
])('rejects the unsupported MP4 asset %s without any generation call', async bad => {
  const client = complete(bad);
  await expect(uploadCreativeReference(client, file, limits, x => x)).rejects.toThrow('supported reference asset');
  expect(client.call.mock.calls.map(([name]) => name)).toEqual(['init_upload', 'complete_upload']);
});
