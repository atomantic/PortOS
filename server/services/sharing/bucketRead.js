/** Untrusted reads from cloud-synced share buckets: no symlink escapes, no special files, bounded bytes. */

import { resolve, relative, sep } from 'node:path';
import { realpath, lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { safeJSONParse } from '../../lib/jsonIo.js';

export const BUCKET_JSON_MAX_BYTES = 16 * 1024 * 1024;

// Pin reads to one regular-file descriptor. A cloud-sync writer can replace
// paths during inspection; neither a symlink nor a later path swap may select
// the bytes we read. The extra byte detects growth without an unbounded read.
export async function readBucketFile(bucketPath, sourcePath, maxBytes) {
  const root = await realpath(bucketPath);
  const source = await realpath(sourcePath);
  const expected = resolve(root, relative(resolve(bucketPath), resolve(sourcePath)));
  if (source !== expected || !source.startsWith(`${root}${sep}`)) return null;
  const info = await lstat(sourcePath);
  if (!info.isFile() || info.size > maxBytes) return null;
  const handle = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino
      || opened.size > maxBytes || await realpath(sourcePath) !== source) return null;
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > opened.size) return null;
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/**
 * Read and parse a JSON document from inside a bucket. Missing, unparseable,
 * symlinked-out, special, or oversized files all yield null.
 */
export async function readBucketJson(bucketPath, targetPath, { maxBytes = BUCKET_JSON_MAX_BYTES } = {}) {
  const buffer = await readBucketFile(bucketPath, targetPath, maxBytes).catch(err => {
    if (err?.code !== 'ENOENT') console.log(`⚠️ sharing.bucketRead: refused ${err?.code || 'unreadable'} bucket JSON`);
    return null;
  });
  if (!buffer) return null;
  return safeJSONParse(buffer.toString('utf8'), null);
}
