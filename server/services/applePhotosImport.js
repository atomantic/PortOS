/**
 * Imports one Apple Photos album into a media collection of its own, one item at a time in the background.
 *
 * A run is transient and repeatable. Each saved file carries a key made from its Photos id, so importing the
 * album again adds only what is new, and a run cut short by a restart or Cancel continues where it stopped.
 * An item edited in Photos after its import is not fetched again.
 */

import { createHash, randomUUID } from 'node:crypto';
import { open, readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ServerError } from '../lib/errorHandler.js';
import { PATHS, ensureDir, unlinkGuarded } from '../lib/fileUtils.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { detectImageFormat } from '../lib/mimeTypes.js';
import {
  applePhotosSupported, exportPhotosItem, exportPhotosItems, isPhotosSandboxExhausted, readPhotosAlbum,
} from './applePhotos.js';
import { MAX_GALLERY_UPLOAD_PIXELS } from './imageGen/localGallery.js';
import { readHeldImage, writeLocalImageSidecarIfMissing } from './imageGen/imageRecords.js';
import { refreshImageIndex } from './imageGen/sidecarStore.js';
import {
  ITEMS_MAX, NAME_MAX_LENGTH, bulkUpdateCollectionItems, createCollection, listCollections,
} from './mediaCollections.js';
import { emitToOperators } from './socketIo.js';
import { loadHistory } from './videoGen/history.js';
import { detectVideoContainer, saveUploadedGalleryVideoFile } from './videoUpload.js';

const JPEG_QUALITY = 95;
// Stills in the same container as MP4, which its signature alone cannot tell from a clip.
const STILL_CONTAINER = /\.(heic|heif|avif)$/i;
// Each filing rewrites the collection and refreshes every open view of it.
const FILE_EVERY = 10;
// Exporting in batches cuts the number of Apple Events sent to Photos, reducing sandbox extension pressure.
const EXPORT_BATCH_SIZE = 20;

let active = null;
let lastRun = null;

const changed = () => emitToOperators('media:apple-photos:changed', {});
const importKey = (photosId) => createHash('sha256').update(photosId).digest('hex').slice(0, 16);
const imageName = (key) => `photos-${key}.jpg`;
// One stable directory across items and runs so Photos does not consume a new sandbox extension per item.
const stagingDir = () => join(PATHS.data, 'cache', 'apple-photos-export');
const fileStem = (name) => name.normalize('NFC').replace(/\.[^.]+$/, '').toLowerCase();
const canBatchName = (name) => Boolean(name) && !name.startsWith('.') && !name.endsWith('.') && !/[/:\0]/.test(name);
const describeError = (err) => (err instanceof ServerError ? `${err.code}: ${err.message}` : (err.code || err.name));
const sandboxExhaustedError = () => new ServerError(
  'Photos hit macOS’s export limit and cannot write more files until it restarts. Quit and reopen Photos, then import this album again to continue.',
  { status: 503, code: 'PHOTOS_SANDBOX_EXHAUSTED' },
);

async function clearDir(dir) {
  const entries = await readdir(dir).catch(() => []);
  await Promise.all(entries.map((entry) => rm(join(dir, entry), { recursive: true, force: true })));
}

function buildExportBatches(pending, maxSize = EXPORT_BATCH_SIZE) {
  const batches = [];
  let current = [];
  let stems = new Set();
  const flush = () => {
    if (current.length) {
      batches.push(current);
      current = [];
      stems = new Set();
    }
  };
  for (const item of pending) {
    if (!canBatchName(item.filename)) {
      flush();
      batches.push([item]);
      continue;
    }
    const stem = fileStem(item.filename);
    if (current.length >= maxSize || stems.has(stem)) flush();
    current.push(item);
    stems.add(stem);
  }
  flush();
  return batches;
}

export const getPhotosImportStatus = () => ({ supported: applePhotosSupported(), run: active?.run ?? lastRun });

export function cancelPhotosImport(runId) {
  if (!active || (runId && runId !== active.run.runId)) return false;
  if (!active.controller.signal.aborted) {
    active.run.cancelling = true;
    active.controller.abort();
    changed();
  }
  return { ok: true, runId: active.run.runId };
}

async function readHeader(path) {
  const file = await open(path, 'r');
  const header = Buffer.alloc(12);
  const { bytesRead } = await file.read(header, 0, header.length, 0).finally(() => file.close());
  return header.subarray(0, bytesRead);
}

