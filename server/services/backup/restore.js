/**
 * Snapshot file restore: preflight inventory and integrity verification, the
 * instance-identity and live-owner fences, legacy ledger/config adoption, the
 * rsync transfer and post-restore reconciliation.
 */

import { walkTree } from '../../lib/walkTree.js';
import { lstat, readdir, realpath, rename, stat } from 'fs/promises';
import { basename, dirname, join, isAbsolute } from 'path';
import { PATHS, readJSONFileStrict, safeJSONParse, sha256File, sha256Text } from '../../lib/fileUtils.js';
import { acquireBackupSnapshotCut } from '../../lib/backupSnapshotBoundary.js';
import { APPLIED_LEDGER_RELPATH, LEGACY_APPLIED_LEDGER_RELPATH } from '../../../scripts/lib/migrationLedger.js';
import { ServerError } from '../../lib/errorHandler.js';
import { getAIToolkitInstance } from '../../lib/aiToolkitState.js';
import { isSafeSubdirFilter } from '../../lib/sharedSchemas.js';
import { reloadSettings, withLiveSettingsRestore } from '../settings.js';
import { BRAIN_STORE_SCHEMA_VERSION, invalidateAllCaches as invalidateBrainCaches, withLiveRestore as withLiveBrainRestore } from '../brain/brainStorage.js';
import {
  convertRestoredLegacySplitStores, describeLegacySplitStores, hasUnrestorableScopedInbox, snapshotLegacySplitStores,
} from '../backupLegacyStores.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { resetInstanceIdCache } from '../instanceIdentity.js';
import {
  MANIFEST_ABSENT, assertExplicitSnapshotSourceSafe, assertSnapshotRestorable, legacyDbMetadataDomains,
  legacyDbMetadataMessage, resolveSnapshotPath, usesFileEscapeHatch, withSnapshotRead,
} from './snapshots.js';
import {
  IDENTITY_FILE, OS_METADATA_RSYNC_EXCLUDES, PRIVATE_DIRECTORY_RSYNC_EXCLUDE, RESTORE_CREDENTIAL_FILES,
  RESTORE_CREDENTIAL_RSYNC_EXCLUDES, RESTORE_PRESERVED_RSYNC_EXCLUDES, isIdentityPath,
  isOsMetadataFile, isRestorePreservedPath, restoreScopeIsPreservedFile,
} from './excludes.js';
import { hashSnapshotLink, manifestDataEntries, snapshotRelativePath } from './manifest.js';
import { BACKUP_PROCESS_IDLE_TIMEOUT_MS, runRsync } from './rsync.js';
import { readCredentialFile, readSnapshotCredentials, scopeTouchesPrivateDirectory, transferWithCredentials } from './restoreCredentials.js';
import { planRestoreTypeConflicts, removeRestoreTypeConflicts } from './restoreTypeConflicts.js';
import { requireManagedVisitorCredentialRestore } from '../bootHookRegistry.js';

// `-ii` heartbeats once per file rsync finishes deciding about, so a single
// file whose `--checksum` digest outlasts the idle deadline still emits
// nothing for its whole duration (#7302). The digest reads BOTH copies — the
// snapshot side and the live side — so a restore floors its idle timeout at
// 2x the largest in-scope file over this throughput. Sized near the bottom of
// a healthy network/iCloud destination (~25 MB/s observed), the floor keeps
// the tight default for small trees and relaxes only where a long silence is
// explainable.
const RESTORE_DIGEST_WORST_CASE_BPS = 10 * 1024 * 1024;

// Preserve the driver diagnostic in the restore report, including a pg
// AggregateError with an empty message and useful codes on its members.
function describeReconcileFailure(reason) {
  if (reason?.code === 'DATABASE_UNAVAILABLE' && reason.cause) reason = reason.cause;
  if (reason?.message) return reason.message;
  if (Array.isArray(reason?.errors)) {
    const parts = [...new Set(reason.errors.map(err => err?.code || err?.message).filter(Boolean))];
    if (parts.length > 0) return parts.join(', ');
  }
  return reason?.code || String(reason);
}

const touchesDirectory = (scope, dir) => !scope || scope === dir || scope.startsWith(`${dir}/`);

const restoresFile = (scope, path) => !scope || scope === path || path.startsWith(`${scope}/`);

// A scope overlaps a directory when it contains the directory or lies inside it.
const restoresPath = (scope, path) => restoresFile(scope, path) || touchesDirectory(scope, path);

const restoresMediaScope = scope => ['images', 'videos', 'video-thumbnails', 'video-history.json', 'media-collections', 'media-collections.json']
  .some(path => touchesDirectory(scope, path));

const containsCosFiles = paths => [...paths.keys()].some(path => path.toLowerCase().startsWith('cos/'));

const buildReconciliationError = (failures, cause, suffix = 'restored data') => new Error(
  `Live restore cache reconciliation failed (${failures.join('; ')}). Restart PortOS before relying on ${suffix}.`,
  { cause },
);

// A restored gallery image's `restoredAt` stamp is a sidecar write under the
// backup asset-publication lease, which would wait out the snapshot cut the
// restore holds while it reconciles, so this pass runs once the cut releases.
async function clearRestoredImageTombstones(scope) {
  if (!restoresMediaScope(scope)) return;
  const { clearRestoredMediaTombstones } = await import('../mediaRestoreTombstones.js');
  await clearRestoredMediaTombstones().catch((error) => {
    throw buildReconciliationError([`restored image delete records: ${describeReconcileFailure(error)}`], error, 'restored media');
  });
}

async function collectSettledFailures(tasks) {
  if (tasks.length === 0) return { failures: [], cause: undefined };
  const results = await Promise.allSettled(tasks.map(({ run }) => Promise.resolve().then(run)));
  const failures = results.flatMap((result, index) => result.status === 'rejected'
    ? [`${tasks[index].label}: ${describeReconcileFailure(result.reason)}`]
    : []);
  const cause = results.find(result => result.status === 'rejected')?.reason;
  return { failures, cause };
}

