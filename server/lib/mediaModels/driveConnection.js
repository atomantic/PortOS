/** Tell a model folder that does not exist from one on a drive that is not connected. */

import { lstat, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

// Folders where macOS and Linux attach drives.
const DRIVE_PARENT = /^(?:\/Volumes|\/mnt|(?:\/run)?\/media(?:\/[^/]+)?)$/;

const found = (check, path) => check(path).catch((err) => {
  if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
  throw err;
});

/**
 * True when `path` is missing because its drive is: it lies behind a link whose target is gone, on
 * a volume that is not attached, or on a Windows drive letter that does not exist. A scan has to
 * report such a folder as unread. Counted as empty, it would hide every model on that drive.
 */
export async function isOnMissingDrive(path) {
  if (await found(stat, path)) return false;
  for (let folder = resolve(path); ; folder = dirname(folder)) {
    const entry = await found(lstat, folder);
    if (entry) return DRIVE_PARENT.test(folder) || (entry.isSymbolicLink() && !await found(stat, folder));
    if (dirname(folder) === folder) return true;
  }
}

/** Throws when the drive that holds `path` is not connected. */
export async function assertDriveConnected(path) {
  if (await isOnMissingDrive(path)) throw new Error('The drive that holds this folder is not connected');
}
