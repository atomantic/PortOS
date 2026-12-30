/** Upload operator-selected references (an MP4 or gallery stills) over the Creative MCP multipart contract. */
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { probeVideoDuration, probeVideoStreamInfo, stripMediaContainerMetadata } from '../../lib/ffmpeg.js';
import { stripImageMetadataPreservingOrientation } from '../../lib/image/imageClean.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { pinnedHttpRequest } from '../../lib/pinnedHttpRequest.js';
import { buildPinnedLookup, resolvePublicHttpUrl } from '../../lib/safeUrlFetch.js';
import { RUNWAY_CREATIVE_UPLOAD_FILENAMES, RUNWAY_IMAGE_REFERENCE_MAX_BYTES } from '../../lib/runwayCreativeValidation.js';
import { z } from '../../lib/schema/index.js';
import { createSharedCopyDir, removeSharedCopyDir } from '../../lib/sharing/sharedCopies.js';
import { creativeError } from './client.js';

const maxPart = 64 * 1024 * 1024;
const videoRationale = 'Upload the MP4 the operator selected for a Runway soundtrack.';
const imageRationale = 'Upload a gallery still the operator selected as a Runway image reference.';
const initSchema = z.object({
  kind: z.literal('upload_initialized'), uploadId: z.string().min(1).max(512),
  numberOfParts: z.number().int().min(1).max(128), partSizeBytes: z.number().int().positive().optional(),
  uploadUrls: z.array(z.string().url()).max(128), uploadHeaders: z.record(z.string(), z.string()).optional(),
  mimeType: z.string().optional(),
});
const completeSchema = z.object({
  kind: z.literal('upload_complete'), assetUrl: z.string().url(), assetId: z.string().uuid().optional(),
});

function signedUploadUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || !/^(?:[a-z\d.-]+\.)?s3(?:[.-][a-z\d-]+)?\.amazonaws\.com$/.test(url.hostname)
    || url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256'
    || !/^[a-f\d]{64}$/i.test(url.searchParams.get('X-Amz-Signature') ?? '')) {
    throw creativeError('Runway did not return a supported private upload destination.');
  }
  return url;
}

const RUNWAY_HOSTS = ['.runwayml.com', '.runway.com'];
// Completed image and MP4 uploads may return an HTTPS CloudFront asset URL; it comes from complete_upload only, never from a caller.
const CLOUDFRONT_HOSTS = ['.cloudfront.net'];
function assetReference(raw, mimeType) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || ![...RUNWAY_HOSTS, ...(mimeType.startsWith('image/') || mimeType === 'video/mp4' ? CLOUDFRONT_HOSTS : [])].some(suffix => url.hostname.endsWith(suffix))) {
    throw creativeError('Runway did not return a supported reference asset.');
  }
  return url.href;
}

const unprepared = () => creativeError('PortOS could not remove the metadata from a reference, so it was not uploaded. No generation was started.', 'RUNWAY_CREATIVE_REFERENCE', 400);

/** Stage one already-cleaned reference; Runway sees only a generic filename and the declared type. */
async function stageCreativeFile(client, { size, read }, mimeType, rationale, readPayload) {
  const filename = RUNWAY_CREATIVE_UPLOAD_FILENAMES[mimeType];
  const initial = initSchema.safeParse(readPayload(await client.call('init_upload', {
    filename, fileSize: size, mimeType, rationale,
  })));
  if (!initial.success || (initial.data.mimeType !== undefined && initial.data.mimeType !== mimeType)) {
    throw creativeError('Runway did not initialize this reference upload.');
  }
  const { uploadUrls, numberOfParts, uploadHeaders = {}, uploadId, partSizeBytes = size } = initial.data;
  if (numberOfParts !== uploadUrls.length
    || numberOfParts !== Math.ceil(size / partSizeBytes)
    || Math.min(size, partSizeBytes) > maxPart
    || Object.entries(uploadHeaders).some(([name, value]) => name.toLowerCase() !== 'content-type' || value !== mimeType)) {
    throw creativeError('Runway returned an unsupported multipart upload configuration.');
  }
  const urls = uploadUrls.map(signedUploadUrl);
  const parts = [];
  for (const [index, url] of urls.entries()) {
    const offset = index * partSizeBytes;
    const length = Math.min(partSizeBytes, size - offset);
    const bytes = await read(offset, length);
    if (bytes.length !== length) throw creativeError('The reference file could not be read completely. No generation was started.');
    const resolved = await resolvePublicHttpUrl(url, { blockPrivate: true });
    if (!resolved.safe || !resolved.address) throw creativeError('Runway’s upload destination could not be verified.');
    const response = await pinnedHttpRequest(url.href, {
      method: 'PUT', lookup: buildPinnedLookup(resolved.address, resolved.family),
      headers: { 'Content-Type': mimeType, 'Content-Length': String(length), 'Accept-Encoding': 'identity' },
      body: bytes,
    }, 120_000).catch(() => null);
    await response?.body?.cancel().catch(() => {});
    const etag = response?.headers.get('etag')?.replace(/^"|"$/g, '');
    if (!response?.ok || !etag || !/^[a-z\d-]{1,128}$/i.test(etag)) throw creativeError('Runway did not receive the reference. No generation was started.');
    parts.push({ partNumber: index + 1, etag });
  }
  const result = completeSchema.safeParse(readPayload(await client.call('complete_upload', { uploadId, filename, mimeType, parts, rationale })));
  if (!result.success) throw creativeError('Runway could not finish the reference upload. No generation was started.');
  const { assetUrl, assetId } = result.data;
  return { url: assetReference(assetUrl, mimeType), ...(assetId ? { assetId } : {}) };
}