// Re-encoding applies the camera's rotation, converts to sRGB and drops the metadata, the location included.
async function saveImage(path, key) {
  const { default: sharp } = await import('sharp');
  const filename = imageName(key);
  await ensureDir(PATHS.images);
  const output = join(PATHS.images, filename);
  const staging = `${output}.tmp`;
  try {
    const { width, height } = await sharp(path, { limitInputPixels: MAX_GALLERY_UPLOAD_PIXELS })
      .rotate().flatten({ background: '#ffffff' }).jpeg({ quality: JPEG_QUALITY }).toFile(staging);
    await withBackupAssetPublication(async () => {
      await rename(staging, output);
      await writeLocalImageSidecarIfMissing(filename, { replace: true, fields: { width, height } });
      await refreshImageIndex(filename);
    });
  } finally {
    await unlinkGuarded(staging).catch(() => {});
  }
  return { kind: 'image', ref: filename };
}

async function saveExportedFiles(files, filename, key) {
  const headers = await Promise.all(files.map(readHeader));
  // The original of a Live Photo is a picture and a clip: the picture is the item.
  const image = files[headers.findIndex((header) => detectImageFormat(header))];
  if (image) return await saveImage(image, key);
  const video = files.find((file, i) => !STILL_CONTAINER.test(file) && detectVideoContainer(headers[i]));
  if (!video) throw new ServerError('Photos exported a format PortOS cannot read.', { status: 400, code: 'UNSUPPORTED_MEDIA' });
  const entry = await saveUploadedGalleryVideoFile(video, filename || basename(video), { generation: { applePhotosKey: key } });
  return { kind: 'video', ref: entry.id };
}

