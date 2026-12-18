/** Snapshot bundle media into private bounded staging and stream a STORE ZIP64. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ServerError } from '../errorHandler.js';
import { streamStoredZip } from '../streamingZip.js';
import { PRODUCTION_FILM_MAX_ZIP_ENTRIES } from './productionFilmBundleLimits.js';

const CHUNK = 64 * 1024;
const ENTRY_LIMIT = 50 * 1024 ** 3;
const TOTAL_LIMIT = 100 * 1024 ** 3;
const fail = (message, status = 409) => new ServerError(message, { status, code: 'BUNDLE_EXPORT_FAILED' });
const unchanged = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/** Snapshot callback receives { snapshot(path), signal }; all staged files disappear afterward. */
export async function withStagedBundleExport(operation, { signal } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'portos-bundle-export-'));
  let total = 0;
  try {
    const snapshot = async path => {
      signal?.throwIfAborted();
      const before = await lstat(path).catch(error => { if (error.code === 'ENOENT') throw fail('A referenced media file is missing'); throw error; });
      if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size > ENTRY_LIMIT || total + before.size > TOTAL_LIMIT) throw fail('A media file is unsafe or exceeds export limits', 413);
      const space = await statfs(directory);
      const free = space.bavail * space.bsize;
      const reserve = Math.max(256 * 1024 * 1024, Math.floor(free * 0.05));
      if (before.size > free - reserve) throw new ServerError('Insufficient temporary space for bundle export', { status: 507, code: 'BUNDLE_NO_SPACE' });
      const input = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const target = join(directory, randomUUID());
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
        if (!unchanged(info, await input.stat()) || !unchanged(info, await lstat(path))) throw fail('A referenced media file changed during export');
        await output.sync();
        total += info.size;
        return { path: target, size: info.size, sha256: digest.digest('hex') };
      } finally { await output?.close(); await input.close(); }
    };
    return await operation({ snapshot, signal });
  } finally { await rm(directory, { recursive: true, force: true }); }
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