/** Stream the cleaned copy part by part rather than holding a whole video in memory. */
async function stageFromDisk(client, path, size, mimeType, rationale, readPayload) {
  const handle = await open(path, 'r');
  const read = async (offset, length) => {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, (await handle.read(bytes, 0, length, offset)).bytesRead);
  };
  try {
    return await stageCreativeFile(client, { size, read }, mimeType, rationale, readPayload);
  } finally {
    await handle.close();
  }
}

/**
 * The strip pass lets ffmpeg pick the demuxer. A leading `ftyp` atom makes that pick MP4/MOV (external references
 * stay off by default), so a playlist disguised as an MP4 cannot pull other local files into the upload.
 */
async function startsAsMp4(path) {
  const handle = await open(path, 'r');
  try {
    const header = Buffer.alloc(8);
    await handle.read(header, 0, header.length, 0);
    return header.toString('latin1', 4) === 'ftyp';
  } finally {
    await handle.close();
  }
}

export async function uploadCreativeReference(client, file, bounds, readPayload, rationale = videoRationale) {
  const inputOptions = ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0'];
  const [durationSeconds, video, isMp4] = await Promise.all([
    probeVideoDuration(file.path, { inputOptions }), probeVideoStreamInfo(file.path, { inputOptions }), startsAsMp4(file.path).catch(() => false),
  ]);
  if (!isMp4 || !video?.width || !(durationSeconds >= bounds.min && durationSeconds <= bounds.max)) {
    throw creativeError(`Choose a readable MP4 between ${bounds.min} and ${bounds.max} seconds. Split longer cuts into scenes.`, 'RUNWAY_CREATIVE_REFERENCE', 400);
  }
  const dir = await createSharedCopyDir();
  try {
    const cleanPath = join(dir, 'reference.mp4');
    // ffmpeg's error text names local paths, so it is replaced rather than surfaced.
    await stripMediaContainerMetadata(file.path, cleanPath, { kind: 'video' }).catch(() => { throw unprepared(); });
    const { size } = await stat(cleanPath);
    if (!size) throw unprepared();
    if (size > bounds.maxBytes) {
      throw creativeError(`This video is larger than the ${Math.floor(bounds.maxBytes / 1024 / 1024)} MiB Runway accepts.`, 'RUNWAY_CREATIVE_REFERENCE', 400);
    }
    const { url, assetId } = await stageFromDisk(client, cleanPath, size, 'video/mp4', rationale, readPayload);
    return { url, durationSeconds, ...(assetId ? { assetId } : {}) };
  } finally {
    await removeSharedCopyDir(dir);
  }
}

/**
 * The image stripper hands back unsupported and malformed input unchanged, so the result is read back: the bytes
 * must still be the declared type and carry no metadata block.
 */
async function cleanStill({ path, mimeType }) {
  const { default: sharp } = await import('sharp');
  const cleaned = await readFile(path).then(stripImageMetadataPreservingOrientation).catch(() => null);
  const left = cleaned && detectImageFormat(cleaned.data)?.mime === mimeType
    ? await sharp(cleaned.data).metadata().catch(() => null) : null;
  if (!left || left.exif || left.xmp || left.iptc) throw unprepared();
  if (cleaned.data.length > RUNWAY_IMAGE_REFERENCE_MAX_BYTES) {
    throw creativeError(`A still is larger than ${RUNWAY_IMAGE_REFERENCE_MAX_BYTES / 1024 / 1024} MiB. Choose a smaller still.`, 'RUNWAY_CREATIVE_REFERENCE', 400);
  }
  return { bytes: cleaned.data, mimeType };
}

/** Clean every gallery still, then stage each in order; one failure stops before the paid generation. */
export async function uploadCreativeImages(client, files, readPayload) {
  const stills = [];
  for (const file of files) stills.push(await cleanStill(file));
  const urls = [];
  for (const { bytes, mimeType } of stills) {
    const source = { size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) };
    urls.push((await stageCreativeFile(client, source, mimeType, imageRationale, readPayload)).url);
  }
  return urls;
}