// The album's id finds its collection again, whatever either is called by now. A new collection whose name is
// taken, by another folder's album or by anything else, gets a number.
async function albumCollection(albumId, albumName) {
  const photosAlbumKey = importKey(albumId);
  const collections = await listCollections();
  const existing = collections.find((c) => c.photosAlbumKey === photosAlbumKey);
  if (existing) return existing;
  const taken = new Set(collections.map((c) => c.name.toLowerCase()));
  const base = albumName.trim() || 'Photos album';
  let name = base.slice(0, NAME_MAX_LENGTH).trim();
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base.slice(0, NAME_MAX_LENGTH - 6).trim()} (${n})`;
  return createCollection({ name, description: 'Imported from Apple Photos', photosAlbumKey });
}

async function importAlbum(albumId, { run, controller: { signal } }) {
  const album = await readPhotosAlbum(albumId, { signal });
  if (signal.aborted) return;
  if (!album.items.length) throw new ServerError('This album is empty.', { status: 400, code: 'PHOTOS_ALBUM_EMPTY' });
  if (album.items.length > ITEMS_MAX) {
    throw new ServerError(`This album has more than ${ITEMS_MAX} items, the most one collection can hold.`, { status: 400, code: 'PHOTOS_ALBUM_TOO_LARGE' });
  }
  const collection = await albumCollection(albumId, album.name);
  Object.assign(run, { albumName: album.name, collectionId: collection.id, total: album.items.length });
  changed();

  const videoIds = new Map((await loadHistory()).filter((row) => row?.applePhotosKey).map((row) => [row.applePhotosKey, row.id]));
  const pending = [];
  const waiting = [];
  for (const { id: itemId, filename } of album.items) {
    const key = importKey(itemId);
    if (videoIds.has(key)) waiting.push({ kind: 'video', ref: videoIds.get(key) });
    else if (await readHeldImage(imageName(key))) waiting.push({ kind: 'image', ref: imageName(key) });
    else pending.push({ itemId, filename, key });
  }
  run.existing = waiting.length;
  const fileWaiting = async () => {
    if (waiting.length) await bulkUpdateCollectionItems(collection.id, { add: waiting.splice(0) });
  };
  await fileWaiting();
  changed();

  const dir = stagingDir();
  await ensureDir(dir);
  await clearDir(dir);
  let consecutiveEmpty = 0;

  async function importSingle(item, modes) {
    await clearDir(dir);
    try {
      const files = await exportPhotosItem(item.itemId, dir, { modes, signal });
      waiting.push(await saveExportedFiles(files, item.filename, item.key));
      run.imported++;
      consecutiveEmpty = 0;
    } catch (err) {
      if (signal.aborted) return;
      // Every later item would fail the same way.
      if (err.code === 'PHOTOS_ACCESS_DENIED') throw err;
      if (err.code === 'PHOTOS_EMPTY_EXPORT') {
        consecutiveEmpty++;
        if (consecutiveEmpty === 1 || consecutiveEmpty % 10 === 0) {
          if (await isPhotosSandboxExhausted({ signal })) throw sandboxExhaustedError();
          if (signal.aborted) return;
        }
      }
      run.failed++;
      console.error(`❌ Apple Photos item import failed: ${describeError(err)}`);
    } finally {
      await clearDir(dir).catch(() => {});
    }
    if (waiting.length >= FILE_EVERY) await fileWaiting();
    changed();
  }

  try {
    for (const batch of buildExportBatches(pending)) {
      if (signal.aborted) break;
      if (batch.length === 1) {
        await importSingle(batch[0], ['rendered', 'originals']);
        continue;
      }
      await clearDir(dir);
      let files;
      try {
        files = await exportPhotosItems(batch.map((item) => item.itemId), dir, { mode: 'rendered', signal });
      } catch (err) {
        await clearDir(dir).catch(() => {});
        if (signal.aborted) break;
        if (err.code === 'PHOTOS_ACCESS_DENIED') throw err;
        console.log(`⚠️ Apple Photos batch export failed, retrying individually: ${describeError(err)}`);
        for (const item of batch) {
          if (signal.aborted) break;
          await importSingle(item, ['rendered', 'originals']);
        }
        continue;
      }
      const filesByStem = new Map();
      for (const file of files) {
        const stem = fileStem(basename(file));
        const list = filesByStem.get(stem);
        if (list) list.push(file);
        else filesByStem.set(stem, [file]);
      }
      const usedStems = new Set();
      const missing = [];
      try {
        for (const item of batch) {
          if (signal.aborted) break;
          const stem = fileStem(item.filename);
          const matched = filesByStem.get(stem);
          if (!matched) {
            missing.push(item);
            continue;
          }
          usedStems.add(stem);
          try {
            waiting.push(await saveExportedFiles(matched, item.filename, item.key));
            run.imported++;
            consecutiveEmpty = 0;
          } catch (err) {
            if (signal.aborted) break;
            run.failed++;
            console.error(`❌ Apple Photos item import failed: ${describeError(err)}`);
          }
          if (waiting.length >= FILE_EVERY) await fileWaiting();
          changed();
        }
      } finally {
        await clearDir(dir).catch(() => {});
      }
      if (missing.length && !signal.aborted) {
        const hasUnmatched = [...filesByStem.keys()].some((stem) => !usedStems.has(stem));
        const fallbackModes = hasUnmatched ? ['rendered', 'originals'] : ['originals'];
        for (const item of missing) {
          if (signal.aborted) break;
          await importSingle(item, fallbackModes);
        }
      }
    }
  } finally {
    await clearDir(dir).catch(() => {});
    await fileWaiting();
  }
}

/** Start importing an album. Resolves nothing to wait for: the run reports through `getPhotosImportStatus`. */
export function startPhotosImport(albumId) {
  if (!applePhotosSupported()) throw new ServerError('Importing from Photos needs PortOS to run on a Mac.', { status: 400, code: 'PHOTOS_MACOS_REQUIRED' });
  if (active) throw new ServerError('Another Photos album is being imported.', { status: 409, code: 'MEDIA_BUSY', context: { runId: active.run.runId } });
  const controller = new AbortController();
  const run = {
    runId: randomUUID(), running: true, cancelling: false, canceled: false,
    albumName: null, collectionId: null, total: 0, existing: 0, imported: 0, failed: 0, error: null,
  };
  const current = { controller, run };
  active = current;
  changed();
  void importAlbum(albumId, current).catch((err) => {
    if (controller.signal.aborted) return;
    // Unexpected storage failures may carry machine-local paths.
    run.error = err instanceof ServerError ? err.message : 'The import stopped. Check the server logs, then import the album again to continue.';
    console.error(`❌ Apple Photos import stopped: ${describeError(err)}`);
  }).finally(() => {
    Object.assign(run, { running: false, cancelling: false, canceled: controller.signal.aborted });
    active = null;
    lastRun = run;
    console.log(`🖼️ Apple Photos import finished: ${run.imported} new, ${run.existing} already here, ${run.failed} failed`);
    changed();
  });
  return run;
}
