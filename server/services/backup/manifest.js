/** Backup manifest paths, entry types, and symlink digests shared by snapshot readers and writers. */
import { lstat, readlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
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

// Check each parent once, from the root down. An lstat of a deeper path would
// otherwise resolve an earlier link before we could detect it.
function snapshotLinkAncestor(srcDir) {
  const directories = new Map();
  async function find(name) {
    const end = name.lastIndexOf('/');
    if (end === -1) return null;
    const parent = name.slice(0, end);
    if (!directories.has(parent)) {
      const ancestor = await find(parent);
      const info = ancestor ? null : await lstat(join(srcDir, parent)).catch(() => null);
      directories.set(parent, ancestor ?? (info?.isSymbolicLink() ? parent : null));
    }
    return directories.get(parent);
  }
  return find;
}

async function resolveLegacyManifestPath(entry, srcDir, linkAncestor) {
  if (NATIVE_MANIFEST_PATH_STYLE === 'win32') return manifestPath(entry, 'win32');

  // Untagged snapshots used the writer's native separators. On POSIX, a
  // literal name wins even when both spellings exist.
  const literal = manifestPath(entry, 'posix');
  if (!literal || await linkAncestor(literal)) return literal;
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
  const candidates = [];
  const linkAncestor = snapshotLinkAncestor(srcDir);
  const dataPaths = new Map();
  const fileKind = links === undefined ? 'legacy-file' : 'file';
  for (const [kind, entries] of [[fileKind, files], ['link', Object.entries(links ?? {})]]) {
    for (const [entry, expectedHash] of entries) {
      if (typeof expectedHash !== 'string' || !SHA256_PATTERN.test(expectedHash)) return null;
      if (kind !== 'link' && entry === DUMP_KEY) continue;
      const name = pathStyle === undefined && entry.includes('\\')
        ? await resolveLegacyManifestPath(entry, srcDir, linkAncestor)
        : manifestPath(entry, pathStyle);
      if (!name || dataPaths.has(name)) return null;
      dataPaths.set(name, kind);

      // Keep skipped paths in the inventory while excluding their digests.
      if (isSkippedPath(name) || isOsMetadataFile(name.split('/').at(-1))) continue;
      if (!subdirFilter || name === subdirFilter || name.startsWith(subdirFilter + '/')) {
        candidates.push({ name, filePath: join(srcDir, name), expectedHash, kind });
      }
    }
  }

  const selected = [];
  let skippedLinkDescendants = 0;
  for (const candidate of candidates) {
    const ancestor = await linkAncestor(candidate.name);
    // Old writers emitted phantom entries through links. For manifests with
    // link tracking, the link itself must still be recorded and verified.
    if (ancestor && (links === undefined || dataPaths.get(ancestor) === 'link')) {
      dataPaths.delete(candidate.name);
      skippedLinkDescendants++;
    } else {
      selected.push(candidate);
    }
  }
  return { selected, dataPaths, tracksLinks: links !== undefined, skippedLinkDescendants };
}
