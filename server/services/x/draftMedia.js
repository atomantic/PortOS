/** Validate and hydrate local PortOS gallery image and video references attached to X drafts. */

import { open, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { isSafeFilename, resolveContainedRegularFile } from '../../lib/pathSafety.js';
import { ServerError } from '../../lib/errorHandler.js';
import { X_DRAFT_ALT_TEXT_MAX, X_DRAFT_IMAGE_EXTENSIONS, X_DRAFT_VIDEO_EXTENSIONS } from '../../lib/xValidation.js';

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
});

const HEADER_READ_BYTES = 65_536;
const imageAltText = (value) => typeof value === 'string' && value.trim() && !value.includes('\0') && value.trim().length <= X_DRAFT_ALT_TEXT_MAX ? value.trim() : null;
const positiveNumber = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);
const positiveInt = (value) => (Number.isInteger(value) && value > 0 ? value : null);
const mimeTypeFor = (filename, fallback) => MIME_BY_EXT[extname(String(filename || '')).toLowerCase()] || fallback;

function parsePngDimensions(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseGifDimensions(buf) {
  if (buf.length < 10) return null;
  const header = buf.toString('ascii', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseWebpDimensions(buf) {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buf.length) break;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && length >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

async function readImageHeaderDimensions(filePath) {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buf = Buffer.allocUnsafe(HEADER_READ_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEADER_READ_BYTES, 0);
    const slice = buf.subarray(0, bytesRead);
    return parsePngDimensions(slice)
      || parseJpegDimensions(slice)
      || parseGifDimensions(slice)
      || parseWebpDimensions(slice);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readImageSidecar(filename) {
  const stem = filename.replace(/\.[^.]+$/, '');
  for (const candidate of [`${stem}.json`, `${filename}.metadata.json`]) {
    const parsed = await readJSONFile(join(PATHS.images, candidate), null, { logError: false });
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }
  return null;
}

async function loadVideoHistoryMap() {
  const rows = await readJSONFile(join(PATHS.data, 'video-history.json'), [], { logError: false });
  const map = new Map();
  if (!Array.isArray(rows)) return map;
  for (const row of rows) {
    if (typeof row?.id === 'string' && row.id && !map.has(row.id)) map.set(row.id, row);
  }
  return map;
}

/**
 * Verify every requested attachment resolves to a real, supported local gallery
 * image or video history clip and return the compact stored reference records.
 */
export async function validateDraftAttachments(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const needsVideos = attachments.some((item) => item?.kind === 'video');
  const videoById = needsVideos ? await loadVideoHistoryMap() : null;
  const normalized = [];

  for (const item of attachments) {
    if (item.kind === 'image') {
      if (!isSafeFilename(item.ref, X_DRAFT_IMAGE_EXTENSIONS)) {
        throw new ServerError(`Unsupported image attachment "${item.ref}"`, { status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
      }
      const resolved = await resolveContainedRegularFile(PATHS.images, join(PATHS.images, item.ref));
      if (!resolved) {
        throw new ServerError(`Gallery image "${item.ref}" was not found`, { status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
      }
      normalized.push({
        kind: 'image',
        ref: item.ref,
        mediaKey: `image:${item.ref}`,
        filename: item.ref,
        ...(imageAltText(item.altText) ? { altText: imageAltText(item.altText) } : {}),
      });
      continue;
    }

    const entry = videoById?.get(item.ref);
    if (!entry || typeof entry.filename !== 'string' || !isSafeFilename(entry.filename, X_DRAFT_VIDEO_EXTENSIONS)) {
      throw new ServerError(`Gallery video "${item.ref}" was not found or has an unsupported format`, { status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
    }
    const resolved = await resolveContainedRegularFile(PATHS.videos, join(PATHS.videos, entry.filename));
    if (!resolved) {
      throw new ServerError(`Video file for "${item.ref}" is missing from local storage`, { status: 400, code: 'INVALID_DRAFT_ATTACHMENT' });
    }
    normalized.push({
      kind: 'video',
      ref: item.ref,
      mediaKey: `video:${item.ref}`,
      filename: entry.filename,
    });
  }

  return normalized;
}

async function hydrateImageAttachment(entry) {
  const ref = entry.ref;
  const filename = typeof entry.filename === 'string' && entry.filename ? entry.filename : ref;
  const base = {
    kind: 'image',
    ref,
    mediaKey: `image:${ref}`,
    filename,
    ...(imageAltText(entry.altText) ? { altText: imageAltText(entry.altText) } : {}),
    mimeType: mimeTypeFor(filename, 'image/png'),
    mediaUrl: null,
    previewUrl: null,
    thumbnailUrl: null,
    width: null,
    height: null,
    durationSec: null,
    fileSizeBytes: null,
    missing: true,
  };
  if (!isSafeFilename(ref, X_DRAFT_IMAGE_EXTENSIONS)) return base;
  const resolved = await resolveContainedRegularFile(PATHS.images, join(PATHS.images, ref));
  if (!resolved) return base;

  const [fileStat, sidecar] = await Promise.all([
    stat(resolved).catch(() => null),
    readImageSidecar(ref),
  ]);
  let width = positiveInt(sidecar?.width);
  let height = positiveInt(sidecar?.height);
  if (!width || !height) {
    const measured = await readImageHeaderDimensions(resolved);
    if (measured) {
      width = measured.width;
      height = measured.height;
    }
  }
  const mediaUrl = `/data/images/${encodeURIComponent(ref)}`;
  let thumbnailUrl = mediaUrl;
  if (extname(ref).toLowerCase() === '.png') {
    const thumbName = ref.replace(/\.png$/i, '.webp');
    const thumbFile = await resolveContainedRegularFile(PATHS.imageThumbnails, join(PATHS.imageThumbnails, thumbName));
    if (thumbFile) thumbnailUrl = `/data/image-thumbnails/${encodeURIComponent(thumbName)}`;
  }

  return {
    ...base,
    mediaUrl,
    previewUrl: thumbnailUrl,
    thumbnailUrl,
    width,
    height,
    fileSizeBytes: Number.isFinite(fileStat?.size) ? fileStat.size : null,
    missing: false,
  };
}

async function hydrateVideoAttachment(entry, videoById) {
  const ref = entry.ref;
  const history = videoById.get(ref) || null;
  const filename = typeof history?.filename === 'string' && history.filename
    ? history.filename
    : (typeof entry.filename === 'string' && entry.filename ? entry.filename : `${ref}.mp4`);
  const base = {
    kind: 'video',
    ref,
    mediaKey: `video:${ref}`,
    filename,
    mimeType: mimeTypeFor(filename, 'video/mp4'),
    mediaUrl: null,
    previewUrl: null,
    thumbnailUrl: null,
    width: positiveInt(history?.width),
    height: positiveInt(history?.height),
    durationSec: resolveVideoDurationSec(history),
    fileSizeBytes: Number.isFinite(history?.fileSizeBytes) ? history.fileSizeBytes : null,
    missing: true,
  };
  if (!history || !isSafeFilename(filename, X_DRAFT_VIDEO_EXTENSIONS)) return base;
  const resolved = await resolveContainedRegularFile(PATHS.videos, join(PATHS.videos, filename));
  if (!resolved) return base;

  const fileStat = await stat(resolved).catch(() => null);
  let thumbnailUrl = null;
  if (typeof history.thumbnail === 'string' && isSafeFilename(history.thumbnail, ['.jpg', '.jpeg', '.png', '.webp'])) {
    const thumbFile = await resolveContainedRegularFile(PATHS.videoThumbnails, join(PATHS.videoThumbnails, history.thumbnail));
    if (thumbFile) thumbnailUrl = `/data/video-thumbnails/${encodeURIComponent(history.thumbnail)}`;
  }
  const mediaUrl = `/data/videos/${encodeURIComponent(filename)}`;

  return {
    ...base,
    mediaUrl,
    previewUrl: thumbnailUrl,
    thumbnailUrl,
    fileSizeBytes: Number.isFinite(fileStat?.size) ? fileStat.size : base.fileSizeBytes,
    missing: false,
  };
}

function resolveVideoDurationSec(history) {
  if (!history) return null;
  const explicit = positiveNumber(history.durationSec) ?? positiveNumber(history.duration);
  if (explicit != null) return Math.round(explicit * 10) / 10;
  const frames = positiveNumber(history.numFrames);
  const fps = positiveNumber(history.fps);
  if (frames != null && fps != null) return Math.round((frames / fps) * 10) / 10;
  return null;
}

/**
 * Resolve stored draft attachment refs into current preview URLs, dimensions,
 * duration, size, and missing-file status.
 */
export async function hydrateDraftAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const validEntries = rawAttachments.filter(
    (entry) => entry && typeof entry === 'object' && (entry.kind === 'image' || entry.kind === 'video') && typeof entry.ref === 'string' && entry.ref,
  );
  if (!validEntries.length) return [];
  const needsVideos = validEntries.some((entry) => entry.kind === 'video');
  const videoById = needsVideos ? await loadVideoHistoryMap() : new Map();
  return Promise.all(validEntries.map((entry) => (
    entry.kind === 'image' ? hydrateImageAttachment(entry) : hydrateVideoAttachment(entry, videoById)
  )));
}
