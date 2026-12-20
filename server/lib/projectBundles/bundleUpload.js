/** Disk-backed bundle upload admission and native ZIP64 format detection. */
import { open, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { asyncHandler, ServerError } from '../errorHandler.js';
import { uploadSingle } from '../multipart.js';
import { bundleSpaceReserve } from './bundleSpace.js';

const MAX_ARCHIVE_BYTES = 101 * 1024 ** 3;

/** Space can run out after admission when another writer uses the same volume. */
export function bundleSpaceError(error) {
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
    return new ServerError('Insufficient disk space for this bundle', { status: 507, code: 'BUNDLE_NO_SPACE' });
  }
  return error;
}

// STORE archives need space for both the uploaded archive and its extracted
// media. The publisher separately checks its own destination volume. Space can
// change concurrently, so all later writes must still handle ENOSPC.
export const bundleUpload = asyncHandler(async (req, res, next) => {
  const space = await statfs(tmpdir()).catch(error => { throw bundleSpaceError(error); });
  const free = space.bavail * space.bsize;
  const maxSize = Math.min(MAX_ARCHIVE_BYTES, Math.floor((free - bundleSpaceReserve(free)) / 2));
  if (!Number.isSafeInteger(maxSize) || maxSize <= 0) throw new ServerError('Insufficient temporary space for a bundle', { status: 507, code: 'BUNDLE_NO_SPACE' });
  return uploadSingle('file', { limits: { fileSize: maxSize, parts: 1 } })(req, res, error => next(error ? bundleSpaceError(error) : undefined));
});

/** The only streamed ZIP64 format accepted is the repository's own STORE layout. */
export async function isStoredZip64(path) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(30);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return bytesRead === header.length && header.readUInt32LE(0) === 0x04034b50
      && header.readUInt16LE(6) === 0x0808 && header.readUInt16LE(8) === 0
      && header.readUInt32LE(18) === 0xffffffff && header.readUInt32LE(22) === 0xffffffff;
  } finally { await file.close(); }
}
