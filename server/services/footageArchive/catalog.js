/** Offline Public Footage catalog, including a machine-local inventory of optional MP4s.
 * Storage: file-primary, externally portable manifest; local MP4s are not federated here.
 */
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { PATHS } from '../../lib/paths.js';
import { atomicWrite } from '../../lib/fileCore.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { footageManifestSchema } from '../../lib/footageArchive/validation.js';
import { pageEnvelope } from '../../lib/queryValidation.js';
import { ServerError } from '../../lib/errorHandler.js';

const starter = new URL('../../lib/footageArchive/sample.json', import.meta.url);
const root = () => join(PATHS.data, 'footage-archive');
const manifestPath = () => join(root(), 'public-footage.json');
const mediaDir = () => join(root(), 'media');
export const footageAssetPath = (id, kind) => join(mediaDir(), `${id}.${kind === 'poster' ? 'jpg' : 'mp4'}`);
const missing = error => error.code === 'ENOENT';
const notFound = message => new ServerError(message, { status: 404, code: 'NOT_FOUND' });

async function snapshot() {
  const text = await readFile(manifestPath(), 'utf8').catch(error => {
    if (!missing(error)) throw error;
    return null;
  });
  const manifest = footageManifestSchema.parse(JSON.parse(text ?? await readFile(starter, 'utf8')));
  return { shots: manifest.shots, manifest, starter: text === null };
}

export async function exportFootageManifest() {
  return (await snapshot()).manifest;
}

// Each atomic replacement is a complete curated snapshot, never a partial merge.
const queueImport = createFileWriteQueue();
export function replaceFootageManifest(manifest) {
  return queueImport(async () => {
    await atomicWrite(manifestPath(), `${JSON.stringify(manifest)}\n`);
    return { count: manifest.shots.length };
  });
}

// Sync adds new upstream records but never overwrites curated metadata or notes.
export function mergeFootageCatalog(incoming, reportedCount) {
  return queueImport(async () => {
    const { shots, starter: usingStarter } = await snapshot();
    const merged = new Map(shots.filter(shot => !usingStarter || incoming.some(entry => entry.id === shot.id)).map(shot => [shot.id, shot]));
    for (const shot of incoming) {
      const prior = merged.get(shot.id);
      if (!prior) merged.set(shot.id, shot);
      else if (shot.sourceIndexed && !prior.sourceIndexed) merged.set(shot.id, { ...prior, sourceIndexed: true });
    }
    const manifest = footageManifestSchema.parse({ version: 1, source: 'public-footage', reportedCount, shots: [...merged.values()] });
    await atomicWrite(manifestPath(), `${JSON.stringify(manifest)}\n`);
    return manifest.shots;
  });
}

async function localNames() {
  const entries = await readdir(mediaDir(), { withFileTypes: true }).catch(error => {
    if (!missing(error)) throw error;
    return [];
  });
  return new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
}

function present(shot, names) {
  return {
    ...shot,
    archiveUrl: `https://publicfootagearchive.com/search/?shot=${shot.id}`,
    downloadUrl: `https://publicfootagearchive.com/download/${shot.id}`,
    ...(names.has(`${shot.id}.jpg`) ? { posterUrl: `/api/media/archive/${shot.id}/poster` } : {}),
    ...(names.has(`${shot.id}.mp4`) ? { localVideoUrl: `/api/media/archive/${shot.id}/video` } : {}),
  };
}

const normalize = value => value.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
const tokens = value => normalize(value).match(/[\p{L}\p{N}]+/gu) ?? [];

export async function searchFootage({ q = '', collection, local, rights, minDuration = 0, limit = 24, offset = 0 }) {
  const [{ shots, starter: isStarter, manifest }, names] = await Promise.all([snapshot(), localNames()]);
  const wanted = tokens(q);
  const matches = shots.flatMap(shot => {
    if ((collection && shot.collection !== collection) || (rights && shot.rights !== rights) || shot.durationSeconds < minDuration) return [];
    if (local === '1' && !names.has(`${shot.id}.mp4`)) return [];
    if (!wanted.length) return [{ shot, score: 0 }];
    const keywords = tokens([shot.title, shot.collection, ...shot.tags].join(' '));
    const detail = tokens([shot.id, shot.year, shot.description, shot.visualNotes].filter(Boolean).join(' '));
    const values = wanted.map(term => keywords.some(word => word.startsWith(term)) ? 3
      : detail.some(word => word.startsWith(term)) ? 1 : 0);
    return values.every(Boolean) ? [{ shot, score: values.reduce((sum, value) => sum + value, 0) }] : [];
  }).sort((a, b) => b.score - a.score || a.shot.id.localeCompare(b.shot.id));
  return {
    ...pageEnvelope(matches.slice(offset, offset + limit).map(({ shot }) => present(shot, names)), matches.length, { limit, offset }),
    source: 'public-footage',
    starter: isStarter,
    catalogCount: shots.length,
    reportedCount: manifest.reportedCount,
    indexedCount: shots.filter(shot => shot.sourceIndexed).length,
    localCount: shots.filter(shot => names.has(`${shot.id}.mp4`)).length,
    collections: [...new Set(shots.map(shot => shot.collection))].sort(),
  };
}

export async function readFootage(id) {
  const [{ shots }, names] = await Promise.all([snapshot(), localNames()]);
  const shot = shots.find(item => item.id === id);
  if (!shot) throw notFound('Footage shot not found.');
  return present(shot, names);
}

// A stored asset is a non-empty regular file; anything else is "not stored here".
async function storedAssetPath(id, kind) {
  const file = footageAssetPath(id, kind);
  try {
    const fileInfo = await lstat(file);
    if (fileInfo.isFile() && fileInfo.size > 0) return file;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  throw notFound('This media is not stored on this instance.');
}

// Catalog-checked path, used where the shot record is needed anyway (gallery copy).
export async function localFootagePath(id, kind = 'video') {
  const shot = await readFootage(id);
  if (kind === 'poster' ? !shot.posterUrl : !shot.localVideoUrl) throw notFound('This media is not stored on this instance.');
  return storedAssetPath(id, kind);
}

// Serving path for poster and video requests: no manifest read. The id must already be
// validated by the route schema; the resolved file must still stay inside the media directory.
export async function footageAssetFile(id, kind = 'video') {
  const dir = resolve(mediaDir());
  if (!resolve(footageAssetPath(id, kind)).startsWith(`${dir}${sep}`)) {
    throw new ServerError('Footage asset id is outside the media directory.', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return storedAssetPath(id, kind);
}
