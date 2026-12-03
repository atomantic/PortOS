/** Backup manifest paths, entry types, and symlink digests shared by snapshot readers and writers. */
import { lstat, readlink } from 'fs/promises';
import { join, relative, sep } from 'path';
import { sha256Text } from '../../lib/fileCore.js';
import { isOsMetadataFile, isRestorePreservedPath } from './excludes.js';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const NATIVE_MANIFEST_PATH_STYLE = sep === '\\' ? 'win32' : 'posix';
export const DUMP_KEY = '../portos-db.sql';

export const snapshotRelativePath = (dir, path) => relative(dir, path).split(sep).join('/');
export const hashSnapshotLink = async path => sha256Text(await readlink(path, { encoding: 'buffer' }));

function manifestPath(entry, pathStyle) {
  const normalized = pathStyle === 'win32' ? entry.replaceAll('\\', '/') : entry;
  const segments = normalized.split('/');
  // Refuse parent components in either spelling, even on POSIX. Resolve only
  // after validation so the filesystem cannot reinterpret an unsafe name.
  if (entry.includes('\0') || entry.split(/[\\/]/).includes('..')
      || segments.some(segment => !segment || segment === '.' || /^[A-Za-z]:/.test(segment))
      || (NATIVE_MANIFEST_PATH_STYLE === 'win32' && normalized.includes('\\'))) return null;
  return normalized;
}

export const isNativeManifestPath = entry => manifestPath(entry, NATIVE_MANIFEST_PATH_STYLE) !== null;

async function resolveLegacyManifestPath(entry, srcDir) {
  if (NATIVE_MANIFEST_PATH_STYLE === 'win32') return manifestPath(entry, 'win32');

  // Untagged snapshots used the writer's native separators. On POSIX, a
  // literal name wins even when both spellings exist.
  const literal = manifestPath(entry, 'posix');
  if (!literal) return null;
  const exists = await lstat(join(srcDir, literal)).then(() => true, error => error.code !== 'ENOENT' && error.code !== 'ENOTDIR');
  return exists ? literal : manifestPath(entry, 'win32');
}

const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);

export async function manifestDataEntries(manifest, srcDir, subdirFilter, isSkippedPath = isRestorePreservedPath) {
  if (!isRecord(manifest) || !isRecord(manifest.files)
      || !Number.isInteger(manifest.fileCount) || manifest.fileCount < 0
      || typeof manifest.generatedAt !== 'string' || Number.isNaN(Date.parse(manifest.generatedAt))) return null;

  const { pathStyle, links } = manifest;
  if (pathStyle !== undefined && pathStyle !== 'posix' && pathStyle !== 'win32') return null;
  if (links !== undefined && !isRecord(links)) return null;

  const files = Object.entries(manifest.files);
  if (manifest.fileCount !== files.length) return null;
  const selected = [];
  const dataPaths = new Map();
  const fileKind = links === undefined ? 'legacy-file' : 'file';
  for (const [kind, entries] of [[fileKind, files], ['link', Object.entries(links ?? {})]]) {
    for (const [entry, expectedHash] of entries) {
      if (typeof expectedHash !== 'string' || !SHA256_PATTERN.test(expectedHash)) return null;
      if (kind !== 'link' && entry === DUMP_KEY) continue;
      const name = pathStyle === undefined && entry.includes('\\')
        ? await resolveLegacyManifestPath(entry, srcDir)
        : manifestPath(entry, pathStyle);
      if (!name || dataPaths.has(name)) return null;
      dataPaths.set(name, kind);

      // Keep skipped paths in the inventory while excluding their digests.
      if (isSkippedPath(name) || isOsMetadataFile(name.split('/').at(-1))) continue;
      if (!subdirFilter || name === subdirFilter || name.startsWith(subdirFilter + '/')) {
        selected.push({ name, filePath: join(srcDir, name), expectedHash, kind });
      }
    }
  }

  return { selected, dataPaths, tracksLinks: links !== undefined };
}
