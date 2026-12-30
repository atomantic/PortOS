/**
 * Gallery video upload (#4188) — the video counterpart of
 * `saveUploadedGalleryImage` (imageGen/local.js), built on the same "derived,
 * not a generation" tail as videoDownload.js: land the bytes under
 * PATHS.videos, generate a thumbnail, and write a `source: 'upload'` entry
 * into the shared video-history store so the file shows up in the existing
 * media library/gallery, federates through the peer-sync asset manifest, and
 * gets picked up by the mediaAssetIndex `videoGenEvents 'completed'` hook
 * unmodified.
 *
 * This exists because `POST /api/uploads` lands files in `data/uploads/`,
 * which does NOT federate — a mood-board (or collection) item referencing an
 * upload there 404s on every peer. Board-referenced media must live in a
 * peer-syncable directory; for video that is PATHS.videos.
 *
 * The filename is `upload-<uuid8>.<ext>` — the stem doubles as the history id
 * AND the thumbnail name (`<stem>.jpg`), matching the convention the
 * receiver-side asset pull regenerates thumbnails under, so a poster URL built
 * from the stem resolves identically on the sender and on every peer.
 */

import { mkdtemp, open, rm, stat, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ServerError } from '../lib/errorHandler.js';
import { PATHS, ensureDir, atomicWrite, unlinkGuarded, copyFileGuarded } from '../lib/fileUtils.js';
import { detectImageFormat } from '../lib/mimeTypes.js';
import { MAX_BASE64_UPLOAD_BYTES } from '../lib/uploadLimits.js';
import { readMp4TrackSize } from '../lib/video/mp4TrackSize.js';
import { generateThumbnail, probeVideoDuration, probeVideoGeometry, probeMediaTags, withoutStoredLocation } from '../lib/ffmpeg.js';
import { extractGenerationMetadataEntries } from '../lib/pngMetadata.js';
import { mutateVideoHistory } from './videoGen/history.js';
import { videoGenEvents } from './videoGen/events.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';

// Compatibility export for the separate remote browser-download path.
// User uploads stream to disk without this legacy JSON transport bound.
export const MAX_GALLERY_VIDEO_UPLOAD_BYTES = MAX_BASE64_UPLOAD_BYTES;

// Container sniff — extension comes from the BYTES, not the client filename.
// ISO-BMFF (`ftyp` box at offset 4) covers mp4/m4v/mov; the `qt` major brand
// distinguishes QuickTime. EBML magic covers webm/mkv (served as .webm — the
// same h264/vp9 payloads browsers already play).
export function detectVideoContainer(buffer) {
  if (buffer.length >= 12 && buffer.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buffer.toString('latin1', 8, 12);
    return brand.startsWith('qt') ? 'mov' : 'mp4';
  }
  if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  return null;
}

// Pure + exported so the load-bearing shape (the fields normalizeVideo,
// mediaAssetIndex videoToRow, and deleteHistoryItem depend on) is pinned by a
// unit test — same rationale as buildDownloadHistoryEntry (videoDownload.js).
export function buildUploadHistoryEntry({ id, filename, thumbnail, durationSec, title }) {
  return {
    id,
    filename,
    thumbnail,
    createdAt: new Date().toISOString(),
    source: 'upload',
    title: title || 'Uploaded video',
    ...(durationSec != null ? { durationSec } : {}),
  };
}

/**
 * Save an uploaded video into the shared gallery. Returns the video-history
 * entry (`{ id, filename, thumbnail, source: 'upload', … }`); the served file
 * is `/data/videos/<filename>`.
 */
