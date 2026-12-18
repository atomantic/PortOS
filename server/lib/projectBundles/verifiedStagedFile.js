/** Verify a regular file in bounded chunks, optionally copying it to an open file. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

const CHUNK_BYTES = 64 * 1024;

export async function copyCheckedFile(path, expected, size, output, { error }) {
  const before = await lstat(path).catch(cause => { if (cause.code === 'ENOENT') return null; throw cause; });
  if (!before) return false;
  if (!before.isFile() || before.size !== size) throw error('Media destination or source contains different data');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || info.size !== size) throw error('Media source changed');
    const digest = createHash('sha256');
    const buffer = Buffer.alloc(CHUNK_BYTES);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) throw error('Media source ended early');
      const chunk = buffer.subarray(0, bytesRead);
      digest.update(chunk);
      if (output) {
        let written = 0;
        while (written < bytesRead) {
          const result = await output.write(chunk, written, bytesRead - written);
          if (!result.bytesWritten) throw error('Could not stage media');
          written += result.bytesWritten;
        }
      }
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs || digest.digest('hex') !== expected) {
      throw error('Media destination or source contains different data');
    }
    return true;
  } finally { await file.close(); }
}
