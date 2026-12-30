import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { uploadCreativeImages, uploadCreativeReference } from './referenceUpload.js';

const mocks = vi.hoisted(() => ({ duration: vi.fn(), put: vi.fn(), resolve: vi.fn(), strip: vi.fn() }));
vi.mock('../../lib/ffmpeg.js', () => ({
  probeVideoDuration: mocks.duration, probeVideoStreamInfo: async () => ({ width: 128 }), stripMediaContainerMetadata: mocks.strip,
}));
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
  // Stands in for ffmpeg on the fake clip; the real strip pass is exercised below.
  mocks.strip.mockImplementation(async (source, out) => { await copyFile(source, out); return out; });
  dir = await mkdtemp(join(tmpdir(), 'portos-runway-upload-test-'));
  const path = join(dir, 'cut.mp4');
  await writeFile(path, '0123ftyp8');
  file = { path, size: 9 };
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('sends only selected byte ranges to pinned destinations and completes with those part ETags', async () => {
  const client = mockClient();
  expect(await uploadCreativeReference(client, file, limits, x => x)).toEqual({ url: assetUrl, durationSeconds: 9.25 });
  expect(mocks.put.mock.calls.map(([raw, { body }]) => [raw, body.toString()])).toEqual([[url(1), '0123f'], [url(2), 'typ8']]);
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

const whole = { kind: 'upload_initialized', uploadId: 'fixture', numberOfParts: 1, uploadUrls: [url(1)] };
const stillClient = (assetUrls = [cdn], upload = whole) => {
  let next = 0;
  return { call: vi.fn(async name => (name === 'init_upload' ? upload : { kind: 'upload_complete', assetUrl: assetUrls[next++] })) };
};
const gps = { IFD0: { Make: 'FixtureCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 20/1 0/1' } };
const pixels = () => sharp({ create: { width: 8, height: 4, channels: 3, background: '#246' } });
async function still(format, { name = `still.${format}`, exif = gps, orientation } = {}) {
  let image = pixels().withExif(exif);
  if (orientation) image = image.withMetadata({ orientation });
  const bytes = await image.toFormat(format).toBuffer();
  const path = join(dir, name);
  await writeFile(path, bytes);
  return { path, size: bytes.length, filename: name, mimeType: `image/${format}` };
}

it('stages gallery stills in order under generic names and their own image types', async () => {
  const client = stillClient(['https://assets.runwayml.com/a.png', 'https://assets.runwayml.com/b.jpg']);
  const stills = [await still('png'), await still('jpeg')];
  expect(await uploadCreativeImages(client, stills, x => x)).toEqual(['https://assets.runwayml.com/a.png', 'https://assets.runwayml.com/b.jpg']);
  expect(client.call.mock.calls.filter(([name]) => name === 'init_upload').map(([, args]) => [args.filename, args.mimeType]))
    .toEqual([['portos-reference.png', 'image/png'], ['portos-reference.jpg', 'image/jpeg']]);
  expect(mocks.put.mock.calls.map(([, { headers }]) => headers['Content-Type'])).toEqual(['image/png', 'image/jpeg']);
  expect(mocks.duration).not.toHaveBeenCalled();
});

it.each([['png'], ['jpeg'], ['webp'], ['jpeg', 6]])('sends a %s still (orientation %s) without its EXIF GPS and declares the cleaned size', async (format, orientation) => {
  const source = await still(format, { orientation });
  expect((await sharp(source.path).metadata()).exif.length).toBeGreaterThan(0);
  const client = stillClient();
  await uploadCreativeImages(client, [source], x => x);
  const { body, headers } = mocks.put.mock.calls[0][1];
  const sent = await sharp(body).metadata();
  expect(sent.exif).toBeUndefined();
  expect(body.includes('FixtureCam')).toBe(false);
  expect([sent.width, sent.height]).toEqual(orientation ? [4, 8] : [8, 4]);
  expect(body.length).toBeLessThan(source.size + (orientation ? 1024 : 0));
  expect(client.call.mock.calls[0][1].fileSize).toBe(body.length);
  expect(headers['Content-Length']).toBe(String(body.length));
});

it('uploads no still when a later one cannot be cleaned', async () => {
  // A stray byte after the EXIF segment makes the lossless stripper hand the whole file back.
  const broken = await still('jpeg', { name: 'broken.jpg' });
  const bytes = await readFile(broken.path);
  const afterExif = 4 + bytes.readUInt16BE(4);
  await writeFile(broken.path, Buffer.concat([bytes.subarray(0, afterExif), Buffer.from([0]), bytes.subarray(afterExif)]));
  const client = stillClient();
  await expect(uploadCreativeImages(client, [await still('png'), broken], x => x)).rejects.toThrow('could not remove the metadata');
  await expect(uploadCreativeImages(client, [{ ...file, mimeType: 'image/png' }], x => x)).rejects.toThrow('could not remove the metadata');
  expect(client.call).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
});

it('stops before storing a still if Runway initializes a different file type', async () => {
  const client = stillClient([cdn], { ...whole, mimeType: 'video/mp4' });
  await expect(uploadCreativeImages(client, [await still('png')], x => x)).rejects.toThrow('did not initialize');
  expect(mocks.put).not.toHaveBeenCalled();
});

const single = { ...init, numberOfParts: 1, partSizeBytes: 9, uploadUrls: [url(1)] };
const complete = (assetUrl, assetId) => ({ call: vi.fn().mockResolvedValueOnce(single).mockResolvedValueOnce({ kind: 'upload_complete', assetUrl, ...(assetId ? { assetId } : {}) }) });
const cdn = 'https://d1example.cloudfront.net/still.png';

it('accepts a provider CloudFront asset URL for a still and never a lookalike host', async () => {
  const png = await still('png');
  expect(await uploadCreativeImages(stillClient(), [png], x => x)).toEqual([cdn]);
  await expect(uploadCreativeImages(stillClient(['https://d1example.cloudfront.net.example.net/still.png']), [png], x => x))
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

const stagedDir = () => dirname(mocks.strip.mock.calls[0][1]);

it('declares the stripped video size and removes the temporary copy', async () => {
  mocks.strip.mockImplementation(async (source, out) => { await writeFile(out, 'clean'); return out; });
  const client = mockClient(whole);
  await uploadCreativeReference(client, file, limits, x => x);
  expect(client.call.mock.calls[0][1].fileSize).toBe(5);
  expect(mocks.put.mock.calls[0][1].body.toString()).toBe('clean');
  expect(existsSync(stagedDir())).toBe(false);
});

it('uploads nothing and removes the temporary folder when the strip fails', async () => {
  mocks.strip.mockRejectedValue(new Error('ffmpeg failed'));
  const client = mockClient();
  await expect(uploadCreativeReference(client, file, limits, x => x)).rejects.toThrow('could not remove the metadata');
  expect(client.call).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
  expect(existsSync(stagedDir())).toBe(false);
});

it('rechecks the stripped size against the upload limit and cleans up after a failed PUT', async () => {
  const client = mockClient();
  await expect(uploadCreativeReference(client, file, { ...limits, maxBytes: 8 }, x => x)).rejects.toThrow('larger than');
  expect(client.call).not.toHaveBeenCalled();
  expect(existsSync(stagedDir())).toBe(false);
  mocks.strip.mockClear();
  mocks.put.mockResolvedValueOnce(new Response(null, { status: 500 }));
  await expect(uploadCreativeReference(client, file, limits, x => x)).rejects.toThrow('No generation was started');
  expect(existsSync(stagedDir())).toBe(false);
});

it('refuses a file that does not open as an MP4 before any strip', async () => {
  await writeFile(file.path, '#EXTM3U\nx');
  const client = mockClient();
  await expect(uploadCreativeReference(client, file, limits, x => x)).rejects.toThrow('Choose a readable MP4');
  expect(mocks.strip).not.toHaveBeenCalled();
  expect(client.call).not.toHaveBeenCalled();
});

const { findFfmpeg } = await vi.importActual('../../lib/ffmpeg.js');
const ffmpeg = await findFfmpeg();

it.skipIf(!ffmpeg)('keeps a clip’s filming location out of the uploaded bytes', async () => {
  const { stripMediaContainerMetadata } = await vi.importActual('../../lib/ffmpeg.js');
  mocks.strip.mockImplementation(stripMediaContainerMetadata);
  const place = '+12.3400+056.7800/';
  await promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-c:v', 'mpeg4',
    '-metadata', `location=${place}`, '-metadata', 'title=FixtureTitle', '-f', 'mov', '-y', file.path]);
  const source = await readFile(file.path);
  expect(source.includes(place)).toBe(true);
  const client = mockClient(whole);
  await uploadCreativeReference(client, { ...file, size: source.length }, limits, x => x);
  const { body } = mocks.put.mock.calls[0][1];
  expect(body.includes(place)).toBe(false);
  expect(body.includes('FixtureTitle')).toBe(false);
  expect(client.call.mock.calls[0][1].fileSize).toBe(body.length);
});
