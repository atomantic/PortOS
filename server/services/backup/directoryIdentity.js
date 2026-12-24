/** Persist the source directory identities that make a snapshot eligible as an incremental basis. */
import { lstat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { atomicWrite } from '../../lib/fileCore.js';
import { readJSONFile } from '../../lib/jsonIo.js';

const SIDECAR = 'directory-identities.json';

// Decimal strings retain the full device and inode widths on every filesystem.
export function directoryIdentity(info) {
  if (!info?.isDirectory() || info.ino === 0n || info.ino === 0) return null;
  if (typeof info.ino === 'number' && (!Number.isSafeInteger(info.ino) || !Number.isSafeInteger(info.dev))) return null;
  return [String(info.dev), String(info.ino)];
}
export const sameDirectory = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];

export async function readDirectoryIdentities(snapshotDir, manifest) {
  if (manifest.identity === undefined) return undefined; // Legacy reference.
  if (!['dev-ino', 'unavailable'].includes(manifest.identity)) throw new Error('Unknown backup directory identity format');
  const path = join(snapshotDir, SIDECAR);
  if (!(await lstat(path)).isFile()) throw new Error('Invalid backup directory identity file');
  const records = await readJSONFile(path, null, { strict: true, logError: false });
  if (!records || typeof records !== 'object' || Array.isArray(records) || !Object.hasOwn(records, '')) {
    throw new Error('Invalid backup directory identities');
  }
  const entries = Object.entries(records);
  if (!entries.every(([, id]) => id === null || (Array.isArray(id) && id.length === 2
      && id.every(value => typeof value === 'string' && /^\d+$/.test(value))))) {
    throw new Error('Invalid backup directory identity');
  }
  return new Map(entries);
}

// Most directories were already observed under the cut. A recursively copied
// subtree can contain directories first discovered by rsync. Fill those after
// release only while the path can still be traced to its cut-time ancestor.
export async function writeDirectoryIdentities(snapshotDir, dataDir, entries, capture) {
  const { sourceRoot, observed, cutStartedAt } = capture;
  const records = Object.create(null);
  records[''] = observed.get('');
  let unavailable = !records[''];
  const pending = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let path = relative(dataDir, join(entry.parentPath, entry.name));
    if (observed.has(path)) {
      records[path] = observed.get(path);
      if (!records[path]) unavailable = true;
      continue;
    }
    while (!pending.has(path)) {
      pending.add(path);
      if (!path) break;
      const parent = dirname(path);
      path = parent === '.' ? '' : parent;
    }
  }
  // Check ancestors *after* their children. A rename while reading this
  // tree changes the ancestor's ctime and invalidates all its observations.
  // The next backup copies a directory with no proven record in full.
  const paths = [...pending].sort((a, b) => b.length - a.length);
  const candidates = new Map();
  for (const path of paths) {
    const info = await lstat(join(sourceRoot, path), { bigint: true }).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    const id = directoryIdentity(info);
    if (info?.isDirectory() && !id) unavailable = true;
    if (id && Number(info.ctimeMs) < cutStartedAt - 2000 && (!observed.has(path) || sameDirectory(id, observed.get(path)))) {
      candidates.set(path, id);
    }
  }
  for (const path of paths.reverse()) {
    const parent = dirname(path);
    if (path && !candidates.has(parent === '.' ? '' : parent)) candidates.delete(path);
    if (candidates.has(path)) records[path] = candidates.get(path);
  }
  await atomicWrite(join(snapshotDir, SIDECAR), records, { mode: 0o600, bestEffortMode: true });
  return unavailable ? 'unavailable' : 'dev-ino';
}