// Post-owner reconciliation passes that write back through domain queues
// (mutateVideoHistory / autonomousJobs.createJob), so they run once domain
// owners release while the snapshot cut is still held.
function collectPostOwnerReconcileFailures(scope) {
  return collectSettledFailures([
    ...(restoresMediaScope(scope)
      ? [{ label: 'restored media delete records', run: async () => {
        const { clearRestoredMediaTombstones } = await import('../mediaRestoreTombstones.js');
        await clearRestoredMediaTombstones({ images: false });
      } }] : []),
    // Migration 359 converts this plan once, at boot, so a plan restored from a
    // pre-359 snapshot would otherwise stay legacy and unrunnable: a folder
    // restore keeps the live ledger (359 never re-runs), and a full restore's
    // ledger only re-runs it on the next boot.
    ...(restoresFile(scope, 'cos/quota-burn.json')
      ? [{ label: 'quota-burn plan conversion', run: async () => {
        const { reconcileRestoredQuotaBurnPlan } = await import('../quotaBurnConversion.js');
        await reconcileRestoredQuotaBurnPlan();
      } }] : []),
  ]);
}

function collectLiveFileReconcileFailures(scope, ownerRefreshes) {
  const restoresMedia = restoresMediaScope(scope);
  // Restored cron registrations read the configured timezone from the settings cache.
  // Still refresh every owner if settings fail, and report each failure once.
  const settingsReload = Promise.resolve().then(reloadSettings);
  const settingsSettled = Promise.allSettled([settingsReload]);
  return collectSettledFailures([
    ...ownerRefreshes.map(({ label, run }) => ({ label, run: () => settingsSettled.then(() => run()) })),
    ...(touchesDirectory(scope, 'brain')
      ? [{ label: 'Brain cache invalidation', run: invalidateBrainCaches }]
      : []),
    { label: 'settings reload', run: () => settingsReload },
    ...(restoresMedia && !usesFileEscapeHatch()
      ? [{ label: 'media index rebuild', run: async () => {
        const { reconcileMediaAssets } = await import('../mediaAssetIndex/db.js');
        await reconcileMediaAssets({ rebuild: true });
      } }] : []),
  ]);
}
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
async function resolveIdentityRestore(snapshotBytes, adoptIdentity) {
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
const identityChangedError = () => Object.assign(new ServerError(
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

async function verifySnapshotFiles(snapshotDir, srcDir, snapshotId, subdirFilter, { preserveIdentity, credentials }) {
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
        : touchesDirectory(subdirFilter?.toLowerCase(), 'cos'),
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
function restoreIdleTimeoutMs(largestFileBytes = 0) {
  const digestMs = (2 * largestFileBytes * 1000) / RESTORE_DIGEST_WORST_CASE_BPS;
  return Math.max(BACKUP_PROCESS_IDLE_TIMEOUT_MS, Math.ceil(digestMs));
}

/**
 * Restore a snapshot back to PATHS.data using rsync.
 * @param {string} destPath - Path to external drive backup root
 * @param {string} snapshotId - Snapshot ID to restore
 * @param {object} options
 * @param {boolean} [options.dryRun=true] - If true, do not write any files
 * @param {string|null} [options.subdirFilter=null] - Limit restore to a subdirectory
 * @param {boolean} [options.adoptIdentity=false] - Install a snapshot's different
 *   federation identity (instances.json) over the live one; only for replacing a
 *   retired machine. Without it the live identity is preserved (`identityPreserved`).
 */
export async function restoreSnapshot(destPath, snapshotId, { dryRun = true, subdirFilter: requestedFilter = null, source, adoptIdentity = false } = {}) {
  return maintenance.run('backup', `restore:${String(snapshotId).slice(0, 240)}`, () => restoreSnapshotAdmitted(destPath, snapshotId,
    { dryRun, requestedFilter, source, adoptIdentity }));
}

async function restoreSnapshotAdmitted(destPath, snapshotId, { dryRun, requestedFilter, source, adoptIdentity }) {
  // Canonicalize once: manifest selection, the inventory and the rsync include
  // chain each spell the filter differently, so `brain/` or `./brain` would
  // select nothing yet verify clean. An all-dot/empty filter means no filter.
  const subdirFilter = typeof requestedFilter === 'string'
    ? requestedFilter.split('/').filter(part => part && part !== '.').join('/') || null
    : requestedFilter;
  const resolved = resolveSnapshotPath(destPath, snapshotId, source);
  await assertExplicitSnapshotSourceSafe(resolved, snapshotId);

  // Defense-in-depth for non-route callers (the route already validates via
  // subdirFilterSchema). subdirFilter is interpolated into an rsync include arg,
  // so a `*` would override the filter chain (restoring everything) and `..`
  // would traverse out of the snapshot subdir. Reuse the same predicate the
  // schema does so the two can't drift — see issue #1822.
  if (requestedFilter != null && (String(requestedFilter).startsWith('/') || (subdirFilter != null && !isSafeSubdirFilter(subdirFilter)))) {
    throw new Error(`Invalid subdirFilter: ${requestedFilter}`);
  }
  // Refused for previews too, before any verification or transfer, so a preview
  // never promises a restore that execution would silently skip.
  if (restoreScopeIsPreservedFile(subdirFilter)) {
    throw new ServerError(
      'The selected path is machine-local authority, recovery data or unpublished scratch and is excluded from restore. Select a backed-up application record or directory. Reconcile local authority and unresolved owners on this machine (see docs/STORAGE.md#workflow-maintenance-journal).',
      { status: 400, code: 'BACKUP_RESTORE_MACHINE_LOCAL' },
    );
  }

  // Hold the source from before the restorability and integrity preflight
  // until rsync has closed (and, for execution, caches are reconciled), so
  // neither explicit deletion nor retention can remove verified bytes while
  // rsync still reads them (#10898).
  return withSnapshotRead(resolved.snapshotDir, snapshotId,
    () => restoreHeldSnapshot(resolved, snapshotId, { dryRun, subdirFilter, adoptIdentity: adoptIdentity === true }));
}

// rsync's filters and manifest keys match the snapshot entry's spelling.
// Resolve aliases recognized by the source filesystem without following links.
async function snapshotFilterSpelling(srcDir, filter) {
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

async function restoreHeldSnapshot({ snapshotDir, currentSource }, snapshotId, { dryRun, subdirFilter, adoptIdentity }) {
  await assertSnapshotRestorable(snapshotDir, snapshotId, currentSource);
  const srcDir = join(snapshotDir, 'data');
  // Older snapshots stored media collections in one JSON file. The folder
  // alias remains useful for those snapshots, but the file must be the scope
  // verified and transferred so conversion 059 receives the restored bytes.
  let effectiveFilter = await snapshotFilterSpelling(srcDir, subdirFilter);
  if (effectiveFilter === 'media-collections') {
    const [legacyFile, currentDirectory] = await Promise.all([
      lstat(join(srcDir, 'media-collections.json')).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)),
      lstat(join(srcDir, 'media-collections')).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)),
    ]);
    if (legacyFile?.isFile() && !currentDirectory) effectiveFilter = 'media-collections.json';
  }

  // Run the preflight independently for preview and execution. A preview is an
  // aid to confirmation, not an integrity lease: snapshot bytes may change
  // between requests, especially on removable or network-backed destinations.
  const credentials = await readSnapshotCredentials(srcDir, subdirFilter);
  // Decide adoption from the same bytes integrity verification and publication
  // use. The identity fence rechecks the live side against those staged bytes.
  const snapshotIdentity = credentials.get(IDENTITY_FILE);
  const identity = await resolveIdentityRestore(snapshotIdentity, adoptIdentity);
  if (!identity.installs) credentials.delete(IDENTITY_FILE);
  const { verification, restoresCosFiles } = await verifySnapshotFiles(snapshotDir, srcDir, snapshotId, effectiveFilter, { preserveIdentity: !identity.installs, credentials });
  // A full restore installs the snapshot's ledger too, so the next boot re-runs
  // whatever it lacks; only a folder restore can leave restored files behind
  // migrations the live ledger already records.
  const ledgerGap = effectiveFilter ? await migrationLedgerGap(srcDir) : undefined;
  // Split migrations gate on their output, so neither ledger re-runs them over
  // a restored monolith; restore converts those stores itself (#12626). A full
  // restore installs the snapshot's ledger, so the migrations it lacks before a
  // split are replayed with that split, in order (#12813).
  const legacyStores = await snapshotLegacySplitStores(srcDir, effectiveFilter, {
    ledger: effectiveFilter ? null : await readSnapshotMigrationLedger(srcDir),
  });
  if (await hasUnrestorableScopedInbox(srcDir, effectiveFilter, legacyStores, BRAIN_STORE_SCHEMA_VERSION)) {
    throw new ServerError(
      'The selected scope contains brain/inbox_log.jsonl without a usable newer Brain inbox. '
      + 'A scoped restore keeps the live migration ledger, so it cannot convert these captures. '
      + 'If the snapshot has a readable ledger with migrations 081 and 200 pending, preview a full file restore to replay them in order. '
      + 'For a scoped recovery, upgrade a disposable copy of the snapshot first, then restore from a fresh snapshot of that copy.',
      { status: 409, code: 'BACKUP_RESTORE_LEGACY_BRAIN_INBOX' },
    );
  }
  const legacyLedger = await snapshotLegacyLedger(srcDir, effectiveFilter);
  const restoreNotes = (restoredLegacy, restoredLegacyLedger = legacyLedger) => ({
    ...(ledgerGap !== undefined && { ledgerGap }),
    ...(restoredLegacy.stores.length > 0 && { restoredLegacyStores: restoredLegacy.stores }),
    ...(restoredLegacy.migrations && { restoredLegacyMigrations: restoredLegacy.migrations }),
    ...(restoredLegacyLedger && { restoredLegacyLedger }),
    ...(identity.preserved && { identityPreserved: identity.preserved }),
    ...(identity.adopted && { identityAdopted: identity.adopted }),
  });

  // Restore must compare destination bytes even when size and mtime match.
  // Rsync's default quick-check would otherwise report a successful no-op for
  // equal-length edits that retain the snapshot timestamp.
  //
  // `-ii` is what keeps that affordable. `--checksum` makes rsync digest BOTH
  // copies of every file in scope, and a file that turns out to match emits
  // nothing under plain `--itemize-changes`/`--progress` — those report only
  // transferring files. A preview of a large unchanged tree therefore runs
  // silent for as long as the digest takes, and runRsync's idle watchdog
  // (BACKUP_PROCESS_IDLE_TIMEOUT_MS) SIGKILLs a perfectly healthy restore.
  // Doubling itemize makes rsync report unchanged entries too (`.f <path>`),
  // one line per file digested, which is what keeps the watchdog fed. The
  // changed-file count runRsync returns skips unchanged entries.
  //
  // It must be the SHORT `-ii`, and it is deliberately not `--info=progress2`:
  // macOS ships openrsync, where the long `--itemize-changes` does NOT stack
  // when repeated and `--info=progress2` is rejected outright as an unknown
  // option (it arrived in rsync 3.1). `-ii` behaves identically on openrsync
  // and rsync 3.x, so no version probe is needed. See issue #7299.
  //
  // Before the include chain below: rsync takes the FIRST matching rule, so an
  // exclude placed after `--include=/<filter>/***` would never be consulted.
  // The inventory skips preserved paths. Credential records stay in the
  // inventory and are excluded here because they have their own writer.
  const flags = ['-ii', '--checksum', ...OS_METADATA_RSYNC_EXCLUDES, ...RESTORE_PRESERVED_RSYNC_EXCLUDES,
    ...RESTORE_CREDENTIAL_RSYNC_EXCLUDES,
    // The directory-wide include for a selective restore also matches parent
    // metadata. Keep private directory permissions outside unrelated scopes.
    ...(!scopeTouchesPrivateDirectory(effectiveFilter) ? [PRIVATE_DIRECTORY_RSYNC_EXCLUDE] : [])];
  if (dryRun) flags.push('--dry-run');
  if (effectiveFilter) {
    // Anchored with a leading `/` — rsync matches an unanchored pattern against
    // the END of every path, so a bare `youtube/***` would also restore
    // `data/brain/youtube/**` over live files the user never selected. The
    // integrity preflight above scopes itself to `data/<filter>/**` only, so an
    // unanchored transfer overwrites bytes it never verified.
    // Exact files need their own rule: rsync 3 excludes a file from the directory-only /*** pattern.
    const parts = effectiveFilter.split('/');
    for (let i = 1; i < parts.length; i++) flags.push(`--include=/${parts.slice(0, i).join('/')}/`);
    flags.push(`--include=/${effectiveFilter}`);
    flags.push(`--include=/${effectiveFilter}/***`);
    flags.push('--exclude=*');
  }

  // The preflight just walked the scope, so its largest file is free — one
  // file whose digest outlasts the default deadline emits no `-ii` heartbeat
  // until it finishes (#7302), so this restore's idle floor scales to it.
  const idleTimeoutMs = restoreIdleTimeoutMs(verification.largestFileBytes);
  let typeConflicts = [];
  const conflictNotes = () => typeConflicts.length ? { typeConflicts: typeConflicts.map(({ finding }) => finding) } : {};
  const transferFiles = async () => {
    // Execution reads the live shape again under the restore owners.
    typeConflicts = await planRestoreTypeConflicts(srcDir, PATHS.data, effectiveFilter);
    // GNU rsync needs --force to model a non-empty directory replacement
    // even in dry-run mode. Real transfers remove only the checked paths.
    const previewFlags = dryRun && typeConflicts.length ? [...flags, '--force'] : flags;
    const transfer = () => transferWithCredentials(credentials, PATHS.data, async () => {
      if (!dryRun) await removeRestoreTypeConflicts(PATHS.data, typeConflicts);
      return runRsync(srcDir, PATHS.data, previewFlags, { idleTimeoutMs });
    }, { dryRun, scope: effectiveFilter });
    const withLiveProvidersRestore = getAIToolkitInstance()?.withLiveProvidersRestore;
    // Only the toolkit's legacy provider file shares this write queue. Hold it
    // through publication and invalidate its cached file after the transfer.
    return !dryRun && credentials.has('providers.json') && withLiveProvidersRestore
      ? withLiveProvidersRestore(transfer)
      : transfer();
  };
  // A preview holds no owner, fences no identity and reconciles no cache.
  if (dryRun) {
    const changedFiles = await transferFiles();
    return { dryRun, snapshotId, subdirFilter, changedFiles, verification, ...conflictNotes(), ...restoreNotes(describeLegacySplitStores(legacyStores)) };
  }

  const scope = effectiveFilter?.toLowerCase();
  console.log(`💾 Restore starting: snapshot ${snapshotId}${effectiveFilter ? ` (filter ${effectiveFilter})` : ''}`);
  let restoredLegacy = { stores: [], migrations: null };
  let restoredLegacyLedger = legacyLedger;
  // Conversion parks live stores, so it runs only after a successful transfer,
  // and before reconciliation so the Brain caches drop the parked records. It
  // follows ledger adoption so a replay reads the ledger the boot would read.
  const changedFiles = await transferAndReconcileLiveFiles({
    scope, srcDir, filter: effectiveFilter,
    transfer: async () => {
      const eventLog = restoresCosFiles ? await import('../agent/agentRunEventLog.js') : null;
      const changed = await transferWithIdentityFence({
        installsIdentity: identity.installs,
        assertIdentityUnchanged: async () => {
          const current = await resolveIdentityRestore(snapshotIdentity, adoptIdentity);
          if (JSON.stringify(current) !== JSON.stringify(identity)) throw identityChangedError();
        },
        transferFiles: eventLog ? () => eventLog.withRunEventLogRestore(transferFiles) : transferFiles,
      });
      if (eventLog) {
        const marker = await eventLog.appendMindEvent({
          kind: 'mind.checkpoint.restored',
          data: { snapshotId, scope: scope ? 'data/cos' : 'data' },
        });
        if (!marker.appended && !marker.duplicate) {
          throw new Error('The Persistent Mind checkpoint marker could not be recorded', { cause: new Error(marker.error) });
        }
      }
      if (legacyLedger) restoredLegacyLedger = await adoptRestoredLegacyLedger(legacyLedger);
      restoredLegacy = await convertRestoredLegacySplitStores(legacyStores);
      return changed;
    },
  });
  await clearRestoredImageTombstones(scope);
  console.log(`💾 Restore complete: snapshot ${snapshotId}, ${changedFiles.length} files changed`);
  return { dryRun, snapshotId, subdirFilter, changedFiles, verification, ...conflictNotes(), ...restoreNotes(restoredLegacy, restoredLegacyLedger) };
}

async function readMigrationLedger(path) {
  const { ok, value } = await readJSONFileStrict(path, null, { logError: false });
  return ok && Array.isArray(value) ? value.filter(name => typeof name === 'string') : null;
}

const ledgerPaths = (dataDir) => ({ current: join(dataDir, APPLIED_LEDGER_RELPATH), legacy: join(dataDir, LEGACY_APPLIED_LEDGER_RELPATH) });
const fileExists = (path) => stat(path).then(info => info.isFile(), error => { if (error.code === 'ENOENT') return false; throw error; });

/**
 * The snapshot's migration ledger: `data/migrations.applied.json`, or the
 * `data/migrations/.applied.json` a snapshot from before the May 2026 move of
 * migrations out of `data/` still carries. Null when neither is readable.
 */
async function readSnapshotMigrationLedger(srcDir) {
  const { current, legacy } = ledgerPaths(srcDir);
  return (await readMigrationLedger(current)) ?? (await readMigrationLedger(legacy));
}

/**
 * Whether a full restore of this snapshot must adopt its ledger by hand: the
 * snapshot carries the ledger only at the legacy path. rsync lands that file
 * beside the live `migrations.applied.json` instead of over it, and the runner
 * then keeps the live ledger (a current ledger is authoritative over a legacy
 * one), so nothing would re-run over the restored records (#12355 assumed the
 * two paths coincide). Null when the snapshot carries a current ledger or none.
 * A legacy ledger that does not parse as a list is reported `unreadable` and
 * never adopted: the live ledger is worth more than a broken one, which the
 * runner would rename aside and rebuild from scratch.
 */
async function snapshotLegacyLedger(srcDir, subdirFilter) {
  if (subdirFilter) return null;
  const { current, legacy } = ledgerPaths(srcDir);
  if (await fileExists(current) || !await fileExists(legacy)) return null;
  return { status: await readMigrationLedger(legacy) ? 'pending' : 'unreadable', parkedAs: null };
}

/**
 * Install the restored legacy ledger as the live one, after the transfer and
 * before cache reconciliation: the live ledger is parked beside it (evidence,
 * like a parked split store), and the next migration run starts from the
 * snapshot's list, exactly as a full restore with a current-path ledger does.
 */
async function adoptRestoredLegacyLedger(legacyLedger) {
  if (legacyLedger.status !== 'pending') {
    console.warn(`⚠️ Restore left the live migration ledger in place: the snapshot's ${LEGACY_APPLIED_LEDGER_RELPATH} is unreadable`);
    return legacyLedger;
  }
  const { current, legacy } = ledgerPaths(PATHS.data);
  // Confirmed on the transferred copy before the live ledger moves: parking it
  // and then failing would leave no ledger (or a broken one), which the next
  // boot reads as a fresh install: every migration re-runs and purge migrations
  // are disarmed.
  if (!await readMigrationLedger(legacy)) {
    throw new Error(`Restore transferred no readable ${LEGACY_APPLIED_LEDGER_RELPATH}; the live migration ledger was left unchanged`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const parkedAs = `${basename(current)}.pre-restore-${stamp}`;
  const parkedPath = join(dirname(current), parkedAs);
  const parked = await rename(current, parkedPath).then(
    () => true,
    error => { if (error.code === 'ENOENT') return false; throw error; },
  );
  try {
    await rename(legacy, current);
  } catch (error) {
    if (parked) {
      await rename(parkedPath, current).catch(rollbackError => {
        console.error(`❌ Restore could not roll back the live migration ledger from ${parkedAs}: ${rollbackError.code ?? 'unknown error'}`);
      });
    }
    throw error;
  }
  console.log(`📦 Restore adopted the snapshot's pre-May-2026 migration ledger${parked ? `; previous ledger parked as ${parkedAs}` : ''}`);
  return { status: 'adopted', parkedAs: parked ? parkedAs : null };
}

/**
 * Migrations the live install has applied that the snapshot's ledger lacks:
 * files a folder restore installs from that snapshot may predate them, and no
 * runner revisits a migration the live ledger already records. `null` means
 * unknown — the snapshot (or the live install) has no readable ledger.
 */
async function migrationLedgerGap(srcDir) {
  const snapshotLedger = await readSnapshotMigrationLedger(srcDir);
  const liveLedger = snapshotLedger && await readMigrationLedger(ledgerPaths(PATHS.data).current);
  if (!snapshotLedger || !liveLedger) return null;
  const recorded = new Set(snapshotLedger);
  const names = liveLedger.filter(name => !recorded.has(name));
  return { count: names.length, names };
}

const COS_RESTORE_SCOPES = ['cos', 'cos/config.json', 'cos/state.json', 'cos/agents', 'cos/persistent-mind-journal.json'];
const MEATSPACE_HEALTH_RESTORE_PATHS = ['blood-tests.json', 'epigenetic-tests.json', 'eyes.json', 'health-metrics.json', 'workouts.json']
  .map(name => `meatspace/${name}`);

/**
 * The CoS config a restore of `scope` installs from a snapshot taken before the
 * #6182 split: such a snapshot has no cos/config.json and keeps the settings in
 * the `config` slice of cos/state.json. Null when the snapshot carries its own
 * config.json or the scope leaves cos/state.json alone.
 */
async function snapshotLegacyCosConfig(srcDir, scope, filter) {
  if (scope && scope !== 'cos' && scope !== 'cos/state.json') return null;
  const cosDir = filter?.split('/')[0] ?? 'cos';
  const carriesConfigFile = await stat(join(srcDir, cosDir, 'config.json')).then(
    info => info.isFile(),
    error => { if (error.code === 'ENOENT') return false; throw error; },
  );
  if (carriesConfigFile) return null;
  const stateFile = scope === 'cos/state.json' ? filter : `${cosDir}/state.json`;
  const { ok, value } = await readJSONFileStrict(join(srcDir, stateFile), null, { logError: false });
  const config = ok ? value?.config : null;
  return config && typeof config === 'object' && !Array.isArray(config) ? config : null;
}

// A store whose every write passes one queue or write fence: its
// `withLiveRestore` drains in-flight writes, runs the transfer and holds new
// writes until reconciliation settles. A cached store passes its invalidation
// to `inner`, which runs inside that hold.
function queuedStoreOwner(path, loadOwner) {
  return {
    name: path,
    refreshLabel: `${path} cache invalidation`,
    appliesTo: scope => restoresPath(scope, path),
    hold: async inner => (await loadOwner()).withLiveRestore(inner),
  };
}

// A `createCachedStore` owner, named apart so cachedStoreRestoreOwners.test.js
// can match every cached store to its row.
const cachedStoreOwner = queuedStoreOwner;

/**
 * Domain owners a live file restore holds inside the outer backup snapshot cut,
 * OUTERMOST FIRST — this array order IS the acquisition order, and each owner
 * is released in reverse after everything inside it (transfer plus cache/index
 * reconciliation) has settled. The snapshot cut drains in-flight asset
 * publications BEFORE any domain owner is acquired and stays closed through
 * the post-owner video tombstone pass.
 * `appliesTo` receives the lowercased scope (undefined = full restore);
 * `hold(inner, { srcDir, scope, filter })` acquires the owner, runs `inner`, and
 * releases on every exit; `srcDir` is the verified snapshot's data directory. Domain
 * modules are imported only once every outer owner is held. An owner can pass
 * a reload callback to `inner` to reconcile inside its write fence after a
 * successful or partial transfer. Its refreshLabel identifies reload errors.
 *
 * - App edits can await the task schedule queue, so apps precede that queue.
 * - Schedule mutations can await CoS state, so their queue precedes CoS.
 * - The settings queue stays held through CoS reconciliation.
 * - The visitor credential queue drains writes and holds them through publication.
 * - CoS acquires config then runtime internally (`withLiveCosRestore`) and
 *   refuses a busy daemon/mind/agent with `COS_RESTORE_BUSY`.
 * - The media registry refuses edits for the whole hold and is acquired after
 *   CoS, so its write fence never outlives a refused CoS restore.
 * - Taste answer and summary writes acquire the backup lease, then the taste
 *   profile queue, then `metaMutex` while publishing `AESTHETICS.md`, so the
 *   taste profile owner precedes `digital twin` (`metaMutex`).
 * - Autobiography prompt nudges (`sendStoryPrompt`) hold the config queue, may
 *   reset the prompt bank under the stories queue, and then append a notification,
 *   so autobiography config precedes autobiography stories and both precede
 *   notifications.
 * - Journal edits acquire the Brain record queue, which can append to the
 *   sync log. Bridge commits only read Brain records and journal locations.
 * - Apple Health admission is acquired last, for the same reason: it closes
 *   import/archive admission and drains admitted day cycles (which wait on no
 *   other owner) before the transfer, then reopens after cache invalidation.
 */
const LIVE_FILE_RESTORE_OWNERS = Object.freeze([
  cachedStoreOwner('apps.json', () => import('../apps.js')),
  {
    name: 'task schedule',
    appliesTo: scope => !scope || scope === 'cos' || scope === 'cos/task-schedule.json',
    hold: async (inner) => {
      const { withLiveTaskScheduleRestore } = await import('../taskScheduleStore.js');
      return withLiveTaskScheduleRestore(inner);
    },
  },
  {
    name: 'settings',
    appliesTo: scope => scope === 'settings.json' || scopeTouchesPrivateDirectory(scope),
    hold: inner => withLiveSettingsRestore(inner),
  },
  {
    name: 'managed visitor credentials',
    appliesTo: scope => !scope || scope === 'managed-visitor-credentials.json',
    hold: inner => requireManagedVisitorCredentialRestore()(inner),
  },
  {
    name: 'managed untrusted-content credentials',
    appliesTo: scope => !scope || scope === 'managed-untrusted-credentials.json',
    hold: async (inner) => {
      const { getManagedUntrustedCredentialStore } = await import('../managedUntrustedCredentials.js');
      return getManagedUntrustedCredentialStore().withLiveCredentialRestore(inner);
    },
  },
  {
    name: 'CoS config and runtime',
    appliesTo: scope => !scope || COS_RESTORE_SCOPES.includes(scope) || scope.startsWith('cos/agents/'),
    hold: async (inner, { srcDir, scope, filter }) => {
      const snapshotLegacyConfig = await snapshotLegacyCosConfig(srcDir, scope, filter);
      const { withLiveCosRestore } = await import('../cos/cosState.js');
      return withLiveCosRestore(inner, { snapshotLegacyConfig });
    },
  },
  {
    name: 'media model registry',
    appliesTo: scope => !scope || scope === 'media-models.json',
    hold: async (inner) => {
      const { withLiveMediaModelsRestore } = await import('../../lib/mediaModels.js');
      return withLiveMediaModelsRestore(inner);
    },
  },
  {
    name: 'prompts',
    refreshLabel: 'prompts reload',
    appliesTo: scope => !scope || scope === 'prompts' || scope.startsWith('prompts/'),
    hold: inner => {
      const prompts = getAIToolkitInstance()?.services?.prompts;
      return prompts ? prompts.withLiveRestore(inner) : inner();
    },
  },
  {
    name: 'genome',
    refreshLabel: 'genome index invalidation',
    // Marker writes can depend on both the raw SNP data and its metadata.
    appliesTo: scope => !scope || ['meatspace', 'meatspace/genome-raw.txt', 'meatspace/genome.json'].includes(scope),
    hold: async inner => {
      const { withLiveGenomeRestore } = await import('../genome.js');
      return withLiveGenomeRestore(inner);
    },
  },
  cachedStoreOwner('digital-twin/taste-profile.json', () => import('../taste-questionnaire.js')),
  {
    name: 'digital twin',
    refreshLabel: 'digital twin cache invalidation',
    appliesTo: scope => !scope || scope === 'digital-twin' || scope.startsWith('digital-twin/'),
    hold: async inner => {
      const { metaMutex, invalidateDigitalTwinCaches } = await import('../digitalTwin/digital-twin-cache.js');
      return metaMutex(() => inner(invalidateDigitalTwinCaches));
    },
  },
  {
    name: 'identity goals and derived records',
    appliesTo: scope => ['goals', 'chronotype', 'longevity'].some(name => restoresFile(scope, `digital-twin/${name}.json`)),
    hold: async inner => (await import('../identity/store.js')).withLiveRestore(inner),
  },
  cachedStoreOwner('calendar/accounts.json', () => import('../calendarAccounts.js')),
  // Cache writers precede review writers: a confirmation holds the account's cache turn, then its review turn.
  cachedStoreOwner('calendar/cache', () => import('../calendarSync.js')),
  cachedStoreOwner('calendar/daily-reviews', () => import('../dailyReview.js')),
  {
    name: 'epigenetic interventions',
    appliesTo: scope => restoresFile(scope, 'meatspace/epigenetic.json'),
    hold: async inner => (await import('../epigenetic.js')).withLiveRestore(inner),
  },
  cachedStoreOwner('digital-twin/social-accounts.json', () => import('../socialAccounts.js')),
  cachedStoreOwner('digital-twin/feedback.json', () => import('../feedbackStore.js')),
  {
    name: 'autobiography config',
    appliesTo: scope => restoresFile(scope, 'digital-twin/autobiography/config.json'),
    hold: async inner => (await import('../autobiographyFileQueues.js')).withLiveConfigRestore(inner),
  },
  {
    name: 'autobiography stories',
    appliesTo: scope => restoresFile(scope, 'digital-twin/autobiography/stories.json'),
    hold: async inner => (await import('../autobiographyFileQueues.js')).withLiveStoriesRestore(inner),
  },
  {
    name: 'voice timers',
    refreshLabel: 'voice timers reload',
    appliesTo: scope => !scope || scope === 'voice-timers.json',
    hold: async inner => {
      const { withLiveVoiceTimersRestore } = await import('../voice/timers.js');
      return withLiveVoiceTimersRestore(inner);
    },
  },
  {
    name: 'autonomous jobs',
    appliesTo: scope => restoresFile(scope, 'cos/autonomous-jobs.json'),
    hold: async inner => (await import('../autonomousJobs/store.js')).withLiveRestore(inner),
  },
  cachedStoreOwner('cos/decisions.json', () => import('../decisionLog.js')),
  cachedStoreOwner('cos/learning.json', () => import('../taskLearning/store.js')),
  cachedStoreOwner('memory-classifier-config.json', () => import('../memory/memoryClassifier.js')),
  {
    name: 'tools',
    refreshLabel: 'tools cache invalidation',
    appliesTo: scope => touchesDirectory(scope, 'tools'),
    hold: async inner => (await import('../tools.js')).withLiveRestore(inner),
  },
  {
    name: 'Brain journal',
    refreshLabel: 'Brain journal locations invalidation',
    appliesTo: scope => !scope || scope === 'brain' || scope === 'brain/journal-settings.json'
      || scope === 'brain/journal-obsidian-locations.json' || touchesDirectory(scope, 'brain/journals'),
    hold: async inner => (await import('../brain/brainJournal.js')).withLiveRestore(inner),
  },
  {
    name: 'Brain memory bridge',
    refreshLabel: 'Brain memory bridge invalidation',
    appliesTo: scope => touchesDirectory(scope, 'brain'),
    hold: async inner => (await import('../brain/brainMemoryBridge.js')).withLiveRestore(inner),
  },
  cachedStoreOwner('brain/source-watches.json', () => import('../sourceWatches.js')),
  {
    name: 'Brain storage',
    appliesTo: scope => touchesDirectory(scope, 'brain'),
    hold: inner => withLiveBrainRestore(inner),
  },
  cachedStoreOwner('brain/sync_log.jsonl', () => import('../brain/brainSyncLog.js')),
  cachedStoreOwner('history.jsonl', () => import('../history.js')),
  cachedStoreOwner('video-history.json', () => import('../videoGen/history.js')),
  {
    name: 'jev heads',
    refreshLabel: 'jev adopted-head cache invalidation',
    appliesTo: scope => scope === 'jev' || touchesDirectory(scope, 'jev/heads'),
    hold: async inner => (await import('../jevHeads.js')).withLiveRestore(inner),
  },
  {
    name: 'embedding heads',
    refreshLabel: 'embedding adopted-head cache invalidation',
    appliesTo: scope => scope === 'jev' || touchesDirectory(scope, 'jev/embedding-heads'),
    hold: async inner => (await import('../embeddingHeads.js')).withLiveRestore(inner),
  },
  cachedStoreOwner('local-llm/abuse-guard-shadow.json', () => import('../modelAbuseGuardShadow.js')),
  cachedStoreOwner('local-llm/jev-shadow.json', () => import('../jevRouter.js')),
  cachedStoreOwner('meatspace/daily-log.json', () => import('../meatspace/meatspaceDailyLog.js')),
  {
    name: 'MeatSpace config',
    appliesTo: scope => restoresFile(scope, 'meatspace/config.json'),
    hold: async inner => (await import('../meatspace/meatspaceWriteQueues.js')).queueConfigWrite(inner),
  },
  {
    name: 'MeatSpace health',
    appliesTo: scope => MEATSPACE_HEALTH_RESTORE_PATHS.some(path => restoresFile(scope, path)),
    hold: async inner => (await import('../meatspace/meatspaceWriteQueues.js')).queueHealthWrite(inner),
  },
  {
    name: 'Review Hub',
    refreshLabel: 'Review Hub cache invalidation',
    appliesTo: scope => restoresFile(scope, 'review/items.json') || restoresFile(scope, 'review/archive.json'),
    hold: async inner => (await import('../review.js')).withLiveRestore(inner),
  },
  cachedStoreOwner('notifications.json', () => import('../notifications.js')),
  cachedStoreOwner('feeds.json', () => import('../feeds.js')),
  cachedStoreOwner('loops.json', () => import('../loops.js')),
  cachedStoreOwner('github-repos.json', () => import('../github/githubRepos.js')),
  {
    name: 'message drafts',
    appliesTo: scope => restoresFile(scope, 'messages/drafts.json'),
    hold: async inner => (await import('../messageDrafts.js')).withLiveRestore(inner),
  },
  cachedStoreOwner('messages/accounts.json', () => import('../messageAccounts.js')),
  cachedStoreOwner('messages/cache', () => import('../messageSync.js')),
  {
    name: 'sharing buckets',
    appliesTo: scope => restoresFile(scope, 'sharing/buckets.json'),
    hold: async inner => (await import('../sharing/buckets.js')).withLiveRestore(inner),
  },
  // Leaf stores: each write callback only touches its own files and never
  // awaits another owner, so they follow every owner that may write into them.
  queuedStoreOwner('media-collections', () => import('../mediaCollections/collectionStore.js')),
  queuedStoreOwner('media-annotations.json', () => import('../mediaAnnotations.js')),
  queuedStoreOwner('sharing/subscriptions.json', () => import('../sharing/subscriptions.js')),
  queuedStoreOwner('sharing/inbox', () => import('../sharing/importerInbox.js')),
  queuedStoreOwner('sharing/cursors', () => import('../sharing/manifest.js')),
  queuedStoreOwner('meatspace/post-morse-progress.json', () => import('../meatspace/meatspacePostMorse.js')),
  queuedStoreOwner('telegram/checkins.json', () => import('../telegramCheckins.js')),
  queuedStoreOwner('moa-presets.json', () => import('../moaPresets.js')),
  queuedStoreOwner('html-story-tasks.json', () => import('../htmlPages/customTasks.js')),
  queuedStoreOwner('audio-models.json', () => import('../audioModels.js')),
  {
    name: 'observed twin evidence',
    appliesTo: scope => ['taste', 'chronotype'].some(name => restoresFile(scope, `digital-twin/${name}-observed.json`)),
    hold: async inner => (await import('../twinEnrichment.js')).withLiveRestore(inner),
  },
  queuedStoreOwner('cos/maintenance-runs.json', () => import('../maintenanceRun.js')),
  // Auth and ingest leaves: their write callbacks never await another owner.
  queuedStoreOwner('sharing/sync_base_hashes.json', () => import('../../lib/conflictJournal.js')),
  queuedStoreOwner('calendar/google-auth', () => import('../googleAuth.js')),
  queuedStoreOwner('spotify', () => import('../spotifyAuth.js')),
  {
    name: 'YouTube ingest',
    appliesTo: scope => restoresFile(scope, 'brain/youtube/index.json') || restoresFile(scope, 'brain/youtube-ingest-settings.json'),
    hold: async inner => (await import('../youtubeIngest.js')).withLiveRestore(inner),
  },
  {
    name: 'goal scorecard',
    appliesTo: scope => ['goal-scorecard.json', 'goal-scorecard-rules.json', 'goal-scorecard-settings.json']
      .some(name => restoresFile(scope, `insights/${name}`)),
    hold: async inner => (await import('../goalScorecard.js')).withLiveRestore(inner),
  },
  {
    name: 'Apple Health day files',
    appliesTo: scope => touchesDirectory(scope, 'health'),
    hold: async (inner) => {
      const { withLiveHealthRestore } = await import('../appleHealthIngest.js');
      return withLiveHealthRestore(inner);
    },
  },
]);

/** Run `operation` inside every live-restore owner that applies to `scope`, in table order. */
function withLiveFileRestoreOwners(scope, srcDir, filter, operation) {
  const ownerRefreshes = [];
  const nested = LIVE_FILE_RESTORE_OWNERS.reduceRight(
    (inner, owner) => {
      if (!owner.appliesTo(scope)) return inner;
      return () => owner.hold(run => {
        if (owner.refreshLabel && run) ownerRefreshes.push({ label: owner.refreshLabel, run });
        return inner();
      }, { srcDir, scope, filter });
    },
    () => operation(ownerRefreshes),
  );
  return nested();
}

/**
 * Peer-execution identity fence: shorter-lived than the owners above. It wraps
 * ONLY the file transfer, never reconciliation, and only when this restore
 * installs instances.json (resolveIdentityRestore). The decision was made
 * before verification, so it is re-checked here under the identity writer lock:
 * a live identity written since then (first pairing, ensureSelf) must not be
 * overwritten without adoption. The memoized instance id is dropped even after
 * a partial transfer, so the process never stamps an id the file no longer holds.
 */
async function transferWithIdentityFence({ installsIdentity, assertIdentityUnchanged, transferFiles }) {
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

function settleLiveFileTransfer(result, reconciliationError) {
  if (result.status === 'rejected') {
    if (result.reason?.beforeTransfer) throw result.reason;
    const partialRestoreError = new Error(
      `${result.reason.message}. Some files may already have been overwritten because file restore is not transactional.${reconciliationError ? ` ${reconciliationError.message}` : ''}`,
      { cause: result.reason },
    );
    if (result.reason?.code) partialRestoreError.code = result.reason.code;
    throw partialRestoreError;
  }
  if (reconciliationError) throw reconciliationError;
  return result.value;
}

/**
 * Acquire the snapshot cut before all domain owners, run the transfer and cache
 * invalidation while domain owners are held, then retire restored video delete
 * records once video-history.json's queue is free (while the cut is still held).
 * Rsync may overwrite live files before reporting failure, so reconciliation runs
 * on partial transfers too; a transfer failure stays the primary error.
 */
async function transferAndReconcileLiveFiles({ scope, srcDir, filter, transfer }) {
  const releaseSnapshotCut = await acquireBackupSnapshotCut({ purpose: 'restore' });
  try {
    let transferSettled = false;
    let transferResult;
    let reconcile = { failures: [], cause: undefined };
    await withLiveFileRestoreOwners(scope, srcDir, filter, async (ownerRefreshes) => {
      const [result] = await Promise.allSettled([transfer()]);
      if (result.status === 'rejected' && result.reason?.beforeTransfer) throw result.reason;
      transferSettled = true;
      transferResult = result;
      reconcile = await collectLiveFileReconcileFailures(scope, ownerRefreshes);
    });
    if (!transferSettled) return undefined;
    const postOwner = await collectPostOwnerReconcileFailures(scope);
    reconcile.failures.push(...postOwner.failures);
    reconcile.cause ??= postOwner.cause;
    const reconciliationError = reconcile.failures.length > 0
      ? buildReconciliationError(reconcile.failures, reconcile.cause)
      : null;
    return settleLiveFileTransfer(transferResult, reconciliationError);
  } finally {
    releaseSnapshotCut();
  }
}
