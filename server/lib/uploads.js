/**
 * Upload staging/import, base64/image persistence, and safe local-file serving.
 *
 * `assertFileNotMediaManifest(path)` refuses a media upload whose bytes are a playlist or manifest before ffmpeg can probe it (the base64 and multipart import helpers apply the same check).
 */
import { open, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve as resolvePath } from 'node:path';
import { ServerError } from './errorHandler.js';
import { copyFileGuarded, ensureDir, renameGuarded, unlinkGuarded, writeFileGuarded } from './fileCore.js';
import {
  detectImageFormat, detectMediaManifest, getFileExtension, getMimeType, id3v2TagLength,
  MEDIA_MANIFEST_PROBE_BYTES, RISKY_MIME_TYPES, sanitizeFilename,
} from './mimeTypes.js';
import { PATHS } from './paths.js';
import { isPathInsideDir, resolveContainedRegularFile } from './pathSafety.js';

// Uploads under these types may later be probed, thumbnailed or rendered by ffmpeg.
const isFfmpegInputExtension = (ext) => /^(audio|video|image)\//.test(getMimeType(ext));

/**
 * Refuse bytes ffmpeg would open as a playlist or manifest naming other files
 * (see `detectMediaManifest`). Apply before persisting any upload a probe,
 * thumbnail or render may later read.
 */
function assertNotMediaManifest(buffer) {
  const format = detectMediaManifest(buffer);
  if (format) {
    throw new ServerError(`File content is a ${format} playlist or manifest that references other files; upload the media itself`, { status: 400, code: 'INVALID_FILE_TYPE' });
  }
}

/**
 * `assertNotMediaManifest` over a file on disk: its leading window, plus a
 * full window after an ID3v2 tag. A tag ending inside a full leading window
 * leaves only a fragment of the following manifest in it, so the post-tag
 * window is read whenever the leading read filled its buffer.
 */
export async function assertFileNotMediaManifest(path) {
  const handle = await open(path, 'r');
  const readWindow = async (position) => {
    const window = Buffer.alloc(MEDIA_MANIFEST_PROBE_BYTES);
    const { bytesRead } = await handle.read(window, 0, window.length, position);
    return window.subarray(0, bytesRead);
  };
  const windows = await (async () => {
    const head = await readWindow(0);
    const tagLength = id3v2TagLength(head);
    return tagLength > 0 && head.length === MEDIA_MANIFEST_PROBE_BYTES ? [head, await readWindow(tagLength)] : [head];
  })().finally(() => handle.close());
  for (const window of windows) assertNotMediaManifest(window);
}

/**
 * Move a temp file into `destDir` and return `{ filename, sizeBytes }`, using the `/api/uploads` naming (`<uuid8>-<sanitized-name>`) so a server-produced file is served like a user upload.
 * copyFile + unlink, not rename: `os.tmpdir()` may be on another filesystem (EXDEV); the temp unlink is best-effort. With `extensions`, the persisted name must use one of them
 * (the extension determines Content-Type under a static mount, so it never comes from a client filename).
 */
export async function importFileToDir(tempPath, originalName, destDir, { extensions } = {}) {
  const extension = getFileExtension(originalName);
  if (extensions && !extensions.map((item) => item.toLowerCase()).includes(extension)) {
    throw new ServerError('Invalid file type', { status: 400, code: 'INVALID_FILE_TYPE' });
  }
  if (extension && isFfmpegInputExtension(extension)) await assertFileNotMediaManifest(tempPath);
  await ensureDir(destDir);
  const id = randomUUID();
  const filename = storedUploadFilename(id, originalName);
  const dest = join(destDir, filename);
  await copyFileGuarded(tempPath, dest);
  await unlink(tempPath).catch(() => {});
  const s = await stat(dest).catch(() => null);
  return { id, filename, sizeBytes: s?.size ?? 0 };
}

/**
 * `importFileToDir` pinned to the uploads dir (`PATHS.uploads`) — the common
 * case (e.g. a yt-dlp audio extraction, #2120).
 */
