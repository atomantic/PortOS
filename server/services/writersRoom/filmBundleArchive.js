/** Bounded native Film archive envelope. Domain records must be validated before import. */
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { z } from '../../lib/schema/index.js';
import { isSafeFilename } from '../../lib/pathSafety.js';
import { readZipArchive, unsafeZipEntryName } from '../../lib/zipArchive.js';
import { createZip } from '../../lib/zipWriter.js';
import { ServerError } from '../../lib/errorHandler.js';
import { portabilitySchema } from '../../lib/projectBundles/portability.js';

export const FILM_BUNDLE_MAX_BYTES = 64 * 1024 * 1024;
export const FILM_MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const MANIFEST_MAX = FILM_MANIFEST_MAX_BYTES;
const MAX_STAGED_MEDIA_BYTES = 100 * 1024 ** 3;
const extensions = Object.freeze({
  images: ['.png', '.jpg', '.jpeg', '.webp', '.gif'], imageRefs: ['.png', '.jpg', '.jpeg', '.webp', '.gif'], videos: ['.mp4', '.mov', '.m4v', '.webm'],
  videoThumbnails: ['.png', '.jpg', '.jpeg', '.webp'],
  music: ['.wav', '.mp3', '.m4a', '.ogg', '.flac'], audio: ['.wav', '.mp3', '.m4a', '.ogg', '.webm', '.aac'], models: ['.glb'],
});
export const isFilmBundleAssetName = (area, filename) => Object.hasOwn(extensions, area) && isSafeFilename(filename, extensions[area])
  && !/[\x00-\x1f\x7f:<>"|?*]/.test(filename) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(filename);
const asset = z.strictObject({ area: z.enum(['images', 'imageRefs', 'videos', 'videoThumbnails', 'music', 'audio', 'models']), filename: z.string().min(1).max(255),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().min(0).max(MAX_STAGED_MEDIA_BYTES), provenance: z.unknown().optional() })
  .refine(value => isFilmBundleAssetName(value.area, value.filename), 'Unsafe media filename');
const envelope = z.strictObject({ format: z.literal('portos.film.bundle'), version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
  project: z.unknown(), catalog: z.unknown(), assets: z.array(asset).max(4096), portability: portabilitySchema.optional() });
const bad = (message, status = 400) => new ServerError(message, { status, code: 'FILM_BUNDLE_INVALID' });
const digest = value => createHash('sha256').update(value).digest('hex');

export function validateFilmBundleEnvelope(raw, { staged = false } = {}) {
  const result = envelope.safeParse(raw);
  if (!result.success) throw bad('Invalid or unsupported Film bundle manifest');
  const manifest = result.data;
  if ((manifest.version === 5) !== !!manifest.portability) throw bad('Film bundle portability report is missing or incompatible');
  const names = new Set();
  let total = 0;
  for (const entry of manifest.assets) {
    const key = `${entry.area}\u0000${entry.filename}`;
    if (names.has(key)) throw bad('Duplicate Film media reference');
    names.add(key);
    total += entry.size;
    if (!Number.isSafeInteger(total) || total > (staged ? MAX_STAGED_MEDIA_BYTES : FILM_BUNDLE_MAX_BYTES - MANIFEST_MAX)) {
      throw bad(staged ? 'Film media exceeds the staged archive limit' : 'Film media exceeds 60 MiB', 413);
    }
  }
  return manifest;
}

/** `bytesByHash` contains exact media bytes; hash and count must match the manifest. */
export function writeFilmBundleArchive(rawManifest, bytesByHash) {
  const manifest = validateFilmBundleEnvelope(rawManifest);
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  if (manifestBytes.length > MANIFEST_MAX) throw bad('Film manifest exceeds 4 MiB', 413);
  const digests = new Set(manifest.assets.map(entry => entry.sha256));
  if (!(bytesByHash instanceof Map) || bytesByHash.size !== digests.size || [...digests].some(hash => !bytesByHash.has(hash))) throw bad('Missing or unexpected Film media');
  for (const entry of manifest.assets) {
    const bytes = bytesByHash.get(entry.sha256);
    if (!Buffer.isBuffer(bytes) || bytes.length !== entry.size || digest(bytes) !== entry.sha256) throw bad('Film media checksum or size mismatch');
  }
  const zip = createZip([{ name: 'manifest.json', data: manifestBytes }, ...[...bytesByHash].map(([hash, bytes]) => ({ name: `assets/${hash}`, data: bytes }))]);
  if (zip.length > FILM_BUNDLE_MAX_BYTES) throw bad('Film bundle exceeds 64 MiB', 413);
  return zip;
}

/** Only validates archive structure and media. Validate project and Catalog records separately. */
export function readFilmBundleArchive(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > FILM_BUNDLE_MAX_BYTES) throw bad('Invalid or oversized Film bundle', 413);
  let entries;
  try { entries = readZipArchive(bytes, { maxEntries: 4097 }); } catch { throw bad('Malformed or unsupported ZIP'); }
  const members = new Map();
  let total = 0;
  for (const entry of entries) {
    if (unsafeZipEntryName(entry.name) || entry.isDirectory || entry.isSymlink || members.has(entry.name)
      || !/^(manifest\.json|assets\/[a-f0-9]{64})$/.test(entry.name) || (total += entry.size) > FILM_BUNDLE_MAX_BYTES
      || (entry.name === 'manifest.json' && entry.size > MANIFEST_MAX)) throw bad('Invalid Film ZIP member');
    members.set(entry.name, entry);
  }
  let raw;
  try {
    const data = members.get('manifest.json').read();
    if (!isUtf8(data)) throw new Error('Invalid UTF-8');
    raw = JSON.parse(data.toString('utf8'));
  } catch { throw bad('Invalid Film manifest'); }
  const manifest = validateFilmBundleEnvelope(raw);
  const digests = new Set(manifest.assets.map(entry => entry.sha256));
  if (members.size !== digests.size + 1 || [...digests].some(hash => !members.has(`assets/${hash}`))) throw bad('Missing or unexpected Film media');
  const bytesByHash = new Map();
  for (const hash of digests) {
    let data;
    try { data = members.get(`assets/${hash}`).read(); } catch { throw bad('Corrupt Film media'); }
    if (digest(data) !== hash || manifest.assets.some(entry => entry.sha256 === hash && entry.size !== data.length)) throw bad('Film media checksum or size mismatch');
    bytesByHash.set(hash, data);
  }
  return { manifest, bytesByHash };
}
