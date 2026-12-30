/** Snapshot bundle media into private bounded staging and stream a STORE ZIP64. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ServerError } from '../errorHandler.js';
import { sha256File } from '../fileCore.js';
import { mapWithConcurrency } from '../mapWithConcurrency.js';
import { sharedMediaKind, withoutLocation } from '../sharing/withoutLocation.js';
import { streamStoredZip } from '../streamingZip.js';
import { assertBundleSpace } from './bundleSpace.js';
import { PRODUCTION_FILM_MAX_ZIP_ENTRIES } from './productionFilmBundleLimits.js';

const CHUNK = 64 * 1024;
const DEFAULT_CONCURRENCY = 8;
const ENTRY_LIMIT = 50 * 1024 ** 3;
const TOTAL_LIMIT = 100 * 1024 ** 3;
const fail = (message, status = 409) => new ServerError(message, { status, code: 'BUNDLE_EXPORT_FAILED' });
const MISSING_LISTED = 10;
const unchanged = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/** The refusal for media that is gone; `missing` holds `{ filename, uses }`. */
function missingMedia(missing, status) {
  const listed = missing.slice(0, MISSING_LISTED).map(({ filename, uses = [] }) => (uses.length ? `${filename} (${uses.slice(0, 3).join(', ')})` : filename));
  const more = missing.length - listed.length;
  return fail(`${missing.length === 1 ? 'A media file of this project is' : `${missing.length} media files of this project are`} missing: ${listed.join('; ')}${more ? `; and ${more} more` : ''}. `
    + 'Put them back or remove them from the project, then export again.', status);
}

/**
 * Refuse the export when referenced media is gone, naming every file at once. `references` hold
 * `{ path, filename, use }`, where `use` says what in the project needs the file; one without a `path` is known to be gone.
 * `status` is 500 for a download link: the page shows a server failure by itself, but not a 4xx.
 */
