import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_EXCLUDES } from '../../../services/backup/excludes.js';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const SERVER_ROOT = join(REPO_ROOT, 'server');
const RESTORE_FILE = 'services/backup/restoreOwners.js';
// The store implementation itself, not a store.
const STORE_IMPLEMENTATIONS = new Set(['lib/jsonIo.js']);

const isRuntimeSource = (file) => !/\.(test|spec)\.js$/.test(file) && !file.startsWith('test/');

/** Server files (relative to server/) that construct a `createCachedStore(...)`. */
export function cachedStoreFiles(files, readSource) {
  return files
    .filter((file) => isRuntimeSource(file) && !STORE_IMPLEMENTATIONS.has(file))
    .filter((file) => /\bcreateCachedStore\s*\(/.test(readSource(file)))
    .sort();
}

/** Server files (relative to server/) a `cachedStoreOwner(path, () => import(...))` row loads. */
export function registeredOwnerFiles(restoreSource) {
  const owners = new Set();
  const row = /cachedStoreOwner\(\s*'[^']+'\s*,\s*\(\)\s*=>\s*import\('([^']+)'\)/g;
  for (const [, specifier] of restoreSource.matchAll(row)) {
    owners.add(relative(SERVER_ROOT, resolve(dirname(join(SERVER_ROOT, RESTORE_FILE)), specifier)).replaceAll('\\', '/'));
  }
  return owners;
}

// Stores whose file the backup never carries, so a restore cannot replace it
// underneath the cache. Each path must stay an anchored DEFAULT_EXCLUDES entry.
const BACKUP_EXCLUDED_STORES = Object.freeze({
  'services/modelScan.js': 'model-scans.json',
  'services/modelManifest.js': 'model-manifest.json',
});

/** Cached-store files that are neither a registered live-restore owner nor an excluded data path. */
export function unguardedCachedStores(stores, owners, excludedStores, excludePaths) {
  return stores.filter((file) => {
    if (owners.has(file)) return false;
    const path = excludedStores[file];
    return !(path && excludePaths.has(`/${path}`));
  });
}

const sourceFiles = () => trackedFiles(SERVER_ROOT, ['*.js']);
const readServer = (file) => readText(join(SERVER_ROOT, file));
const excludePaths = new Set(DEFAULT_EXCLUDES.map((entry) => entry.path));

// A cached store keeps serving its pre-restore object after a live file restore
// and writes it back over the restored file unless the restore invalidates it
// (seven fixes registered owners one at a time before this guard).
describe('createCachedStore stores vs live file restore', () => {
  it('every cached store is a registered restore owner or writes a backup-excluded file', () => {
    const stores = cachedStoreFiles(sourceFiles(), readServer);
    expect(stores.length).toBeGreaterThan(0);
    const owners = registeredOwnerFiles(readServer(RESTORE_FILE));
    expect(
      unguardedCachedStores(stores, owners, BACKUP_EXCLUDED_STORES, excludePaths),
      `Register cachedStoreOwner('<data path>', () => import('...')) in ${RESTORE_FILE}, or exclude the file from backups`,
    ).toEqual([]);
  });

  it('keeps the excluded-store allowlist honest', () => {
    const stores = new Set(cachedStoreFiles(sourceFiles(), readServer));
    const owners = registeredOwnerFiles(readServer(RESTORE_FILE));
    for (const [file, path] of Object.entries(BACKUP_EXCLUDED_STORES)) {
      expect(stores.has(file), `${file} no longer builds a cached store; drop it from the allowlist`).toBe(true);
      expect(owners.has(file), `${file} is a restore owner now; drop it from the allowlist`).toBe(false);
      expect(readServer(file), `${file} no longer names ${path}`).toContain(`'${path}'`);
      expect(excludePaths.has(`/${path}`), `/${path} is no longer a backup exclude`).toBe(true);
    }
  });

  it('flags a store whose owner row is removed (bypass probe)', () => {
    const stores = cachedStoreFiles(sourceFiles(), readServer);
    const owners = registeredOwnerFiles(readServer(RESTORE_FILE));
    expect(owners.has('services/feeds.js')).toBe(true);
    const without = new Set([...owners].filter((file) => file !== 'services/feeds.js'));
    expect(unguardedCachedStores(stores, without, BACKUP_EXCLUDED_STORES, excludePaths)).toEqual(['services/feeds.js']);
  });
});
