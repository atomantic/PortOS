/** Upload operator-selected references (an MP4 or gallery stills) over the Creative MCP multipart contract. */
import { open } from 'node:fs/promises';
import { probeVideoDuration, probeVideoStreamInfo } from '../../lib/ffmpeg.js';
import { pinnedHttpRequest } from '../../lib/pinnedHttpRequest.js';
import { buildPinnedLookup, resolvePublicHttpUrl } from '../../lib/safeUrlFetch.js';
import { RUNWAY_CREATIVE_UPLOAD_FILENAMES } from '../../lib/runwayCreativeValidation.js';
import { z } from '../../lib/schema/index.js';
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

/** Stage one local file; Runway sees only a generic filename and the declared type. */
async function stageCreativeFile(client, file, mimeType, rationale, readPayload) {
  const filename = RUNWAY_CREATIVE_UPLOAD_FILENAMES[mimeType];
  const initial = initSchema.safeParse(readPayload(await client.call('init_upload', {
    filename, fileSize: file.size, mimeType, rationale,
  })));
  if (!initial.success || (initial.data.mimeType !== undefined && initial.data.mimeType !== mimeType)) {
    throw creativeError('Runway did not initialize this reference upload.');
  }
  const { uploadUrls, numberOfParts, uploadHeaders = {}, uploadId, partSizeBytes = file.size } = initial.data;
  if (numberOfParts !== uploadUrls.length
    || numberOfParts !== Math.ceil(file.size / partSizeBytes)
    || Math.min(file.size, partSizeBytes) > maxPart
    || Object.entries(uploadHeaders).some(([name, value]) => name.toLowerCase() !== 'content-type' || value !== mimeType)) {
    throw creativeError('Runway returned an unsupported multipart upload configuration.');
  }
  const urls = uploadUrls.map(signedUploadUrl);
  const parts = [];
  const handle = await open(file.path, 'r');
  try {
    for (const [index, url] of urls.entries()) {
      const offset = index * partSizeBytes;
      const length = Math.min(partSizeBytes, file.size - offset);
      const bytes = Buffer.alloc(length);
      if ((await handle.read(bytes, 0, length, offset)).bytesRead !== length) {
        throw creativeError('The reference file could not be read completely. No generation was started.');
      }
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
  } finally {
    await handle.close();
  }
  const result = completeSchema.safeParse(readPayload(await client.call('complete_upload', { uploadId, filename, mimeType, parts, rationale })));
  if (!result.success) throw creativeError('Runway could not finish the reference upload. No generation was started.');
  const { assetUrl, assetId } = result.data;
  return { url: assetReference(assetUrl, mimeType), ...(assetId ? { assetId } : {}) };
}

export async function uploadCreativeReference(client, file, bounds, readPayload, rationale = videoRationale) {
  const inputOptions = ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0'];
  const [durationSeconds, video] = await Promise.all([
    probeVideoDuration(file.path, { inputOptions }), probeVideoStreamInfo(file.path, { inputOptions }),
  ]);
  if (!video?.width || !(durationSeconds >= bounds.min && durationSeconds <= bounds.max)) {
    throw creativeError(`Choose a readable MP4 between ${bounds.min} and ${bounds.max} seconds. Split longer cuts into scenes.`, 'RUNWAY_CREATIVE_REFERENCE', 400);
  }
  const { url, assetId } = await stageCreativeFile(client, file, 'video/mp4', rationale, readPayload);
  return { url, durationSeconds, ...(assetId ? { assetId } : {}) };
}

/** Stage each checked gallery still in order; one failure stops before the paid generation. */
export async function uploadCreativeImages(client, files, readPayload) {
  const urls = [];
  for (const file of files) urls.push((await stageCreativeFile(client, file, file.mimeType, imageRationale, readPayload)).url);
  return urls;
}
