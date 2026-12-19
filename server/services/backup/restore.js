/**
 * Snapshot file restore admission and transfer orchestration.
 */

import { lstat } from 'fs/promises';
import { join } from 'path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { getAIToolkitInstance } from '../../lib/aiToolkitState.js';
import { isSafeSubdirFilter } from '../../lib/sharedSchemas.js';
import { BRAIN_STORE_SCHEMA_VERSION } from '../brain/brainStorage.js';
import {
  convertRestoredLegacySplitStores, describeLegacySplitStores, hasUnrestorableScopedInbox, snapshotLegacySplitStores,
} from '../backupLegacyStores.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { assertExplicitSnapshotSourceSafe, assertSnapshotRestorable, resolveSnapshotPath, withSnapshotRead } from './snapshots.js';
import {
  IDENTITY_FILE, OS_METADATA_RSYNC_EXCLUDES, PRIVATE_DIRECTORY_RSYNC_EXCLUDE,
  RESTORE_CREDENTIAL_RSYNC_EXCLUDES, RESTORE_PRESERVED_RSYNC_EXCLUDES, restoreScopeIsPreservedFile,
} from './excludes.js';
import { runRsync } from './rsync.js';
import { readSnapshotCredentials, scopeTouchesPrivateDirectory, transferWithCredentials } from './restoreCredentials.js';
import { planRestoreTypeConflicts, removeRestoreTypeConflicts } from './restoreTypeConflicts.js';
import {
  resolveIdentityRestore, identityChangedError, verifySnapshotFiles, restoreIdleTimeoutMs, snapshotFilterSpelling, transferWithIdentityFence,
} from './restoreVerify.js';
import { readSnapshotMigrationLedger, snapshotLegacyLedger, adoptRestoredLegacyLedger, migrationLedgerGap } from './restoreMigrations.js';
import { clearRestoredImageTombstones, transferAndReconcileLiveFiles } from './restoreOwners.js';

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
