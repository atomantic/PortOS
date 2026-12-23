/** Temporary copies of media that leave this machine: one private folder for each, and the sweep for the ones left behind. */
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PREFIX = 'portos-share-';

/** A new folder only this user can read. Its owner removes it once nothing reads the copy. */
export const createSharedCopyDir = () => mkdtemp(join(tmpdir(), PREFIX));

export const removeSharedCopyDir = (dir) => (dir
  ? rm(dir, { recursive: true, force: true }).catch((err) => console.warn(`⚠️ sharing: could not remove a temporary copy (${err.code})`)) : null);

/** Remove the folders older than `maxAgeMs`: their owner stopped, or left them to a browser tab that was still uploading. */
export async function sweepSharedCopies({ maxAgeMs, now = Date.now(), root = tmpdir() }) {
  const names = (await readdir(root).catch(() => [])).filter((name) => name.startsWith(PREFIX));
  let removed = 0;
  for (const name of names) {
    const info = await stat(join(root, name)).catch(() => null);
    if (!info || now - info.mtimeMs < maxAgeMs) continue;
    await removeSharedCopyDir(join(root, name));
    removed += 1;
  }
  return removed;
}
