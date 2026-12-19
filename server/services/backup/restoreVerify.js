/**
 * Restore preflight checks, snapshot scope verification and the transfer-only federation identity fence.
 */

import { walkTree } from '../../lib/walkTree.js';
import { lstat, readdir, realpath, stat } from 'fs/promises';
import { basename, dirname, join, isAbsolute } from 'path';
import { PATHS, readJSONFileStrict, safeJSONParse, sha256File, sha256Text } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isSafeSubdirFilter } from '../../lib/sharedSchemas.js';
import { resetInstanceIdCache } from '../instanceIdentity.js';
import { MANIFEST_ABSENT, legacyDbMetadataDomains, legacyDbMetadataMessage, usesFileEscapeHatch } from './snapshots.js';
import { IDENTITY_FILE, RESTORE_CREDENTIAL_FILES, isIdentityPath, isOsMetadataFile, isRestorePreservedPath, restoreScopeTouchesDirectory } from './excludes.js';
import { hashSnapshotLink, manifestDataEntries, snapshotRelativePath } from './manifest.js';
import { BACKUP_PROCESS_IDLE_TIMEOUT_MS } from './rsync.js';
import { readCredentialFile } from './restoreCredentials.js';

// `-ii` heartbeats once per file rsync finishes deciding about, so a single
// file whose `--checksum` digest outlasts the idle deadline still emits
// nothing for its whole duration (#7302). The digest reads BOTH copies — the
// snapshot side and the live side — so a restore floors its idle timeout at
// 2x the largest in-scope file over this throughput. Sized near the bottom of
// a healthy network/iCloud destination (~25 MB/s observed), the floor keeps
// the tight default for small trees and relaxes only where a long silence is
// explainable.
const RESTORE_DIGEST_WORST_CASE_BPS = 10 * 1024 * 1024;

const containsCosFiles = paths => [...paths.keys()].some(path => path.toLowerCase().startsWith('cos/'));

const IDENTITY_UNREADABLE = Symbol('identity-unreadable');

function parseIdentityId(bytes) {
  const value = safeJSONParse(bytes.toString('utf8'), IDENTITY_UNREADABLE);
  if (value === IDENTITY_UNREADABLE) return value;
  const id = value?.self?.instanceId;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Whether this restore installs the snapshot's instances.json. Decided before
 * the integrity preflight so preview and execution exclude the same bytes. An
 * unreadable live file counts as an identity (fail closed): only adoption
 * replaces it, since its owner cannot be known.
 */
export async function resolveIdentityRestore(snapshotBytes, adoptIdentity) {
  const notInstalled = { installs: false, preserved: null, adopted: null };
  if (!snapshotBytes) return notInstalled;
  const snapshotId = parseIdentityId(snapshotBytes);
  const liveId = await readCredentialFile(join(PATHS.data, IDENTITY_FILE))
    .then(bytes => bytes && parseIdentityId(bytes))
    .catch(error => {
      if (error.code === 'BACKUP_RESTORE_UNSAFE_CREDENTIAL') throw error;
      return IDENTITY_UNREADABLE;
    });
  if (liveId !== IDENTITY_UNREADABLE && (liveId === null || liveId === snapshotId)) {
    return { installs: true, preserved: null, adopted: null };
  }
  const ids = {
    liveInstanceId: liveId === IDENTITY_UNREADABLE ? null : liveId,
    snapshotInstanceId: snapshotId === IDENTITY_UNREADABLE ? null : snapshotId,
  };
  return adoptIdentity
    ? { installs: true, preserved: null, adopted: ids }
    : { ...notInstalled, preserved: ids };
}

// `beforeTransfer`: nothing was written, so the caller must not report a partial restore.
export const identityChangedError = () => Object.assign(new ServerError(
  'This machine\'s federation identity (instances.json) changed after the restore was checked. Nothing was restored; preview the restore again.',
  { status: 409, code: 'BACKUP_RESTORE_IDENTITY_CHANGED' },
), { beforeTransfer: true });

const snapshotFileIntegrityError = (snapshotId, unmanifestedPath = null) => new ServerError(
  // Name the offending entry: without it the operator is told their only backup
  // failed integrity and given nothing to act on.
  `Snapshot file integrity check failed: ${snapshotId}${unmanifestedPath ? ` (unmanifested file: ${unmanifestedPath})` : ''}`,
  { status: 409, code: 'BACKUP_FILE_INTEGRITY_FAILED' },
);

/**
 * Inventory the entries rsync can transfer. Only regular bytes contribute to
 * the checksum idle deadline. Historical manifests also hashed readable links.
 */
async function snapshotScopeInventory(srcDir, subdirFilter, isSkippedPath, tracksLinks) {
  const paths = new Map();
  let largestFileBytes = 0;
  const scopePath = subdirFilter ? join(srcDir, subdirFilter) : srcDir;
  const scopeInfo = await lstat(scopePath).catch(err => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!scopeInfo) return { paths, largestFileBytes };
  if (subdirFilter) {
    const root = await realpath(srcDir);
    const parent = snapshotRelativePath(srcDir, dirname(scopePath));
    if (await realpath(dirname(scopePath)) !== join(root, parent)) {
      throw new Error('Snapshot scope crosses a symbolic link');
    }
  }

  const candidates = scopeInfo.isDirectory()
    ? (await walkTree(scopePath))
      .filter(entry => entry.isFile() || entry.isSymbolicLink())
      .map(entry => join(entry.parentPath, entry.name))
    : [scopePath];

  for (const filePath of candidates) {
    const name = snapshotRelativePath(srcDir, filePath);
    if (!name || name.startsWith('../') || isAbsolute(name)) throw new Error('Snapshot entry escaped the data directory');
    if (isOsMetadataFile(basename(filePath)) || isSkippedPath(name)) continue;

    const info = await lstat(filePath);
    if (info.isSymbolicLink() && tracksLinks) {
      paths.set(name, 'link');
      continue;
    }
    const fileInfo = info.isSymbolicLink()
      ? await stat(filePath).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      })
      : info;
    if (!fileInfo?.isFile()) continue;
    paths.set(name, 'file');
    if (fileInfo.size > largestFileBytes) largestFileBytes = fileInfo.size;
  }

  return { paths, largestFileBytes };
}

