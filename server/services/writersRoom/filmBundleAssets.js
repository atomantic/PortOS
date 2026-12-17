/** Publish verified Film bundle media without replacing a destination file. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { PATHS, syncDirectory } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { FILM_BUNDLE_MAX_BYTES, isFilmBundleAssetName } from './filmBundleArchive.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => new ServerError(message, { status: 409, code: 'FILM_BUNDLE_MEDIA_CONFLICT' });
const keyOf = (area, filename) => `${area}\u0000${filename}`;

async function matchesExisting(path, expected, size) {
  const before = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!before) return false;
  if (!before.isFile() || before.size !== size) throw fail('Film media destination already contains different data');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || info.size !== size) throw fail('Film media destination changed');
    const data = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== size || after.size !== size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs || hash(data.subarray(0, offset)) !== expected) {
      throw fail('Film media destination already contains different data');
    }
    return true;
  } finally { await file.close(); }
}

/** The caller must keep the returned source-to-local mapping and provenance in the imported work. */
export async function publishFilmBundleAssets(assets, bytesByHash) {
  if (!Array.isArray(assets) || assets.length > 4096 || !(bytesByHash instanceof Map)) throw fail('Invalid Film media plan');
  const planned = [];
  const names = new Set();
  let total = 0;
  for (const asset of assets) {
    if (!isFilmBundleAssetName(asset.area, asset.filename) || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? '')
      || !Number.isSafeInteger(asset.size) || asset.size < 0 || (total += asset.size) > FILM_BUNDLE_MAX_BYTES - 4 * 1024 * 1024) throw fail('Invalid Film media reference');
    const bytes = bytesByHash.get(asset.sha256);
    if (!Buffer.isBuffer(bytes) || bytes.length !== asset.size || hash(bytes) !== asset.sha256) throw fail('Film media checksum or size mismatch');
    const key = keyOf(asset.area, asset.filename);
    if (names.has(key)) throw fail('Duplicate Film media reference');
    names.add(key);
    const filename = `film-${asset.sha256}${extname(asset.filename).toLowerCase()}`;
    planned.push({ ...asset, key, localFilename: filename, path: join(PATHS[asset.area], filename) });
  }
  return withBackupAssetPublication(async () => {
    const scratch = new Map();
    const published = new Map();
    try {
      for (const [index, asset] of planned.entries()) {
        await mkdir(PATHS[asset.area], { recursive: true });
        if (!await matchesExisting(asset.path, asset.sha256, asset.size)) {
          if (!scratch.has(asset.area)) scratch.set(asset.area, await mkdtemp(join(PATHS[asset.area], '.film-bundle-')));
          const staged = join(scratch.get(asset.area), String(index));
          const file = await open(staged, 'wx');
          try { await file.writeFile(bytesByHash.get(asset.sha256)); await file.sync(); } finally { await file.close(); }
          try { await link(staged, asset.path); }
          catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (!await matchesExisting(asset.path, asset.sha256, asset.size)) throw fail('Film media destination changed');
          }
        }
        published.set(asset.key, { area: asset.area, filename: asset.localFilename, sha256: asset.sha256,
          ...(Object.hasOwn(asset, 'provenance') ? { provenance: asset.provenance } : {}) });
      }
      for (const area of new Set(planned.map(asset => asset.area))) await syncDirectory(PATHS[area]);
      return published;
    } finally { await Promise.all([...scratch.values()].map(path => rm(path, { recursive: true, force: true }))); }
  });
}
