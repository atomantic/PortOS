/**
 * Browser downloads directory operations (list / resolve / delete). Re-exported
 * from browserService.js.
 */
import { readdir, stat, unlink } from 'fs/promises';
import { join, basename, dirname, resolve, extname } from 'path';
import { PATHS } from '../../lib/fileUtils.js';
import { resolveContainedRegularFile } from '../../lib/pathSafety.js';
import { browserEvents, loadConfig } from '../browserService.js';

const DEFAULT_DOWNLOAD_DIR = PATHS.browserDownloads;

export async function getDownloads({ strict = false } = {}) {
  const config = await loadConfig();
  const downloadDir = config.downloadDir || DEFAULT_DOWNLOAD_DIR;
  const entries = await readdir(downloadDir).catch(err => {
    if (strict && err.code !== 'ENOENT') throw err;
    return [];
  });
  // Filter out hidden files and .crdownload (partial Chrome downloads)
  const files = [];
  for (const name of entries) {
    if (name.startsWith('.') || name.endsWith('.crdownload')) continue;
    const filePath = join(downloadDir, name);
    const info = await stat(filePath).catch(err => {
      if (strict && err.code !== 'ENOENT') throw err;
      return null;
    });
    if (info?.isFile()) {
      files.push({
        name,
        size: info.size,
        modified: info.mtime.toISOString()
      });
    }
  }
  // Most recent first
  files.sort((a, b) => b.modified.localeCompare(a.modified));
  return { downloadDir, files };
}

const DOWNLOAD_MIME_TYPES = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.csv': 'text/csv', '.xml': 'application/xml', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.zip': 'application/zip', '.tar': 'application/x-tar', '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed'
};

export async function resolveDownload(name) {
  const config = await loadConfig();
  const downloadDir = resolve(config.downloadDir || DEFAULT_DOWNLOAD_DIR);
  const safeName = basename(name || '');
  if (!safeName || safeName.startsWith('.') || safeName.endsWith('.crdownload')) return null;
  const target = resolve(downloadDir, safeName);
  if (dirname(target) !== downloadDir) return null;
  const absPath = await resolveContainedRegularFile(downloadDir, target);
  if (!absPath) return null;
  const ext = extname(safeName).toLowerCase();
  return {
    absPath,
    name: safeName,
    ext,
    mime: DOWNLOAD_MIME_TYPES[ext] || 'application/octet-stream'
  };
}

export async function deleteDownload(name) {
  const file = await resolveDownload(name);
  if (!file) return false;
  await unlink(file.absPath);
  browserEvents.emit('downloads:changed');
  return true;
}