async function assertRestoreStorageCompatible(srcDir, inventory, snapshotId) {
  // Match dumpPostgres: an uninitialized backend still requires PostgreSQL.
  if (usesFileEscapeHatch()) return;
  if (!inventory) throw snapshotFileIntegrityError(snapshotId);
  const regularPaths = [...inventory.paths].filter(([, kind]) => kind === 'file').map(([name]) => name);
  const domains = await legacyDbMetadataDomains(srcDir, regularPaths);
  if (domains.length) {
    throw new ServerError(
      legacyDbMetadataMessage(domains),
      { status: 409, code: 'BACKUP_LEGACY_DB_METADATA', context: { domains } },
    );
  }
}

export async function verifySnapshotFiles(snapshotDir, srcDir, snapshotId, subdirFilter, { preserveIdentity, credentials }) {
  const isSkippedPath = preserveIdentity
    ? path => isRestorePreservedPath(path) || isIdentityPath(path)
    : isRestorePreservedPath;
  // A unique fallback distinguishes a genuinely absent legacy manifest from an
  // existing file whose parsed value is JSON null.
  const manifestRead = await readJSONFileStrict(
    join(snapshotDir, 'manifest.json'),
    MANIFEST_ABSENT,
    { logError: false },
  );
  if (!manifestRead.ok) {
    throw new ServerError(`Snapshot integrity manifest is unreadable: ${snapshotId}`, {
      status: 409,
      code: 'BACKUP_MANIFEST_UNREADABLE',
    });
  }
  if (manifestRead.value === MANIFEST_ABSENT) {
    // No manifest to verify against, but the restore's idle-deadline floor
    // still needs the largest in-scope file. PostgreSQL also needs a complete
    // inventory to reject ignored legacy metadata; only the file escape hatch
    // can retain the old best-effort behavior when inventory fails.
    const legacyInventory = await snapshotScopeInventory(srcDir, subdirFilter, isSkippedPath, false).catch(() => null);
    await assertRestoreStorageCompatible(srcDir, legacyInventory, snapshotId);
    return {
      verification: {
        status: 'unverified',
        reason: 'manifest_absent',
        checkedFiles: 0,
        largestFileBytes: legacyInventory?.largestFileBytes ?? 0,
      },
      restoresCosFiles: legacyInventory
        ? containsCosFiles(legacyInventory.paths)
        : restoreScopeTouchesDirectory(subdirFilter?.toLowerCase(), 'cos'),
    };
  }

  const manifestEntries = await manifestDataEntries(manifestRead.value, srcDir, subdirFilter, isSkippedPath);
  if (!manifestEntries) {
    throw new ServerError(`Snapshot integrity manifest is invalid: ${snapshotId}`, {
      status: 409,
      code: 'BACKUP_MANIFEST_INVALID',
    });
  }
  const { selected, dataPaths, tracksLinks, skippedLinkDescendants } = manifestEntries;
  if (skippedLinkDescendants) {
    console.log(`ℹ️ Backup restore skipped ${skippedLinkDescendants} historical manifest entries under symbolic links`);
  }

  // Hash agreement is insufficient if rsync can also copy files the manifest
  // never recorded. Rebuild the inventory in the selected
  // scope and reject additions before rsync reads or overwrites anything.
  const inventory = await snapshotScopeInventory(srcDir, subdirFilter, isSkippedPath, tracksLinks)
    .catch(() => null);
  if (!inventory) throw snapshotFileIntegrityError(snapshotId);
  await assertRestoreStorageCompatible(srcDir, inventory, snapshotId);
  const { paths: snapshotPaths, largestFileBytes } = inventory;
  const unmanifested = [...snapshotPaths.keys()].find(entry => !dataPaths.has(entry))
    ?? [...credentials.keys()].find(entry => !dataPaths.has(entry));
  if (unmanifested) throw snapshotFileIntegrityError(snapshotId, unmanifested);

  for (const { name, filePath, expectedHash, kind } of selected) {
    if (RESTORE_CREDENTIAL_FILES.includes(name)) {
      // Verify the exact buffer the private writer will publish.
      const bytes = credentials.get(name);
      if (!bytes || sha256Text(bytes) !== expectedHash) throw snapshotFileIntegrityError(snapshotId);
      continue;
    }
    if (snapshotPaths.get(name) !== (kind === 'link' ? 'link' : 'file')) {
      throw snapshotFileIntegrityError(snapshotId);
    }
    const actualHash = await (kind === 'link' ? hashSnapshotLink(filePath) : sha256File(filePath)).catch(() => null);
    if (!actualHash || actualHash !== expectedHash) {
      throw snapshotFileIntegrityError(snapshotId);
    }
  }

  return {
    verification: { status: 'verified', checkedFiles: selected.length, largestFileBytes },
    restoresCosFiles: containsCosFiles(snapshotPaths),
  };
}