export async function assertBundleMedia(references, { status = 500, concurrency = DEFAULT_CONCURRENCY, signal } = {}) {
  const entries = new Map();
  for (const { path, filename, use } of references) {
    const key = path ?? filename;
    let entry = entries.get(key);
    if (!entry) {
      entry = { path, filename, uses: [] };
      entries.set(key, entry);
    }
    if (use && !entry.uses.includes(use)) entry.uses.push(use);
  }
  const results = await mapWithConcurrency([...entries.values()], concurrency, async entry => {
    signal?.throwIfAborted();
    if (!entry.path) return { filename: entry.filename, uses: entry.uses };
    const info = await lstat(entry.path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    return info ? null : { filename: entry.filename, uses: entry.uses };
  });
  const missing = results.filter(Boolean);
  if (missing.length) throw missingMedia(missing, status);
}

/**
 * Snapshot callback receives { snapshot(path), signal }; all staged files disappear afterward.
 * With `omitLocations`, a staged picture, video or song that can name the place it was recorded is replaced by a
 * clean copy; the library file never changes. `source` is always the library file's own size and digest.
 */
export async function withStagedBundleExport(operation, { signal, omitLocations = false, totalLimit = TOTAL_LIMIT } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'portos-bundle-export-'));
  let reserved = 0;
  let outstandingSpace = 0;
  const pending = new Set();
  const track = promise => {
    pending.add(promise);
    promise.finally(() => pending.delete(promise)).catch(() => {});
    return promise;
  };
  const reserveSpace = async bytes => {
    outstandingSpace += bytes;
    const required = outstandingSpace;
    try {
      await assertBundleSpace(directory, required, 'Insufficient temporary space for bundle export');
    } catch (error) {
      outstandingSpace -= bytes;
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      outstandingSpace -= bytes;
    };
  };
  try {
    const stage = async path => {
      signal?.throwIfAborted();
      const before = await lstat(path).catch(error => { if (error.code === 'ENOENT') throw missingMedia([{ filename: basename(path) }], 500); throw error; });
      if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size > ENTRY_LIMIT || reserved + before.size > totalLimit) throw fail('A media file is unsafe or exceeds export limits', 413);
      reserved += before.size;
      let releaseSpace;
      try {
        releaseSpace = await reserveSpace(before.size);
        const input = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
          if (error.code === 'ENOENT') throw missingMedia([{ filename: basename(path) }], 500);
          throw error;
        });
        const target = join(directory, `${randomUUID()}${extname(path)}`);
        let output;
        try {
          const info = await input.stat();
          if (!info.isFile() || !unchanged(before, info)) throw fail('A referenced media file changed');
          output = await open(target, 'wx', 0o600);
          const digest = createHash('sha256');
          const buffer = Buffer.alloc(CHUNK);
          let offset = 0;
          while (offset < info.size) {
            signal?.throwIfAborted();
            const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset);
            if (!bytesRead) throw fail('A referenced media file ended early');
            const chunk = buffer.subarray(0, bytesRead);
            digest.update(chunk);
            let written = 0;
            while (written < bytesRead) {
              const result = await output.write(chunk, written, bytesRead - written);
              if (!result.bytesWritten) throw fail('Could not stage bundle media');
              written += result.bytesWritten;
            }
            offset += bytesRead;
          }
          const afterPath = await lstat(path).catch(error => {
            if (error.code === 'ENOENT') throw fail('A referenced media file changed during export');
            throw error;
          });
          if (!unchanged(info, await input.stat()) || !unchanged(info, afterPath)) throw fail('A referenced media file changed during export');
          await output.sync();
          const source = { size: info.size, sha256: digest.digest('hex') };
          return { path: target, ...source, source };
        } finally { await output?.close(); await input.close(); }
      } catch (error) {
        reserved -= before.size;
        throw error;
      } finally {
        releaseSpace?.();
      }
    };
    const snapshot = path => track((async () => {
      const staged = await stage(path);
      const kind = omitLocations ? sharedMediaKind(path) : null;
      if (!kind) return staged;
      const releaseSanitizedSpace = await reserveSpace(staged.size);
      try {
        const shared = await withoutLocation(staged.path, join(directory, `${randomUUID()}${extname(path)}`), { kind, signal }).catch(error => {
          signal?.throwIfAborted();
          // A 500 for the same reason as assertBundleMedia.
          throw new ServerError(`${basename(path)}: ${error.message}`, { status: 500, code: error.code || 'BUNDLE_EXPORT_FAILED' });
        });
        if (shared === staged.path) return staged;
        const { size } = await stat(shared);
        const delta = size - staged.size;
        if (delta > 0 && reserved + delta > totalLimit) {
          await rm(shared, { force: true }).catch(() => {});
          throw fail('A media file is unsafe or exceeds export limits', 413);
        }
        reserved += delta;
        await rm(staged.path);
        return { path: shared, size, sha256: await sha256File(shared, { signal }), source: staged.source };
      } finally {
        releaseSanitizedSpace();
      }
    })());
    return await operation({ snapshot, signal });
  } finally {
    await Promise.allSettled([...pending]);
    await rm(directory, { recursive: true, force: true });
  }
}

/** Retained media entries with the digests this export packs; a clean copy no longer has the library file's. */
export function restampRetainedMedia(media, assets) {
  const packed = new Map(assets.map(asset => [`${asset.area}\u0000${asset.filename}`, asset]));
  return media.map(item => {
    const { sha256, size } = packed.get(`${item.area}\u0000${item.localFilename}`);
    return { ...item, sha256, size };
  });
}

/** Stream only after staging and validation have completed; abort on disconnect. */
export async function sendStagedBundle(res, { manifest, contents, filename, signal, maxEntries = 4096 }) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > PRODUCTION_FILM_MAX_ZIP_ENTRIES) throw fail('Invalid bundle entry limit', 413);
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  if (manifestBytes.length > 4 * 1024 * 1024) throw fail('Bundle manifest exceeds 4 MiB', 413);
  const entries = [{ name: 'manifest.json', data: manifestBytes }, ...[...contents].map(([digest, path]) => ({ name: `assets/${digest}`, path }))];
  if (entries.length > maxEntries) throw fail('Bundle has too many media files', 413);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  await pipeline(Readable.from(streamStoredZip(entries, { signal })), res, { signal });
}
