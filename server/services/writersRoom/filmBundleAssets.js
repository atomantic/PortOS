/** Publish verified Film bundle media without replacing a destination file. */
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, rm, statfs } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { PATHS, syncDirectory } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { copyCheckedFile } from '../../lib/projectBundles/verifiedStagedFile.js';
import { isFilmBundleAssetName } from './filmBundleArchive.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => new ServerError(message, { status: 409, code: 'FILM_BUNDLE_MEDIA_CONFLICT' });
const keyOf = (area, filename) => `${area}\u0000${filename}`;
const MAX_MEDIA_BYTES = 100 * 1024 ** 3;
async function matchesExisting(path, expected, size) {
  return copyCheckedFile(path, expected, size, undefined, { error: fail });
}

/** Distinguish independent asset references even when their bytes are identical. */
export function filmBundleAssetLocalName(asset, { preserveIdentity = false } = {}) {
  const suffix = preserveIdentity ? `-${hash(Buffer.from(keyOf(asset.area, asset.filename))).slice(0, 20)}` : '';
  return `film-${asset.sha256}${suffix}${extname(asset.filename).toLowerCase()}`;
}

/** The caller must keep the returned source-to-local mapping and provenance in the imported work. */
export async function publishFilmBundleAssets(assets, bytesByHash, { preserveIdentity = false } = {}) {
  if (!Array.isArray(assets) || assets.length > 4096 || !(bytesByHash instanceof Map)) throw fail('Invalid Film media plan');
  const planned = [];
  const names = new Set();
  let total = 0;
  for (const asset of assets) {
    if (!isFilmBundleAssetName(asset.area, asset.filename) || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? '')
      || !Number.isSafeInteger(asset.size) || asset.size < 0 || (total += asset.size) > MAX_MEDIA_BYTES) throw fail('Invalid Film media reference');
    const source = bytesByHash.get(asset.sha256);
    if (Buffer.isBuffer(source)) {
      if (source.length !== asset.size || hash(source) !== asset.sha256) throw fail('Film media checksum or size mismatch');
    } else if (typeof source !== 'string' || !await copyCheckedFile(source, asset.sha256, asset.size, undefined, { error: fail })) throw fail('Film media checksum or size mismatch');
    const key = keyOf(asset.area, asset.filename);
    if (names.has(key)) throw fail('Duplicate Film media reference');
    names.add(key);
    const filename = filmBundleAssetLocalName(asset, { preserveIdentity });
    planned.push({ ...asset, key, localFilename: filename, path: join(PATHS[asset.area], filename) });
  }
  return withBackupAssetPublication(async () => {
    const scratch = new Map();
    const published = new Map();
    try {
      for (const [index, asset] of planned.entries()) {
        await mkdir(PATHS[asset.area], { recursive: true });
        if (!await matchesExisting(asset.path, asset.sha256, asset.size)) {
          const available = await statfs(PATHS[asset.area]);
          const free = available.bavail * available.bsize;
          const reserve = Math.max(256 * 1024 * 1024, Math.floor(free * 0.05));
          if (asset.size > free - reserve) throw new ServerError('Insufficient space to stage Film media', { status: 507, code: 'FILM_BUNDLE_NO_SPACE' });
          if (!scratch.has(asset.area)) scratch.set(asset.area, await mkdtemp(join(PATHS[asset.area], '.film-bundle-')));
          const staged = join(scratch.get(asset.area), String(index));
          const file = await open(staged, 'wx');
          try {
            const source = bytesByHash.get(asset.sha256);
            if (Buffer.isBuffer(source)) await file.writeFile(source);
            else if (!await copyCheckedFile(source, asset.sha256, asset.size, file, { error: fail })) throw fail('Film media source disappeared');
            await file.sync();
          } finally { await file.close(); }
          try { await link(staged, asset.path); }
          catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (!await matchesExisting(asset.path, asset.sha256, asset.size)) throw fail('Film media destination changed');
          }
        }
        published.set(asset.key, { area: asset.area, filename: asset.localFilename, sha256: asset.sha256, size: asset.size,
          ...(Object.hasOwn(asset, 'provenance') ? { provenance: asset.provenance } : {}) });
      }
      for (const area of new Set(planned.map(asset => asset.area))) await syncDirectory(PATHS[area]);
      return published;
    } finally { await Promise.all([...scratch.values()].map(path => rm(path, { recursive: true, force: true }))); }
  });
}
