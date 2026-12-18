/** Publish an image-only imported Film collection without replacing a record. */
import { isDeepStrictEqual } from 'node:util';
import { link, lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterTransactionCommit } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { syncDirectory } from '../../lib/fileUtils.js';
import { announceNewCollection, mediaCollectionStore, sanitizeCollection } from '../mediaCollections/collectionStore.js';

export async function publishFilmCollection(source, id, published, client) {
  if (!source) return null;
  const map = ref => {
    const value = published.get(`images\u0000${ref}`);
    if (!value) throw new ServerError('A Film collection image is missing', { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
    return value.filename;
  };
  const items = source.items.map(item => ({ ...item, ref: map(item.ref) }));
  if (new Set(items.map(item => item.ref)).size !== items.length) {
    throw new ServerError('Distinct Film collection images resolve to the same destination', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
  }
  const coverKey = source.coverKey ? `image:${map(source.coverKey.slice('image:'.length))}` : null;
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