/**
 * Idle deadline for a restore's rsync. `--checksum` digests BOTH copies of a
 * same-size file before rsync reports the entry, so the largest in-scope file
 * bounds the longest silence a healthy scan can produce: floor the deadline at
 * both copies over a conservative worst-case throughput. A scope holding only
 * small files keeps the default — the relaxed deadline is spent only where a
 * long silence is explainable (#7302).
 */
export function restoreIdleTimeoutMs(largestFileBytes = 0) {
  const digestMs = (2 * largestFileBytes * 1000) / RESTORE_DIGEST_WORST_CASE_BPS;
  return Math.max(BACKUP_PROCESS_IDLE_TIMEOUT_MS, Math.ceil(digestMs));
}

// rsync's filters and manifest keys match the snapshot entry's spelling.
// Resolve aliases recognized by the source filesystem without following links.
export async function snapshotFilterSpelling(srcDir, filter) {
  if (!filter) return filter;
  const parts = filter.split('/');
  const spelling = [];
  for (const [index, part] of parts.entries()) {
    const dir = join(srcDir, ...spelling);
    const entry = await lstat(join(dir, part)).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (!entry || (index < parts.length - 1 && !entry.isDirectory())) return filter;
    const names = await readdir(dir);
    const name = names.includes(part) ? part : names.find(name =>
      isSafeSubdirFilter(name) && name.toLowerCase() === part.toLowerCase()
    );
    if (!name) return filter;
    spelling.push(name);
  }
  return spelling.join('/');
}

/**
 * Peer-execution identity fence: shorter-lived than the domain owners. It wraps
 * ONLY the file transfer, never reconciliation, and only when this restore
 * installs instances.json (resolveIdentityRestore). The decision was made
 * before verification, so it is re-checked here under the identity writer lock:
 * a live identity written since then (first pairing, ensureSelf) must not be
 * overwritten without adoption. The memoized instance id is dropped even after
 * a partial transfer, so the process never stamps an id the file no longer holds.
 */
export async function transferWithIdentityFence({ installsIdentity, assertIdentityUnchanged, transferFiles }) {
  if (!installsIdentity) return transferFiles();
  const [{ withPeerExecutionIdentityRestore }, { resetSelfInstanceIdCache }] = await Promise.all([
    import('../peer/peerExecutionRuntime.js'),
    import('../../lib/peer/peerHttpClient.js'),
  ]);
  return withPeerExecutionIdentityRestore(async () => {
    await assertIdentityUnchanged();
    try {
      return await transferFiles();
    } finally {
      resetInstanceIdCache();
      resetSelfInstanceIdCache();
    }
  });
}
