/** Publish an image-only imported Film collection without replacing a record. */
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { afterTransactionCommit } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS, syncDirectory } from '../../lib/fileUtils.js';
import { copyCheckedFile } from '../../lib/verifiedStagedFile.js';
import { announceNewCollection, mediaCollectionStore, sanitizeCollection } from '../mediaCollections/collectionStore.js';

export async function publishFilmCollection(source, id, published, client) {
  if (!source) return null;
  const map = ref => {
    const value = published.get(`images\u0000${ref}`);
    if (!value) throw new ServerError('A Film collection image is missing', { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
    return value.filename;
  };
  const mapped = new Map();
  const used = new Set();
  for (const item of source.items) {
    const value = published.get(`images\u0000${item.ref}`);
    const filename = map(item.ref);
    let target = filename;
    if (used.has(target)) {
      const suffix = createHash('sha256').update(item.ref).digest('hex');
      target = `film-${value.sha256}-${suffix}${extname(item.ref).toLowerCase()}`;
      const path = join(PATHS.images, target);
      try { await link(join(PATHS.images, filename), path); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      if (!await copyCheckedFile(path, value.sha256, value.size, undefined, { error: message => new ServerError(message, { status: 409, code: 'FILM_BUNDLE_CONFLICT' }) })) {
        throw new ServerError('Film collection image destination changed', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
      }
      await syncDirectory(PATHS.images);
    }
    used.add(target);
    mapped.set(item.ref, target);
  }
  const items = source.items.map(item => ({ ...item, ref: mapped.get(item.ref) }));
  const coverKey = source.coverKey ? `image:${mapped.get(source.coverKey.slice('image:'.length))}` : null;
  const candidate = sanitizeCollection({ id, name: source.name, description: source.description, source: source.source,
    items, coverKey, createdAt: source.createdAt, updatedAt: source.updatedAt });
  const store = mediaCollectionStore();
  await store.queueRecordWrite(id, async () => {
    const current = await store.loadOne(id);
    if (current) {
      if (!isDeepStrictEqual(current, candidate)) throw new ServerError('Film collection identity conflicts with an existing collection', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
    } else {
      // A crash can leave an empty claimed directory. Resume it without ever
      // replacing an index: link a complete synced file into place exclusively.
      await mkdir(store.dir, { recursive: true });
      const directory = join(store.dir, id);
      try { await mkdir(directory); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const info = await lstat(directory);
        if (!info.isDirectory() || (await readdir(directory)).length) {
          throw new ServerError('Film collection directory already exists', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
        }
      }
      const scratch = await mkdtemp(join(store.dir, '.film-collection-'));
      try {
        const staged = join(scratch, 'index.json');
        const file = await open(staged, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(candidate, null, 2)); await file.sync(); } finally { await file.close(); }
        try { await link(staged, join(directory, 'index.json')); }
        catch (error) {
          if (error.code === 'EEXIST') throw new ServerError('Film collection record already exists', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
          throw error;
        }
        await syncDirectory(directory);
        await syncDirectory(store.dir);
        store.invalidateBulkReadCache();
      } finally { await rm(scratch, { recursive: true, force: true }); }
    }
  });
  if (client) afterTransactionCommit(client, () => announceNewCollection(id));
  else announceNewCollection(id);
  return id;
}
