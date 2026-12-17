/** Snapshot a Writers Room Film work, its draft versions, Catalog slice and referenced media. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { extname, join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { getWork } from './local.js';
import { queueWorkWrite, wrDraftPath } from './_shared.js';
import { listCharacters } from './characters.js';
import { listPlaces } from './places.js';
import { listObjects } from './objects.js';
import { exportSliceForRef } from '../catalogDB/facets.js';
import { FILM_BUNDLE_MAX_BYTES, isFilmBundleAssetName, writeFilmBundleArchive } from './filmBundleArchive.js';

const MAX_MEDIA_BYTES = FILM_BUNDLE_MAX_BYTES - 4 * 1024 * 1024;
const mediaArea = { portrait: 'images', reference: 'images', video: 'videos', audio: 'audio', model: 'models' };
const fail = (message, status = 409) => new ServerError(message, { status, code: 'FILM_BUNDLE_EXPORT' });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function readFileSnapshot(path, limit, { optional = false } = {}) {
  const before = await lstat(path).catch(error => {
    if (error.code === 'ENOENT' && optional) return null;
    if (error.code === 'ENOENT') throw fail('A referenced Film file is missing');
    throw error;
  });
  if (!before) return null;
  if (!before.isFile()) throw fail('A referenced Film file is not a regular file');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) throw fail('A referenced Film file changed');
    if (stat.size > limit) throw fail('Film bundle exceeds its current size limit', 413);
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw fail('A referenced Film file changed during export');
    return buffer.subarray(0, offset);
  } finally { await handle.close(); }
}

function takeReferences(body) {
  const refs = [];
  for (const line of body.split('\n')) {
    const match = line.trim().match(/^\[\[TAKE\s+([\w-][\w.-]*\.(png|webp|jpe?g|mp4|mov|m4v|webm))(?:\s*\|\s*(.+?))?\]\]$/i);
    if (match) refs.push({ area: /^(mp4|mov|m4v|webm)$/i.test(match[2]) ? 'videos' : 'images', filename: match[1] });
  }
  return refs;
}

/** Returns a ZIP only after every referenced byte has been read and verified. */
export async function exportFilmBundle(workId) {
  return queueWorkWrite(workId, async () => {
    const work = await getWork(workId);
    if (!Array.isArray(work.drafts) || !work.drafts.length || work.drafts.length > 200) throw fail('Film needs between 1 and 200 draft versions');
    const catalog = await exportSliceForRef('work', workId);
    const bibles = { characters: await listCharacters(workId), places: await listPlaces(workId), objects: await listObjects(workId) };
    const drafts = [];
    const references = [];
    for (const draft of work.drafts) {
      const bytes = await readFileSnapshot(wrDraftPath(workId, draft.id), 5_000_000);
      if (!isUtf8(bytes) || (draft.contentHash && sha(bytes) !== draft.contentHash)) throw fail('A Film draft is invalid or changed during export');
      const body = bytes.toString('utf8');
      drafts.push({ id: draft.id, body });
      references.push(...takeReferences(body));
      for (const track of draft.soundtrack?.tracks ?? []) references.push({ area: 'music', filename: track.filename });
    }
    for (const ingredient of catalog.ingredients) for (const media of ingredient.media ?? []) {
      const area = mediaArea[media.kind];
      if (!area) throw fail(`Unsupported Catalog media kind: ${media.kind}`, 422);
      references.push({ area, filename: media.mediaKey });
    }
    const assets = [], contents = new Map(), seen = new Set();
    let total = 0;
    for (const { area, filename } of references) {
      if (!isFilmBundleAssetName(area, filename)) throw fail('A Film media reference has an unsafe filename', 422);
      const key = `${area}\u0000${filename}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const bytes = await readFileSnapshot(join(PATHS[area], filename), MAX_MEDIA_BYTES - total);
      total += bytes.length;
      const sha256 = sha(bytes);
      const asset = { area, filename, sha256, size: bytes.length };
      if (area === 'images') {
        const stem = filename.slice(0, -extname(filename).length);
        const sidecar = await readFileSnapshot(join(PATHS.images, `${stem}.metadata.json`), 1024 * 1024, { optional: true })
          ?? await readFileSnapshot(join(PATHS.images, `${filename}.metadata.json`), 1024 * 1024, { optional: true });
        if (sidecar) {
          try { asset.provenance = JSON.parse(sidecar.toString('utf8')); } catch { throw fail('A Film image provenance sidecar is invalid'); }
        }
      }
      assets.push(asset);
      contents.set(sha256, bytes);
    }
    return writeFilmBundleArchive({ format: 'portos.film.bundle', version: 1, project: { work, drafts, bibles }, catalog, assets }, contents);
  });
}
