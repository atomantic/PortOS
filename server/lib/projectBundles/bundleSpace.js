/** The one free-space rule every bundle import, export and upload shares. */
import { statfs } from 'node:fs/promises';
import { ServerError } from '../errorHandler.js';

const MIN_RESERVE_BYTES = 256 * 1024 * 1024;

/** Bytes kept free on a volume: the larger of 256 MiB and 5% of what is free. */
export function bundleSpaceReserve(freeBytes) {
  return Math.max(MIN_RESERVE_BYTES, Math.floor(freeBytes * 0.05));
}

/** Throw `BUNDLE_NO_SPACE` unless `requiredBytes` fit on `directory`'s volume beyond the reserve. */
export async function assertBundleSpace(directory, requiredBytes, message) {
  const space = await statfs(directory);
  const free = space.bavail * space.bsize;
  if (requiredBytes > free - bundleSpaceReserve(free)) throw new ServerError(message, { status: 507, code: 'BUNDLE_NO_SPACE' });
}
