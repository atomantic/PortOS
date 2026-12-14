/**
 *  Actual original-media sizes, enriched only after a page has been selected.
 *
 * `withMediaFileSize(kind, record)` / `withMediaFileSizes(items, kind?)` add current original-file
 * byte sizes to bounded image/video pages; missing or unreadable files have no size.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from './paths.js';
import { isTopLevelEntryName } from './pathSafety.js';
import { mapWithConcurrency } from './mapWithConcurrency.js';

/** Snapshot local regular filenames, including symlinks whose targets are files. */
export async function localMediaFilenames(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const files = entries.filter(entry => entry.isFile()).map(entry => entry.name);
  const links = await mapWithConcurrency(entries.filter(entry => entry.isSymbolicLink()), 4, async entry => {
    const info = await stat(join(directory, entry.name)).catch(() => null);
    return info?.isFile() ? entry.name : null;
  });
  return new Set([...files, ...links.filter(Boolean)]);
}

export async function withMediaFileSize(kind, record) {
  if (!record) return record;
  // Stored metadata can outlive a replacement or a missing file. Never present
  // its old size as a current measurement, or an unavailable size as zero.
  const data = { ...record };
  delete data.fileSizeBytes;
  if (!['image', 'video'].includes(kind) || !isTopLevelEntryName(data.filename)) return data;
  const directory = kind === 'image' ? PATHS.images : PATHS.videos;
  const info = await stat(join(directory, data.filename)).catch(() => null);
  return info?.isFile() ? { ...data, fileSizeBytes: info.size } : data;
}

/** Accepts plain records of one kind or the mixed gallery's { kind, data } rows. */
export function withMediaFileSizes(items, kind) {
  return mapWithConcurrency(items, 4, async item => kind
    ? withMediaFileSize(kind, item)
    : { ...item, data: await withMediaFileSize(item.kind, item.data) });
}