export async function saveUploadedGalleryVideoBuffer(buffer, originalName = '', generationPrompt, generation) {
  if (!Buffer.isBuffer(buffer)) {
    throw new ServerError('Invalid video upload', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (buffer.length === 0) {
    throw new ServerError('Empty video upload', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return persistGalleryVideo(buffer, originalName, buffer.length, (outPath) => atomicWrite(outPath, buffer), generationPrompt, undefined, generation);
}

// Read only the container signature; copy the streamed file without buffering it.
export async function saveUploadedGalleryVideoFile(tempPath, originalName = '', { archiveSource, generationPrompt, generation } = {}) {
  const file = await open(tempPath, 'r');
  const header = Buffer.alloc(12);
  const bytesRead = await file.read(header, 0, header.length, 0)
    .then((result) => result.bytesRead).finally(() => file.close());
  const { size } = await stat(tempPath);
  return persistGalleryVideo(header.subarray(0, bytesRead), originalName, size,
    (outPath) => copyFileGuarded(tempPath, outPath), generationPrompt, archiveSource, generation, tempPath);
}

// `write` puts the uploaded bytes at a path; `uploadedPath` names them when they are already on disk.
async function persistGalleryVideo(header, originalName, size, write, generationPrompt, archiveSource, generation, uploadedPath) {
  if (detectImageFormat(header)?.format === 'gif') {
    const { withGifClip } = await import('./videoGen/gifImport.js');
    return withGifClip(size, write, (path) => saveUploadedGalleryVideoFile(path, originalName, { generationPrompt, archiveSource, generation }));
  }
  const ext = detectVideoContainer(header);
  if (!ext) {
    throw new ServerError('Unsupported video format (expected MP4, MOV/M4V, WebM or animated GIF)', { status: 400, code: 'UNSUPPORTED_VIDEO' });
  }
  const id = `upload-${randomUUID().slice(0, 8)}`;
  const filename = `${id}.${ext}`;
  await ensureDir(PATHS.videos);
  const outPath = join(PATHS.videos, filename);
  // Uploaded bytes can name a filming location, so they are read and stripped outside the library.
  const staging = await mkdtemp(join(tmpdir(), 'portos-upload-'));
  let entry;
  let storedBytes;
  try {
    const source = uploadedPath ?? join(staging, filename);
    if (!uploadedPath) await write(source);
    // Read from the upload itself: stripping drops the embedded generation tags.
    // Geometry includes duration. Keep the duration-only fallback for streams
    // without a usable frame rate. Missing ffmpeg/ffprobe never prevents upload.
    const [geometry, tags, display] = await Promise.all([
      probeVideoGeometry(source).catch(() => null),
      probeMediaTags(source).catch(() => null),
      ext === 'webm' ? null : readMp4TrackSize(source).catch(() => null),
    ]);
    const stored = await withoutStoredLocation(source, join(staging, `clean-${filename}`), { kind: 'video' });
    // Take admission before the first library byte and before the shared history tail.
    // Rollback belongs to the same lease; notifications follow the durable commit.
    entry = await withBackupAssetPublication(async () => {
      const partial = `${outPath}.tmp`;
      try {
        await copyFileGuarded(stored.path, partial);
        await rename(partial, outPath);
        storedBytes = (await stat(outPath)).size;
        const thumbnail = await generateThumbnail(outPath, id).catch(() => null);
        // Track dimensions account for phone rotation, unlike the raw video stream.
        const dimensions = display ?? geometry;
        const durationSec = geometry?.durationSec ?? await probeVideoDuration(outPath).catch(() => null);
        if (!thumbnail) await unlinkGuarded(join(PATHS.videoThumbnails, `${id}.jpg`)).catch(() => {});
        const title = typeof originalName === 'string' && originalName.trim()
          ? originalName.trim().slice(0, 200)
          : '';
        const metadata = extractGenerationMetadataEntries(Object.entries(tags || {}).map(([keyword, text]) => ({ keyword, text })));
        const importWarnings = [
          ...(tags === null ? ['Embedded prompt metadata could not be inspected (ffprobe unavailable or invalid media).'] : []),
          ...(stored.checked ? [] : ['Location data could not be checked or removed (ffmpeg/ffprobe unavailable or unreadable media).']),
        ];
        const record = {
          ...buildUploadHistoryEntry({ id, filename, thumbnail, durationSec, title }),
          ...metadata,
          ...(archiveSource ? { archiveSource } : {}),
          ...(generationPrompt ? { prompt: generationPrompt, sentPrompt: generationPrompt } : {}),
          ...(metadata.model ? { modelId: metadata.model } : {}),
          ...(metadata.cfgScale != null ? { guidanceScale: metadata.cfgScale } : {}),
          ...generation,
          // The imported file can be a different size from its embedded generation settings.
          ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
          ...(importWarnings.length ? { importWarnings } : {}),
        };
        await mutateVideoHistory((history) => { history.unshift(record); return history; });
        return record;
      } catch (err) {
        // A throw between the byte write and the history write would orphan a
        // large file in data/videos with nothing pointing at it — mirror
        // downloadVideoIntoLibrary's cleanup-then-rethrow.
        await unlinkGuarded(partial).catch(() => {});
        await unlinkGuarded(outPath).catch(() => {});
        await unlinkGuarded(join(PATHS.videoThumbnails, `${id}.jpg`)).catch(() => {});
        throw err;
      }
    });
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
  // A throwing listener must not roll back bytes already named by history.
  videoGenEvents.emit('completed', { generationId: id, filename, path: `/data/videos/${filename}`, thumbnail: entry.thumbnail });
  console.log(`📥 Saved uploaded gallery video: ${filename} (${(storedBytes / 1024 / 1024).toFixed(1)}MB)`);
  return entry;
}

export async function saveUploadedGalleryVideo(base64Data, originalName = '', generation) {
  return saveUploadedGalleryVideoBuffer(Buffer.from(base64Data, 'base64'), originalName, undefined, generation);
}