export async function importFileToUploads(tempPath, originalName) {
  return importFileToDir(tempPath, originalName, PATHS.uploads);
}

// Widest supported image signature (WebP needs 12 bytes: `RIFF….WEBP`). A payload
// shorter than this can't hold a complete header for any format we accept.
const MIN_IMAGE_BYTES = 12;

// POSIX NAME_MAX — the per-component filename limit on ext4/APFS/HFS+. A longer
// component makes the write fail with ENAMETOOLONG.
const MAX_FILENAME_BYTES = 255;

function storedUploadFilename(id, originalName) {
  const safeName = sanitizeFilename(originalName);
  const suffix = safeName.match(/\.[^.]+$/)?.[0] || '';
  const stem = suffix ? safeName.slice(0, -suffix.length) : safeName;
  const prefix = `${id.slice(0, 8)}-`;
  const maxStemBytes = Math.max(0, MAX_FILENAME_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
  return `${prefix}${Buffer.from(stem).subarray(0, maxStemBytes).toString()}${suffix}`;
}

/**
 * Remove a stored image's metadata (`stripImageMetadataOrRefuse`) and re-check the size cap, since an upright re-encode can be larger than what was sent.
 * Refusals are 400 `INVALID_FILE_TYPE` for corrupt input and `FILE_TOO_LARGE` for the stored bytes.
 * @returns {Promise<Buffer>} the bytes to store.
 */
async function stripStoredImage(buffer, maxBytes) {
  const { stripImageMetadataOrRefuse } = await import('./image/imageClean.js');
  const bytes = await stripImageMetadataOrRefuse(buffer).catch(() => {
    throw new ServerError('Invalid image file - it is corrupt or unreadable', { status: 400, code: 'INVALID_FILE_TYPE' });
  });
  if (bytes.length > maxBytes) {
    throw new ServerError(`File exceeds maximum size of ${maxBytes / 1024 / 1024}MB`, { status: 400, code: 'FILE_TOO_LARGE' });
  }
  return bytes;
}

// Extensions whose payload is expected to be an image. Used to refuse, rather than store, an image-named file whose bytes are not a recognised format.
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/**
 * Metadata strip for an attachment, decided from the bytes rather than the name. A recognised PNG/JPEG/WebP is cleaned (GIF passes through unchanged, as in `stripImageMetadataOrRefuse`).
 * Bytes that match no image format behind an image name are refused: that is how a camera original in another container (HEIC, TIFF) would reach the agent with its tags intact.
 * Any other payload is returned as-is.
 * @returns {Promise<Buffer>} the bytes to store.
 */
async function stripAttachmentImageMetadata(buffer, ext, maxBytes) {
  if (detectImageFormat(buffer)) return stripStoredImage(buffer, maxBytes);
  if (IMAGE_EXTENSIONS.has(ext)) {
    throw new ServerError('Invalid image file - only PNG, JPEG, GIF, and WebP are supported', { status: 400, code: 'INVALID_FILE_TYPE' });
  }
  return buffer;
}

/**
 * Persist a base64-encoded IMAGE into `dir`, deriving the format from the bytes, not the client: decode → size cap → magic-byte sniff → force the detected extension → sanitize + containment guard → metadata strip → write.
 * Sibling of `saveBase64Upload` for paths that must be certain they wrote an image (they hand it to an image-gen backend or agent). Naming is the CALLER's call: pass a unique name if later uploads must not
 * overwrite (`dir` is a shared bucket). Bytes are staged in a short-named sibling and renamed into place so a failed write (ENOSPC, …) never truncates an existing image; `stagePrefix` keeps an owner's
 * recovery prefix on the stage name (the Persistent Mind sweeps `mind-<attachmentId>-*`).
 * Throws ServerError with the `routes/screenshots.js` contract (`FILE_TOO_LARGE`, `INVALID_FILE_TYPE`, `INVALID_FILENAME`, all 400).
 *
 * @param {string} dir - Destination directory (created if missing).
 * @param {{ filename: string, data: string }} upload - Desired base name (extension replaced with the detected one) + base64 payload.
 * @param {{ maxBytes: number, stagePrefix?: string }} opts
 * @returns {Promise<{ filename: string, filePath: string, size: number,
 *   format: string, mime: string }>}
 */
export async function saveImageUpload(dir, { filename, data }, { maxBytes, stagePrefix = '' }) {
  const buffer = Buffer.from(data, 'base64');
  if (buffer.length > maxBytes) {
    throw new ServerError(`File exceeds maximum size of ${maxBytes / 1024 / 1024}MB`, { status: 400, code: 'FILE_TOO_LARGE' });
  }

  // Floor before the sniff: per-format signatures are short (JPEG 3 bytes, GIF 6) and would "detect" a truncated payload and save it as a success. 12 bytes is the widest (WebP's RIFF….WEBP).
  if (buffer.length < MIN_IMAGE_BYTES) {
    throw new ServerError('Invalid image file - only PNG, JPEG, GIF, and WebP are supported', { status: 400, code: 'INVALID_FILE_TYPE' });
  }

  const detected = detectImageFormat(buffer);
  if (!detected) {
    throw new ServerError('Invalid image file - only PNG, JPEG, GIF, and WebP are supported', { status: 400, code: 'INVALID_FILE_TYPE' });
  }

  // The DETECTED extension always wins so the file can't advertise a type its bytes contradict. Strip a matching extension off the base, then clamp it so `base + ext` fits NAME_MAX
  // (a caller prefixing the name, see services/shellImageDrop.js, could otherwise push a long client filename into ENAMETOOLONG).
  const safeName = sanitizeFilename(filename);
  const base = safeName.toLowerCase().endsWith(detected.ext)
    ? safeName.slice(0, -detected.ext.length)
    : safeName;
  // sanitizeFilename leaves only ASCII, so slicing chars is slicing bytes.
  const fname = `${base.slice(0, MAX_FILENAME_BYTES - detected.ext.length)}${detected.ext}`;
  const filePath = join(dir, fname);
  if (!isPathInsideDir(dir, filePath)) {
    throw new ServerError('Invalid filename', { status: 400, code: 'INVALID_FILENAME' });
  }

  // Stored images are handed to agents and vision providers, so camera tags never reach disk.
  const bytes = await stripStoredImage(buffer, maxBytes);

  await ensureDir(dir);
  // Stage + rename rather than atomicWrite: its `.<pid>.<ts>.<uuid>.tmp` suffix would push the temp file past NAME_MAX (#6176); the stage name is short and fixed-size, and both paths are in `dir` so rename is atomic.
  const stagePath = join(dir, `${stagePrefix}.stage-${randomUUID().slice(0, 8)}${detected.ext}`);
  if (!isPathInsideDir(dir, stagePath)) {
    throw new ServerError('Invalid filename', { status: 400, code: 'INVALID_FILENAME' });
  }
  const published = await writeFileGuarded(stagePath, bytes)
    .then(() => renameGuarded(stagePath, filePath))
    .then(() => null, (error) => error);
  if (published) {
    // Best-effort: a stage that survives keeps its owner prefix for sweeps.
    await unlinkGuarded(stagePath).catch(() => {});
    throw published;
  }

  return { filename: fname, filePath, size: bytes.length, format: detected.format, mime: detected.mime };
}

/**
 * Persist a base64-encoded upload into `dir` via the shared attachment pipeline: extension allowlist → decode → size cap → magic-byte manifest check → optional metadata strip → ensureDir → `<uuid8>-<sanitized-name>` naming → containment guard → write.
 * Throws ServerError with the attachment routes' contract (`INVALID_FILE_TYPE`, `FILE_TOO_LARGE`, `INVALID_FILENAME`, all 400); `routes/uploads.js` keeps its own richer response shape around these fields.
 *
 * @param {string} dir - Destination directory (created if missing).
 * @param {{ filename: string, data: string }} upload - Original filename + base64 payload.
 * @param {{ allowedExtensions: Set<string>, maxBytes: number, stripImageMetadata?: boolean }} opts
 *   `stripImageMetadata` (default false, so bytes are stored as sent) removes EXIF/XMP/comment tags from any image the bytes identify as PNG, JPEG or WebP, and refuses
 *   image-named payloads it cannot clean. Opt in for files an agent will read; the uploads and SongBook routes keep the original bytes.
 *   When set, `size`, `buffer` and the `maxBytes` check describe the stored (cleaned) bytes.
 * @returns {Promise<{ id: string, filename: string, filePath: string,
 *   buffer: Buffer, size: number, mime: string }>} `id` is the full UUID whose first 8 chars prefix `filename`.
 */
export async function saveBase64Upload(dir, { filename, data }, { allowedExtensions, maxBytes, stripImageMetadata = false }) {
  const ext = getFileExtension(filename);
  if (!ext || !allowedExtensions.has(ext)) {
    const allowedList = [...allowedExtensions].join(', ');
    throw new ServerError(`File type not allowed. Supported: ${allowedList}`, { status: 400, code: 'INVALID_FILE_TYPE' });
  }

  const buffer = Buffer.from(data, 'base64');
  if (buffer.length > maxBytes) {
    throw new ServerError(`File exceeds maximum size of ${maxBytes / 1024 / 1024}MB`, { status: 400, code: 'FILE_TOO_LARGE' });
  }
  if (isFfmpegInputExtension(ext)) assertNotMediaManifest(buffer);

  // Cleaning runs before ensureDir/write so a refused image leaves nothing on disk.
  const stored = stripImageMetadata ? await stripAttachmentImageMetadata(buffer, ext, maxBytes) : buffer;

  await ensureDir(dir);

  // Unique uuid prefix avoids collisions; sanitize kills traversal characters.
  const id = randomUUID();
  const fname = storedUploadFilename(id, filename);
  const filePath = join(dir, fname);
  // Double-check the path is within the destination dir (defense in depth).
  if (!isPathInsideDir(dir, filePath)) {
    throw new ServerError('Invalid filename', { status: 400, code: 'INVALID_FILENAME' });
  }

  await writeFileGuarded(filePath, stored);

  return { id, filename: fname, filePath, buffer: stored, size: stored.length, mime: getMimeType(getFileExtension(fname)) };
}

/**
 * Serve a machine-local file from `dir` by user-supplied filename (mirrors `routes/attachments.js`): sanitize → containment guard (400 `INVALID_FILENAME`) → canonical regular-file check (404, message/code via `missingError`)
 * → `X-Content-Type-Options: nosniff` → attachment disposition for RISKY_MIME_TYPES → `res.sendFile`.
 *
 * @param {import('./http/index.js').Response} res
 * @param {string} dir - The containing directory.
 * @param {string} filename - Raw user-supplied filename.
 * @param {{ missingError?: { message: string, code: string } }} [opts]
 */
export async function serveLocalFile(res, dir, filename, { missingError } = {}) {
  const safeFilename = sanitizeFilename(filename);
  const filePath = resolvePath(dir, safeFilename);

  if (!isPathInsideDir(dir, filePath)) {
    throw new ServerError('Invalid filename', { status: 400, code: 'INVALID_FILENAME' });
  }

  const file = await resolveContainedRegularFile(dir, filePath);
  if (!file) {
    const { message = 'Attachment not found', code = 'NOT_FOUND' } = missingError || {};
    throw new ServerError(message, { status: 404, code });
  }

  const mimeType = getMimeType(getFileExtension(safeFilename));
  res.set('X-Content-Type-Options', 'nosniff');
  if (RISKY_MIME_TYPES.has(mimeType)) {
    res.set('Content-Disposition', `attachment; filename="${safeFilename}"`);
  }
  res.type(mimeType).sendFile(file);
}
