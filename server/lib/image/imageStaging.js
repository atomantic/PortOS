/**
 * Copy images into a private temp folder without their metadata, for a CLI or TUI that reads images from files.
 *
 * A server that dies mid-run leaves the folder to the OS temp cleanup.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { ServerError } from '../errorHandler.js';
import { detectImageFormat } from '../mimeTypes.js';

/**
 * The caller owns `remove` and must keep the folder until the child process has gone.
 * Throws `INVALID_IMAGE`, naming no path, for an image that cannot be read or cleaned,
 * and then leaves no folder behind.
 *
 * @param {string[]} paths
 * @returns {Promise<{dir: string, names: string[], remove: () => Promise<void>}>}
 */
export async function stageCleanImages(paths) {
  const dir = await mkdtemp(join(tmpdir(), 'portos-vision-run-'));
  const remove = () => rm(dir, { recursive: true, force: true });
  const stage = async () => {
    // Loaded on demand to keep the image pipeline out of the runners' static import graph.
    const { stripImageMetadataOrRefuse } = await import('./imageClean.js');
    const names = [];
    for (const [index, path] of paths.entries()) {
      const source = await readFile(path).catch(() => {
        throw new ServerError('Image is missing or unreadable', { status: 400, code: 'INVALID_IMAGE' });
      });
      const bytes = await stripImageMetadataOrRefuse(source);
      const name = `vision-${index + 1}${detectImageFormat(bytes)?.ext ?? (extname(path) || '.jpg')}`;
      await writeFile(join(dir, name), bytes, { mode: 0o600 });
      names.push(name);
    }
    return { dir, names, remove };
  };
  return stage().catch(async (error) => {
    await remove().catch(() => {});
    throw error;
  });
}
