/** Upload one explicitly selected MP4 over the Creative MCP multipart contract. */
import { open } from 'node:fs/promises';
import { probeVideoDuration, probeVideoStreamInfo } from '../../lib/ffmpeg.js';
import { pinnedHttpRequest } from '../../lib/pinnedHttpRequest.js';
import { buildPinnedLookup, resolvePublicHttpUrl } from '../../lib/safeUrlFetch.js';
import { z } from '../../lib/schema/index.js';
import { creativeError } from './client.js';

const mimeType = 'video/mp4';
const filename = 'portos-reference.mp4';
const maxPart = 64 * 1024 * 1024;
const rationale = 'Upload the MP4 the operator selected for a Runway soundtrack.';
const initSchema = z.object({
  kind: z.literal('upload_initialized'), uploadId: z.string().min(1).max(512),
  numberOfParts: z.number().int().min(1).max(128), partSizeBytes: z.number().int().positive().optional(),
  uploadUrls: z.array(z.string().url()).max(128), uploadHeaders: z.record(z.string(), z.string()).optional(),
  mimeType: z.literal(mimeType).optional(),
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

function assetReference(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || !['.runwayml.com', '.runway.com'].some(suffix => url.hostname.endsWith(suffix))) {
    throw creativeError('Runway did not return a supported reference asset.');
  }
  return url.href;
}

export async function uploadCreativeReference(client, file, bounds, readPayload) {
  const inputOptions = ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0'];
  const [durationSeconds, video] = await Promise.all([
    probeVideoDuration(file.path, { inputOptions }), probeVideoStreamInfo(file.path, { inputOptions }),
  ]);
  if (!video?.width || !(durationSeconds >= bounds.min && durationSeconds <= bounds.max)) {
    throw creativeError(`Choose a readable MP4 between ${bounds.min} and ${bounds.max} seconds. Split longer cuts into scenes.`, 'RUNWAY_CREATIVE_REFERENCE', 400);
  }
  const initial = initSchema.safeParse(readPayload(await client.call('init_upload', {
    filename, fileSize: file.size, mimeType, rationale,
  })));
  if (!initial.success) throw creativeError('Runway did not initialize this reference upload.');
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
        throw creativeError('The video could not be read completely.');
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
      if (!response?.ok || !etag || !/^[a-z\d-]{1,128}$/i.test(etag)) throw creativeError('Runway did not receive the video reference. No generation was started.');
      parts.push({ partNumber: index + 1, etag });
    }
  } finally {
    await handle.close();
  }
  const result = completeSchema.safeParse(readPayload(await client.call('complete_upload', { uploadId, filename, mimeType, parts, rationale })));
  if (!result.success) throw creativeError('Runway could not finish the video upload. No generation was started.');
  const { assetUrl, assetId } = result.data;
  return { url: assetReference(assetUrl), durationSeconds, ...(assetId ? { assetId } : {}) };
}
